import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_FORGE_PAYLOAD_BYTES = 950 * 1024; // Safety margin below Forge's 1 MiB Web Trigger limit
export const CHUNK_SAFE_BYTES = 850 * 1024;
export const CHUNK_MAX_TESTS = 150;
const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*m/g;
const JIRA_KEY_RE = /(?<![A-Za-z0-9-])([A-Z][A-Z0-9]{1,9}-\d+)(?![A-Za-z0-9-])/g;

export function computeHmacSignature(secret, rawBody) {
  return `sha256=${crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')}`;
}

function stripAnsi(text) {
  return String(text ?? '').replace(ANSI_ESCAPE_RE, '');
}

function extractJiraKeysFromTexts(...texts) {
  const found = new Set();
  for (const raw of texts) {
    if (!raw) continue;
    JIRA_KEY_RE.lastIndex = 0;
    let match;
    while ((match = JIRA_KEY_RE.exec(String(raw))) !== null) {
      found.add(match[1].toUpperCase());
    }
  }
  return Array.from(found);
}

function globToRegExp(globPattern) {
  const normalized = globPattern.replace(/\\/g, '/');
  let re = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 3;
          continue;
        }
        re += '.*';
        i += 2;
        continue;
      }
      re += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      re += '[^/]';
      i += 1;
      continue;
    }
    if (ch === '{') {
      const closeIdx = normalized.indexOf('}', i + 1);
      if (closeIdx > i) {
        const inner = normalized
          .slice(i + 1, closeIdx)
          .split(',')
          .map((part) => part.replace(/[.+^$()|[\]\\]/g, '\\$&'))
          .join('|');
        re += `(?:${inner})`;
        i = closeIdx + 1;
        continue;
      }
    }
    re += ch.replace(/[.+^$()|[\]\\]/g, '\\$&');
    i += 1;
  }
  re += '$';
  return new RegExp(re, process.platform === 'win32' ? 'i' : '');
}

function walkFilesRecursive(dirPath, out = []) {
  if (!fs.existsSync(dirPath)) return out;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      walkFilesRecursive(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Zero-dependency Node 20 file & glob resolver supporting:
 * - single file paths
 * - comma or newline separated lists
 * - glob patterns with *, **, ?, {a,b}
 */
export function resolveReportFiles(patternInput, cwd = process.cwd()) {
  const rawTokens = String(patternInput ?? '')
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const matched = new Set();

  for (const token of rawTokens) {
    const hasGlob = /[*?{]/.test(token);
    if (!hasGlob) {
      const resolved = path.resolve(cwd, token);
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        matched.add(resolved);
      }
      continue;
    }

    const normalizedToken = token.replace(/\\/g, '/');
    const isAbs = path.isAbsolute(token);
    const fullPattern = isAbs
      ? normalizedToken
      : `${cwd.replace(/\\/g, '/').replace(/\/$/, '')}/${normalizedToken.replace(/^\.\//, '')}`;

    // Compute deepest static directory prefix before the first glob character
    const firstWildcard = fullPattern.search(/[*?{]/);
    const prefixBeforeWildcard = firstWildcard >= 0 ? fullPattern.slice(0, firstWildcard) : fullPattern;
    const lastSlash = prefixBeforeWildcard.lastIndexOf('/');
    const searchRoot = lastSlash >= 0 ? prefixBeforeWildcard.slice(0, lastSlash) || '/' : cwd;

    const matcher = globToRegExp(fullPattern);
    const allFiles = walkFilesRecursive(searchRoot);
    for (const file of allFiles) {
      const candidate = file.replace(/\\/g, '/');
      if (matcher.test(candidate)) {
        matched.add(path.resolve(file));
      }
    }
  }

  return Array.from(matched).sort((a, b) => a.localeCompare(b));
}

function buildCompactErrorMessage(resultObj, maxErrorChars) {
  const errObj =
    resultObj?.error ??
    (Array.isArray(resultObj?.errors) && resultObj.errors.length > 0 ? resultObj.errors[0] : null);
  if (!errObj) return undefined;

  const rawMsg = stripAnsi(errObj.message ?? '').trim();
  const rawStack = stripAnsi(errObj.stack ?? '').trim();

  let combined = rawMsg;
  if (rawStack) {
    if (!rawMsg) {
      combined = rawStack;
    } else if (rawStack.includes(rawMsg)) {
      combined = rawStack;
    } else {
      combined = `${rawMsg}\n${rawStack}`;
    }
  }

  if (!combined) return undefined;
  return { message: combined.slice(0, maxErrorChars) };
}

/**
 * Strips heavy base64 attachments, stdout/stderr logs, steps, and config from Playwright JSON
 * while keeping concise error stacks, durations, tags, annotations, and CI links.
 */
export function slimPlaywrightReport(mergedReport, ciMeta = {}, maxErrorChars = 1800) {
  const slimSuite = (suite) => {
    const out = {};
    if (suite?.title) out.title = String(suite.title);
    if (suite?.file) out.file = String(suite.file);

    if (Array.isArray(suite?.specs) && suite.specs.length > 0) {
      out.specs = suite.specs.map((spec) => {
        const s = { title: String(spec?.title ?? 'unnamed-spec') };
        if (spec?.file) s.file = String(spec.file);
        if (Array.isArray(spec?.tags) && spec.tags.length > 0) {
          s.tags = spec.tags.map((t) => String(t));
        }
        s.tests = (spec?.tests ?? []).map((t) => {
          const testOut = {};
          if (t?.projectName) testOut.projectName = String(t.projectName);
          if (Array.isArray(t?.annotations) && t.annotations.length > 0) {
            testOut.annotations = t.annotations
              .filter((a) => a && (a.type || a.description))
              .map((a) => ({
                type: String(a.type ?? ''),
                description: String(a.description ?? '')
              }));
          }
          testOut.results = (t?.results ?? []).map((r) => {
            const resOut = {
              status: String(r?.status ?? 'passed'),
              duration: Math.round(Number(r?.duration ?? 0))
            };
            if (typeof r?.retry === 'number' && r.retry > 0) {
              resOut.retry = r.retry;
            }
            const compactErr = buildCompactErrorMessage(r, maxErrorChars);
            if (compactErr) {
              resOut.error = compactErr;
            }
            if (Array.isArray(r?.attachments) && r.attachments.length > 0) {
              const urlAttachments = r.attachments
                .filter((a) => typeof a?.path === 'string' && /^https?:\/\//i.test(a.path.trim()))
                .slice(0, 3)
                .map((a) => ({
                  name: String(a.name ?? 'artifact').slice(0, 64),
                  path: a.path.trim().slice(0, 512)
                }));
              if (urlAttachments.length > 0) {
                resOut.attachments = urlAttachments;
              }
            }
            return resOut;
          });
          return testOut;
        });
        return s;
      });
    }

    if (Array.isArray(suite?.suites) && suite.suites.length > 0) {
      out.suites = suite.suites.map(slimSuite);
    }

    return out;
  };

  return {
    forgeqaMeta: {
      runUrl: ciMeta.runUrl || undefined,
      prUrl: ciMeta.prUrl || undefined,
      commitUrl: ciMeta.commitUrl || undefined,
      repository: ciMeta.repository || undefined,
      runNumber: ciMeta.runNumber || undefined,
      shardedFiles: Number(ciMeta.shardedFiles ?? 1)
    },
    suites: (mergedReport?.suites ?? []).map(slimSuite)
  };
}

export function mergePlaywrightReports(rawPayloads) {
  const mergedSuites = [];
  for (const raw of rawPayloads) {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed?.suites)) {
      mergedSuites.push(...parsed.suites);
    }
  }
  return { suites: mergedSuites };
}

/**
 * Splits a slimmed Playwright JSON report into safe chunks (<= maxTestsPerChunk tests
 * and <= maxBytes bytes each) so 500–2000+ test enterprise suites never hit Forge's
 * 1 MiB Web Trigger payload cap or 25s invocation timeout.
 */
export function splitPlaywrightIntoChunks(
  slimReport,
  { maxBytes = CHUNK_SAFE_BYTES, maxTestsPerChunk = CHUNK_MAX_TESTS } = {}
) {
  const flatItems = [];
  const collect = (suite, prefix = []) => {
    const nextPrefix = suite?.title ? [...prefix, suite.title] : prefix;
    for (const spec of suite?.specs ?? []) {
      const testCount = Array.isArray(spec?.tests) && spec.tests.length > 0 ? spec.tests.length : 1;
      flatItems.push({
        suiteTitle: nextPrefix.join(' > '),
        suiteFile: spec?.file || suite?.file || undefined,
        spec,
        testCount
      });
    }
    for (const child of suite?.suites ?? []) {
      collect(child, nextPrefix);
    }
  };
  for (const root of slimReport?.suites ?? []) {
    collect(root, []);
  }

  const totalTests = flatItems.reduce((sum, item) => sum + item.testCount, 0);
  const fullJson = JSON.stringify(slimReport);
  if (totalTests <= maxTestsPerChunk && Buffer.byteLength(fullJson, 'utf8') <= maxBytes) {
    return [slimReport];
  }

  const chunks = [];
  let currentSuites = [];
  let currentTestCount = 0;

  const flushChunk = () => {
    if (currentSuites.length === 0) return;
    chunks.push({
      forgeqaMeta: slimReport.forgeqaMeta,
      suites: currentSuites
    });
    currentSuites = [];
    currentTestCount = 0;
  };

  for (const item of flatItems) {
    const suiteNode = {
      ...(item.suiteTitle ? { title: item.suiteTitle } : {}),
      ...(item.suiteFile ? { file: item.suiteFile } : {}),
      specs: [item.spec]
    };

    const tentativeSuites = [...currentSuites, suiteNode];
    const tentativeBytes = Buffer.byteLength(
      JSON.stringify({ forgeqaMeta: slimReport.forgeqaMeta, suites: tentativeSuites }),
      'utf8'
    );

    if (
      currentSuites.length > 0 &&
      (currentTestCount + item.testCount > maxTestsPerChunk || tentativeBytes > maxBytes)
    ) {
      flushChunk();
    }

    currentSuites.push(suiteNode);
    currentTestCount += item.testCount;
  }

  flushChunk();
  return chunks.length > 0 ? chunks : [slimReport];
}

export function mergeJunitReports(rawPayloads) {
  if (rawPayloads.length === 1) return rawPayloads[0];
  const suiteBlocks = [];
  const suiteRe = /<testsuite\b[\s\S]*?<\/testsuite>/gi;
  for (const raw of rawPayloads) {
    let match;
    suiteRe.lastIndex = 0;
    while ((match = suiteRe.exec(raw)) !== null) {
      suiteBlocks.push(match[0]);
    }
  }
  if (suiteBlocks.length === 0) {
    return `<testsuites>\n${rawPayloads.join('\n')}\n</testsuites>`;
  }
  return `<testsuites>\n${suiteBlocks.join('\n')}\n</testsuites>`;
}

function summarizePlaywrightJson(rawBody) {
  const parsed = JSON.parse(rawBody);
  let total = 0;
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let totalDurationMs = 0;
  const linkedStories = new Set();
  const failures = [];

  const walk = (suite, prefix = []) => {
    const nextPrefix = suite?.title ? [...prefix, suite.title] : prefix;
    for (const spec of suite?.specs ?? []) {
      const specTitle = spec?.title || 'unnamed-spec';
      const specTags = (spec?.tags ?? []).join(' ');
      for (const t of spec?.tests ?? []) {
        const attempts = t?.results ?? [];
        const last = attempts[attempts.length - 1];
        const status = String(last?.status ?? 'passed').toLowerCase();
        const projectSuffix = t?.projectName ? ` [${t.projectName}]` : '';
        const fullTitle = [...nextPrefix, specTitle].join(' > ') + projectSuffix;
        const annTexts = (t?.annotations ?? []).flatMap((a) => [a.type, a.description]);
        for (const k of extractJiraKeysFromTexts(fullTitle, specTags, ...annTexts)) {
          linkedStories.add(k);
        }

        total += 1;
        totalDurationMs += Math.round(Number(last?.duration ?? 0));
        if (status === 'failed' || status === 'timedout' || status === 'interrupted') {
          failed += 1;
          const firstLine = stripAnsi(last?.error?.message ?? 'Test failed')
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find(Boolean) || 'Test failed';
          failures.push({ title: fullTitle, error: firstLine.slice(0, 160) });
        } else if (status === 'skipped') {
          skipped += 1;
        } else {
          passed += 1;
        }
      }
    }
    for (const child of suite?.suites ?? []) {
      walk(child, nextPrefix);
    }
  };

  for (const root of parsed?.suites ?? []) {
    walk(root, []);
  }
  return {
    total,
    passed,
    failed,
    skipped,
    totalDurationMs,
    linkedStories: Array.from(linkedStories).sort(),
    failures
  };
}

function summarizeJunitXml(rawBody) {
  const re = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/gi;
  let match;
  let total = 0;
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let totalDurationMs = 0;
  const linkedStories = new Set();
  const failures = [];

  while ((match = re.exec(rawBody)) !== null) {
    const attrs = match[1] ?? '';
    const inner = match[2] ?? '';
    total += 1;
    const nameMatch = attrs.match(/name\s*=\s*["']([^"']+)["']/i);
    const classMatch = attrs.match(/classname\s*=\s*["']([^"']+)["']/i);
    const name = nameMatch?.[1] ?? 'unnamed-test';
    const classname = classMatch?.[1] ?? '';
    for (const k of extractJiraKeysFromTexts(classname, name)) {
      linkedStories.add(k);
    }

    const timeMatch = attrs.match(/time\s*=\s*["']([^"']+)["']/i);
    const sec = Number.parseFloat(timeMatch?.[1] ?? '0');
    if (Number.isFinite(sec)) totalDurationMs += Math.round(sec * 1000);

    if (/<(?:failure|error)\b/i.test(inner)) {
      failed += 1;
      const msgMatch = inner.match(/message\s*=\s*["']([^"']+)["']/i);
      failures.push({
        title: classname ? `${classname}::${name}` : name,
        error: (msgMatch?.[1] ?? 'Test failed').slice(0, 160)
      });
    } else if (/<skipped\b/i.test(inner)) {
      skipped += 1;
    } else {
      passed += 1;
    }
  }
  return {
    total,
    passed,
    failed,
    skipped,
    totalDurationMs,
    linkedStories: Array.from(linkedStories).sort(),
    failures
  };
}

export function summarizeReport(format, rawBody) {
  return format === 'junit-xml' ? summarizeJunitXml(rawBody) : summarizePlaywrightJson(rawBody);
}

function getInput(env, name, fallback = '') {
  const key = `INPUT_${name.replace(/ /g, '_').toUpperCase()}`;
  const altKey = `INPUT_${name.replace(/-/g, '_').toUpperCase()}`;
  const val = env[key] ?? env[altKey] ?? fallback;
  return String(val).trim();
}

function detectPrNumber(env, explicitPrNumber) {
  if (explicitPrNumber) {
    const n = Number.parseInt(String(explicitPrNumber), 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  if (env.GITHUB_EVENT_PATH && fs.existsSync(env.GITHUB_EVENT_PATH)) {
    try {
      const ev = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
      const num = ev?.pull_request?.number ?? ev?.issue?.number ?? ev?.number;
      if (Number.isFinite(Number(num)) && Number(num) > 0) return Number(num);
    } catch {
      // Ignore malformed event payload
    }
  }
  const refMatch = String(env.GITHUB_REF ?? '').match(/^refs\/pull\/(\d+)\//);
  if (refMatch) return Number.parseInt(refMatch[1], 10);
  return null;
}

function buildPrCommentMarkdown(info) {
  const marker = `<!-- forgeqa-pr-report:${info.projectKey} -->`;
  const passRate = info.stats.total > 0 ? Math.round((info.stats.passed / info.stats.total) * 100) : 0;
  const headingState = info.stats.failed > 0 ? 'Failures Detected' : 'All Tests Passed';

  const lines = [
    marker,
    `### ForgeQA Test Report — \`${info.projectKey}\` (${headingState})`,
    '',
    '| Total | Passed | Failed | Skipped | Pass Rate | Shards Merged | Jira Upload |',
    '| :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
    `| **${info.stats.total}** | ${info.stats.passed} | ${info.stats.failed} | ${info.stats.skipped} | **${passRate}%** | ${info.shardsMerged} | HTTP \`${info.statusCode}\` |`,
    ''
  ];

  if (info.stats.linkedStories.length > 0) {
    lines.push(
      `**Linked Jira Stories:** ${info.stats.linkedStories.map((k) => `\`${k}\``).join(', ')}`,
      ''
    );
  }

  if (info.stats.failures.length > 0) {
    lines.push('#### Failure Summary', '', '| Test | Error |', '| :--- | :--- |');
    for (const f of info.stats.failures.slice(0, 10)) {
      const safeTitle = f.title.replace(/\|/g, '\\|');
      const safeErr = f.error.replace(/\|/g, '\\|');
      lines.push(`| ${safeTitle} | \`${safeErr}\` |`);
    }
    if (info.stats.failures.length > 10) {
      lines.push('', `_...and ${info.stats.failures.length - 10} more failure(s). Inspect full stack traces & Error Fingerprints in Jira._`);
    }
    lines.push('');
  }

  lines.push('---', '*Powered by ForgeQA · Runs on Atlassian*');
  return lines.join('\n');
}

async function upsertPrComment({ fetchImpl, apiUrl, repository, prNumber, githubToken, projectKey, body }) {
  const marker = `<!-- forgeqa-pr-report:${projectKey} -->`;
  const base = apiUrl.replace(/\/$/, '');
  const headers = {
    Authorization: `Bearer ${githubToken}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'User-Agent': 'forgeqa-github-action'
  };

  const listRes = await fetchImpl(
    `${base}/repos/${repository}/issues/${prNumber}/comments?per_page=100`,
    { method: 'GET', headers }
  );

  let existingId = null;
  if (listRes.ok) {
    const comments = await listRes.json();
    if (Array.isArray(comments)) {
      const hit = comments.find((c) => typeof c?.body === 'string' && c.body.includes(marker));
      if (hit?.id) existingId = hit.id;
    }
  }

  if (existingId) {
    const patchRes = await fetchImpl(`${base}/repos/${repository}/issues/comments/${existingId}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ body })
    });
    return {
      action: patchRes.ok ? 'updated' : 'error',
      commentId: existingId,
      statusCode: patchRes.status
    };
  }

  const createRes = await fetchImpl(`${base}/repos/${repository}/issues/${prNumber}/comments`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ body })
  });
  let createdId = null;
  if (createRes.ok) {
    try {
      const createdJson = await createRes.json();
      createdId = createdJson?.id ?? null;
    } catch {
      createdId = null;
    }
  }
  return {
    action: createRes.ok ? 'created' : 'error',
    commentId: createdId,
    statusCode: createRes.status
  };
}

function appendStepOutputs(outputPath, pairs) {
  if (!outputPath) return;
  const lines = Object.entries(pairs).map(([k, v]) => `${k}=${v}`);
  fs.appendFileSync(outputPath, `${lines.join('\n')}\n`, 'utf8');
}

function appendStepSummary(summaryPath, info) {
  if (!summaryPath) return;
  const passRate = info.stats.total > 0 ? Math.round((info.stats.passed / info.stats.total) * 100) : 0;
  const md = [
    '### ForgeQA Zero-Egress CI Upload Summary',
    '',
    '| Project | Format | Run Name | Shards | Total | Passed | Failed | Skipped | Pass Rate | HTTP Status |',
    '| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
    `| \`${info.projectKey}\` | \`${info.format}\` | ${info.runName} | ${info.shardsMerged} | ${info.stats.total} | ${info.stats.passed} | ${info.stats.failed} | ${info.stats.skipped} | ${passRate}% | \`${info.statusCode}\` |`,
    ''
  ].join('\n');
  fs.appendFileSync(summaryPath, md, 'utf8');
}

export async function runAction(options = {}) {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const cwd = options.cwd ?? process.cwd();

  const webtriggerUrl = options.webtriggerUrl ?? getInput(env, 'webtrigger-url');
  const webhookToken = options.webhookToken ?? getInput(env, 'webhook-token');
  const projectKey = (options.projectKey ?? getInput(env, 'project-key')).toUpperCase();
  const reportPathInput = options.reportPath ?? getInput(env, 'report-path');
  const format = (options.format ?? getInput(env, 'format', 'playwright-json')).toLowerCase();
  const branch = options.branch ?? (getInput(env, 'branch') || env.GITHUB_REF_NAME || '');
  const commitSha = options.commitSha ?? (getInput(env, 'commit-sha') || env.GITHUB_SHA || '');
  const runName =
    options.runName ??
    (getInput(env, 'run-name') ||
      `GitHub Actions ${env.GITHUB_RUN_NUMBER ? `#${env.GITHUB_RUN_NUMBER}` : new Date().toISOString()}`);
  const authMode = (options.authMode ?? getInput(env, 'auth-mode', 'hmac')).toLowerCase();
  const failOnError =
    options.failOnError ?? getInput(env, 'fail-on-error', 'false').toLowerCase() === 'true';
  const githubToken = options.githubToken ?? getInput(env, 'github-token');
  const commentOnPr =
    options.commentOnPr ?? getInput(env, 'comment-on-pr', 'true').toLowerCase() !== 'false';
  const prNumber = detectPrNumber(env, options.prNumber ?? getInput(env, 'pr-number'));
  const githubApiUrl =
    options.githubApiUrl ?? (getInput(env, 'github-api-url') || env.GITHUB_API_URL || 'https://api.github.com');

  if (!webtriggerUrl) throw new Error('Missing required input: webtrigger-url');
  if (!webhookToken || webhookToken.length < 8) {
    throw new Error('Missing or invalid required input: webhook-token (min 8 chars)');
  }
  if (!projectKey) throw new Error('Missing required input: project-key');
  if (!reportPathInput) throw new Error('Missing required input: report-path');
  if (format !== 'playwright-json' && format !== 'junit-xml') {
    throw new Error(`Unsupported format "${format}". Expected "playwright-json" or "junit-xml".`);
  }

  const matchedFiles = resolveReportFiles(reportPathInput, cwd);
  if (matchedFiles.length === 0) {
    throw new Error(`No report files matched report-path: "${reportPathInput}"`);
  }

  const rawPayloads = matchedFiles.map((f) => fs.readFileSync(f, 'utf8'));
  const rawTotalBytes = rawPayloads.reduce((sum, body) => sum + Buffer.byteLength(body, 'utf8'), 0);

  const serverUrl = (env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/$/, '');
  const repository = env.GITHUB_REPOSITORY || env.CI_PROJECT_PATH || '';
  const detectedRunUrl =
    options.runUrl ||
    (repository && env.GITHUB_RUN_ID ? `${serverUrl}/${repository}/actions/runs/${env.GITHUB_RUN_ID}` : '') ||
    env.CI_PIPELINE_URL ||
    env.BUILD_URL ||
    '';
  const ciMeta = {
    repository,
    runNumber: env.GITHUB_RUN_NUMBER || env.CI_PIPELINE_IID || env.BITBUCKET_BUILD_NUMBER || env.BUILD_NUMBER || '',
    runUrl: detectedRunUrl,
    prUrl: options.prUrl || (repository && prNumber ? `${serverUrl}/${repository}/pull/${prNumber}` : ''),
    commitUrl: repository && commitSha ? `${serverUrl}/${repository}/commit/${commitSha}` : '',
    shardedFiles: matchedFiles.length
  };

  let chunkBodies = [];
  let stats;
  let runBatchId = options.runBatchId ?? getInput(env, 'run-batch-id') ?? '';

  if (format === 'playwright-json') {
    const merged = mergePlaywrightReports(rawPayloads);
    let slimmedObj = slimPlaywrightReport(merged, ciMeta, 1800);
    stats = summarizeReport('playwright-json', JSON.stringify(slimmedObj));
    let chunkObjects = splitPlaywrightIntoChunks(slimmedObj, {
      maxBytes: options.maxChunkBytes ?? CHUNK_SAFE_BYTES,
      maxTestsPerChunk: options.maxTestsPerChunk ?? CHUNK_MAX_TESTS
    });
    if (chunkObjects.some((c) => Buffer.byteLength(JSON.stringify(c), 'utf8') > MAX_FORGE_PAYLOAD_BYTES)) {
      slimmedObj = slimPlaywrightReport(merged, ciMeta, 400);
      chunkObjects = splitPlaywrightIntoChunks(slimmedObj, {
        maxBytes: options.maxChunkBytes ?? CHUNK_SAFE_BYTES,
        maxTestsPerChunk: options.maxTestsPerChunk ?? CHUNK_MAX_TESTS
      });
    }
    chunkBodies = chunkObjects.map((c) => JSON.stringify(c));
    if (chunkBodies.length > 1 && !runBatchId) {
      runBatchId = `batch_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    }
  } else {
    const mergedXml = mergeJunitReports(rawPayloads);
    const xmlBytes = Buffer.byteLength(mergedXml, 'utf8');
    if (xmlBytes > MAX_FORGE_PAYLOAD_BYTES) {
      throw new Error(
        `Report payload (${xmlBytes} bytes after slimming) exceeds Forge Web Trigger safety limit (${MAX_FORGE_PAYLOAD_BYTES} bytes). Split sharded reports across multiple upload steps.`
      );
    }
    stats = summarizeReport('junit-xml', mergedXml);
    chunkBodies = [mergedXml];
  }

  for (const cb of chunkBodies) {
    const cbLen = Buffer.byteLength(cb, 'utf8');
    if (cbLen > MAX_FORGE_PAYLOAD_BYTES) {
      throw new Error(
        `Report chunk (${cbLen} bytes) exceeds Forge Web Trigger safety limit (${MAX_FORGE_PAYLOAD_BYTES} bytes).`
      );
    }
  }

  const byteLength = chunkBodies.reduce((sum, cb) => sum + Buffer.byteLength(cb, 'utf8'), 0);
  const totalChunks = chunkBodies.length;
  let allOk = true;
  let statusCode = 200;
  let responseText = '';

  for (let idx = 0; idx < totalChunks; idx += 1) {
    const chunkBody = chunkBodies[idx];
    const url = new URL(webtriggerUrl);
    url.searchParams.set('projectKey', projectKey);
    url.searchParams.set('format', format);
    url.searchParams.set('runName', runName);
    if (branch) url.searchParams.set('branch', branch);
    if (commitSha) url.searchParams.set('commitSha', commitSha);
    if (runBatchId) {
      url.searchParams.set('runBatchId', runBatchId);
      url.searchParams.set('chunkIndex', String(idx + 1));
      url.searchParams.set('totalChunks', String(totalChunks));
    }

    const headers = {
      'Content-Type': format === 'junit-xml' ? 'application/xml' : 'application/json'
    };
    if (authMode === 'bearer') {
      headers.Authorization = `Bearer ${webhookToken}`;
    } else {
      headers['X-ForgeQA-Signature'] = computeHmacSignature(webhookToken, chunkBody);
    }

    const response = await fetchImpl(url.toString(), {
      method: 'POST',
      headers,
      body: chunkBody
    });

    responseText = await response.text();
    statusCode = response.status;
    if (!response.ok) {
      allOk = false;
      break;
    }
  }

  let prComment = { action: 'skipped', commentId: null, statusCode: null };
  if (commentOnPr && githubToken && repository && prNumber) {
    try {
      const commentBody = buildPrCommentMarkdown({
        projectKey,
        stats,
        shardsMerged: matchedFiles.length,
        statusCode
      });
      prComment = await upsertPrComment({
        fetchImpl,
        apiUrl: githubApiUrl,
        repository,
        prNumber,
        githubToken,
        projectKey,
        body: commentBody
      });
    } catch (err) {
      console.warn(
        `ForgeQA PR comment warning: ${err instanceof Error ? err.message : String(err)}`
      );
      prComment = { action: 'error', commentId: null, statusCode: null };
    }
  }

  appendStepOutputs(env.GITHUB_OUTPUT, {
    'status-code': statusCode,
    'total-tests': stats.total,
    passed: stats.passed,
    failed: stats.failed,
    skipped: stats.skipped,
    'shards-merged': matchedFiles.length,
    'chunks-uploaded': totalChunks,
    'run-batch-id': runBatchId,
    'payload-bytes': byteLength,
    'pr-comment-action': prComment.action
  });

  appendStepSummary(env.GITHUB_STEP_SUMMARY, {
    projectKey,
    format,
    runName,
    shardsMerged: matchedFiles.length,
    stats,
    statusCode
  });

  if (!allOk && failOnError) {
    throw new Error(`ForgeQA upload failed with HTTP ${statusCode}: ${responseText}`);
  }

  return {
    ok: allOk,
    statusCode,
    responseText,
    stats,
    shardsMerged: matchedFiles.length,
    chunksUploaded: totalChunks,
    runBatchId: runBatchId || null,
    rawTotalBytes,
    payloadBytes: byteLength,
    prComment
  };
}

const isDirectExecution = (() => {
  if (!process.argv[1]) return false;
  const entryPath = path.resolve(process.argv[1]);
  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  return process.platform === 'win32'
    ? entryPath.toLowerCase() === selfPath.toLowerCase()
    : entryPath === selfPath;
})();

if (isDirectExecution) {
  runAction()
    .then((res) => {
      const rawKb = (res.rawTotalBytes / 1024).toFixed(1);
      const slimKb = (res.payloadBytes / 1024).toFixed(1);
      console.log(
        `Slimmed payload from ${rawKb} KiB -> ${slimKb} KiB (${res.shardsMerged} shard file(s) merged)`
      );
      console.log(
        `ForgeQA upload completed: HTTP ${res.statusCode} (${res.stats.passed}/${res.stats.total} passed, ${res.stats.failed} failed, pr-comment=${res.prComment.action})`
      );
    })
    .catch((err) => {
      console.error(`ForgeQA Action error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}
