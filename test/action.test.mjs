import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  MAX_FORGE_PAYLOAD_BYTES,
  computeHmacSignature,
  resolveReportFiles,
  runAction
} from '../index.mjs';
import { runCli } from '../cli.mjs';

function startMockForgeServer(expectedToken) {
  return new Promise((resolve) => {
    const received = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const url = new URL(req.url, 'http://127.0.0.1');
        const sig = req.headers['x-forgeqa-signature'];
        const auth = req.headers.authorization;
        const expectedSig = `sha256=${crypto
          .createHmac('sha256', expectedToken)
          .update(rawBody, 'utf8')
          .digest('hex')}`;

        const okHmac = typeof sig === 'string' && sig === expectedSig;
        const okBearer = typeof auth === 'string' && auth === `Bearer ${expectedToken}`;

        received.push({
          method: req.method,
          searchParams: Object.fromEntries(url.searchParams.entries()),
          headers: req.headers,
          rawBody
        });

        if (!okHmac && !okBearer) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'accepted' }));
      });
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}/webtrigger/forgeqa-ci-webhook`,
        received,
        close: () => new Promise((r) => server.close(r))
      });
    });
  });
}

function startMockGitHubApiServer(expectedGhToken) {
  return new Promise((resolve) => {
    const comments = [];
    const requests = [];
    let nextId = 500;

    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, rawBody });

        if (req.headers.authorization !== `Bearer ${expectedGhToken}`) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'Bad credentials' }));
          return;
        }

        if (req.method === 'GET' && /\/issues\/\d+\/comments/.test(req.url)) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(comments));
          return;
        }

        if (req.method === 'POST' && /\/issues\/\d+\/comments/.test(req.url)) {
          const parsed = JSON.parse(rawBody);
          const created = { id: ++nextId, body: parsed.body };
          comments.push(created);
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(created));
          return;
        }

        const patchMatch = req.url.match(/\/issues\/comments\/(\d+)/);
        if (req.method === 'PATCH' && patchMatch) {
          const id = Number(patchMatch[1]);
          const parsed = JSON.parse(rawBody);
          const target = comments.find((c) => c.id === id);
          if (target) {
            target.body = parsed.body;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(target));
            return;
          }
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Not Found' }));
      });
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        apiUrl: `http://127.0.0.1:${addr.port}`,
        comments,
        requests,
        close: () => new Promise((r) => server.close(r))
      });
    });
  });
}

test('1. Uploads Playwright JSON with HMAC-SHA256 signature and writes GitHub Job Summary', async () => {
  const token = 'fqa_testsecret_0123456789abcdef';
  const server = await startMockForgeServer(token);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgeqa-action-'));
  const reportPath = path.join(tmpDir, 'results.json');
  const summaryPath = path.join(tmpDir, 'summary.md');
  const outputPath = path.join(tmpDir, 'output.txt');

  const pwJson = JSON.stringify({
    suites: [
      {
        title: 'checkout.spec.ts',
        specs: [
          { title: 'pays cleanly @SAM1-12', tests: [{ results: [{ status: 'passed', duration: 320 }] }] },
          { title: 'rejects bad card @SAM1-12', tests: [{ results: [{ status: 'failed', duration: 510 }] }] }
        ]
      }
    ]
  });
  fs.writeFileSync(reportPath, pwJson, 'utf8');

  try {
    const res = await runAction({
      env: {
        INPUT_WEBTRIGGER_URL: server.url,
        INPUT_WEBHOOK_TOKEN: token,
        INPUT_PROJECT_KEY: 'SAM1',
        INPUT_REPORT_PATH: reportPath,
        INPUT_FORMAT: 'playwright-json',
        INPUT_RUN_NAME: 'Playwright PR #99',
        GITHUB_REF_NAME: 'feat/checkout',
        GITHUB_SHA: 'deadbeef1234',
        GITHUB_STEP_SUMMARY: summaryPath,
        GITHUB_OUTPUT: outputPath
      }
    });

    assert.equal(res.ok, true);
    assert.equal(res.statusCode, 200);
    assert.equal(res.stats.total, 2);
    assert.equal(res.stats.passed, 1);
    assert.equal(res.stats.failed, 1);

    assert.equal(server.received.length, 1);
    assert.equal(server.received[0].searchParams.projectKey, 'SAM1');
    assert.equal(server.received[0].searchParams.format, 'playwright-json');
    assert.equal(server.received[0].searchParams.branch, 'feat/checkout');
    assert.equal(
      server.received[0].headers['x-forgeqa-signature'],
      computeHmacSignature(token, server.received[0].rawBody)
    );

    const summaryText = fs.readFileSync(summaryPath, 'utf8');
    assert.match(summaryText, /ForgeQA Zero-Egress CI Upload Summary/);
    assert.match(summaryText, /SAM1/);
    const outputText = fs.readFileSync(outputPath, 'utf8');
    assert.match(outputText, /status-code=200/);
    assert.match(outputText, /total-tests=2/);
    assert.match(outputText, /shards-merged=1/);
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('2. Uploads JUnit XML with Bearer auth mode', async () => {
  const token = 'fqa_junit_secret_9876543210';
  const server = await startMockForgeServer(token);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgeqa-junit-'));
  const reportPath = path.join(tmpDir, 'junit.xml');

  fs.writeFileSync(
    reportPath,
    `<testsuite name="api"><testcase classname="Orders" name="creates order SAM1-5" time="0.25"/><testcase classname="Orders" name="skips legacy" time="0"><skipped/></testcase></testsuite>`,
    'utf8'
  );

  try {
    const res = await runAction({
      env: {
        INPUT_WEBTRIGGER_URL: server.url,
        INPUT_WEBHOOK_TOKEN: token,
        INPUT_PROJECT_KEY: 'SAM1',
        INPUT_REPORT_PATH: reportPath,
        INPUT_FORMAT: 'junit-xml',
        INPUT_AUTH_MODE: 'bearer'
      }
    });

    assert.equal(res.ok, true);
    assert.equal(res.statusCode, 200);
    assert.equal(res.stats.total, 2);
    assert.equal(res.stats.passed, 1);
    assert.equal(res.stats.skipped, 1);
    assert.equal(server.received[0].headers.authorization, `Bearer ${token}`);
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('3. Rejects unauthorized tokens when fail-on-error is true and guards >950 KiB JUnit payloads', async () => {
  const server = await startMockForgeServer('fqa_expected_secret_1234');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgeqa-err-'));
  const smallReport = path.join(tmpDir, 'small.json');
  const hugeJunit = path.join(tmpDir, 'huge.xml');

  fs.writeFileSync(smallReport, JSON.stringify({ suites: [] }), 'utf8');
  fs.writeFileSync(hugeJunit, `<testsuite>${'x'.repeat(MAX_FORGE_PAYLOAD_BYTES + 128)}</testsuite>`, 'utf8');

  try {
    await assert.rejects(
      () =>
        runAction({
          env: {
            INPUT_WEBTRIGGER_URL: server.url,
            INPUT_WEBHOOK_TOKEN: 'fqa_wrong_secret_9999',
            INPUT_PROJECT_KEY: 'SAM1',
            INPUT_REPORT_PATH: smallReport,
            INPUT_FAIL_ON_ERROR: 'true'
          }
        }),
      /HTTP 401/
    );

    await assert.rejects(
      () =>
        runAction({
          env: {
            INPUT_WEBTRIGGER_URL: server.url,
            INPUT_WEBHOOK_TOKEN: 'fqa_expected_secret_1234',
            INPUT_PROJECT_KEY: 'SAM1',
            INPUT_REPORT_PATH: hugeJunit,
            INPUT_FORMAT: 'junit-xml'
          }
        }),
      /exceeds Forge Web Trigger safety limit/
    );
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('4. Merges sharded Playwright JSON via glob and auto-slims >1.2 MiB base64 attachments under 950 KiB', async () => {
  const token = 'fqa_shard_secret_abcdef012345';
  const server = await startMockForgeServer(token);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgeqa-shards-'));
  const shard1Path = path.join(tmpDir, 'shard-1.json');
  const shard2Path = path.join(tmpDir, 'shard-2.json');

  const hugeBase64Png = 'A'.repeat(1_250_000); // > 1.2 MiB base64 blob
  const hugeStdout = Array.from({ length: 200 }, (_, i) => ({ text: `noisy log line ${i} ${'x'.repeat(100)}` }));

  fs.writeFileSync(
    shard1Path,
    JSON.stringify({
      config: { hugePadding: 'Z'.repeat(50_000) },
      suites: [
        {
          title: 'auth.spec.ts',
          file: 'tests/auth.spec.ts',
          specs: [
            {
              title: 'logs in with SSO @SAM1-7',
              tags: ['@SAM1-7'],
              tests: [
                {
                  projectName: 'chromium',
                  results: [
                    {
                      status: 'passed',
                      duration: 410,
                      attachments: [{ name: 'screenshot', contentType: 'image/png', body: hugeBase64Png }],
                      stdout: hugeStdout
                    }
                  ]
                }
              ]
            }
          ]
        }
      ]
    }),
    'utf8'
  );

  fs.writeFileSync(
    shard2Path,
    JSON.stringify({
      suites: [
        {
          title: 'billing.spec.ts',
          file: 'tests/billing.spec.ts',
          specs: [
            {
              title: 'charges card cleanly @SAM1-9',
              tags: ['@SAM1-9'],
              tests: [
                {
                  projectName: 'chromium',
                  annotations: [{ type: 'jira', description: 'SAM1-9' }],
                  results: [
                    {
                      status: 'failed',
                      duration: 2150,
                      error: {
                        message: '\u001b[31mTimeoutError: locator("[data-testid=pay]") timed out after 5000ms\u001b[0m',
                        stack: 'at tests/billing.spec.ts:44:12'
                      },
                      attachments: [{ name: 'trace.zip', body: 'B'.repeat(200_000) }]
                    }
                  ]
                }
              ]
            }
          ]
        }
      ]
    }),
    'utf8'
  );

  try {
    const globPattern = path.join(tmpDir, 'shard-*.json');
    assert.equal(resolveReportFiles(globPattern).length, 2);

    const res = await runAction({
      env: {
        INPUT_WEBTRIGGER_URL: server.url,
        INPUT_WEBHOOK_TOKEN: token,
        INPUT_PROJECT_KEY: 'SAM1',
        INPUT_REPORT_PATH: globPattern,
        INPUT_FORMAT: 'playwright-json',
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_REPOSITORY: 'acme/billing-web',
        GITHUB_RUN_ID: '987654',
        GITHUB_RUN_NUMBER: '42',
        GITHUB_REF: 'refs/pull/18/merge',
        GITHUB_SHA: 'abcdef123456'
      }
    });

    assert.equal(res.ok, true);
    assert.equal(res.shardsMerged, 2);
    assert.ok(res.rawTotalBytes > 1_400_000, 'raw sharded input should exceed 1.4 MB');
    assert.ok(res.payloadBytes < 50_000, 'slimmed upload payload should be < 50 KB');
    assert.equal(res.stats.total, 2);
    assert.equal(res.stats.passed, 1);
    assert.equal(res.stats.failed, 1);
    assert.deepEqual(res.stats.linkedStories, ['SAM1-7', 'SAM1-9']);

    const uploaded = JSON.parse(server.received[0].rawBody);
    assert.equal(uploaded.forgeqaMeta.shardedFiles, 2);
    assert.equal(uploaded.forgeqaMeta.runUrl, 'https://github.com/acme/billing-web/actions/runs/987654');
    assert.equal(uploaded.forgeqaMeta.prUrl, 'https://github.com/acme/billing-web/pull/18');
    assert.equal(uploaded.suites.length, 2);
    assert.equal(uploaded.suites[0].specs[0].tests[0].results[0].attachments, undefined);
    assert.equal(uploaded.suites[0].specs[0].tests[0].results[0].stdout, undefined);
    assert.match(uploaded.suites[1].specs[0].tests[0].results[0].error.message, /TimeoutError/);
    assert.doesNotMatch(uploaded.suites[1].specs[0].tests[0].results[0].error.message, /\u001b\[/);
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('5. Creates and idempotently updates GitHub PR battle-report comment via native fetch', async () => {
  const token = 'fqa_prbot_secret_99998888';
  const ghToken = 'ghs_mock_token_123456';
  const forgeServer = await startMockForgeServer(token);
  const ghServer = await startMockGitHubApiServer(ghToken);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgeqa-prbot-'));
  const reportPath = path.join(tmpDir, 'pw.json');
  const eventPath = path.join(tmpDir, 'event.json');

  fs.writeFileSync(eventPath, JSON.stringify({ pull_request: { number: 77 } }), 'utf8');
  fs.writeFileSync(
    reportPath,
    JSON.stringify({
      suites: [
        {
          title: 'checkout.spec.ts',
          specs: [
            { title: 'passes cart @SAM1-7', tests: [{ results: [{ status: 'passed', duration: 200 }] }] },
            {
              title: 'fails coupon @SAM1-7',
              tests: [
                {
                  results: [
                    { status: 'failed', duration: 900, error: { message: 'Expected discount 20% but got 0%' } }
                  ]
                }
              ]
            }
          ]
        }
      ]
    }),
    'utf8'
  );

  try {
    // First run -> POST creates comment
    const first = await runAction({
      env: {
        INPUT_WEBTRIGGER_URL: forgeServer.url,
        INPUT_WEBHOOK_TOKEN: token,
        INPUT_PROJECT_KEY: 'SAM1',
        INPUT_REPORT_PATH: reportPath,
        INPUT_GITHUB_TOKEN: ghToken,
        INPUT_GITHUB_API_URL: ghServer.apiUrl,
        GITHUB_REPOSITORY: 'acme/billing-web',
        GITHUB_EVENT_PATH: eventPath
      }
    });
    assert.equal(first.prComment.action, 'created');
    assert.equal(ghServer.comments.length, 1);
    assert.match(ghServer.comments[0].body, /ForgeQA Test Report/);
    assert.match(ghServer.comments[0].body, /SAM1-7/);
    assert.match(ghServer.comments[0].body, /Expected discount 20%/);
    assert.match(ghServer.comments[0].body, /Powered by ForgeQA · Runs on Atlassian/);

    // Second run on same PR -> PATCH updates existing comment in place (no spam)
    fs.writeFileSync(
      reportPath,
      JSON.stringify({
        suites: [
          {
            title: 'checkout.spec.ts',
            specs: [
              { title: 'passes cart @SAM1-7', tests: [{ results: [{ status: 'passed', duration: 200 }] }] },
              { title: 'passes coupon @SAM1-7', tests: [{ results: [{ status: 'passed', duration: 310 }] }] }
            ]
          }
        ]
      }),
      'utf8'
    );

    const second = await runAction({
      env: {
        INPUT_WEBTRIGGER_URL: forgeServer.url,
        INPUT_WEBHOOK_TOKEN: token,
        INPUT_PROJECT_KEY: 'SAM1',
        INPUT_REPORT_PATH: reportPath,
        INPUT_GITHUB_TOKEN: ghToken,
        INPUT_GITHUB_API_URL: ghServer.apiUrl,
        GITHUB_REPOSITORY: 'acme/billing-web',
        GITHUB_EVENT_PATH: eventPath
      }
    });
    assert.equal(second.prComment.action, 'updated');
    assert.equal(ghServer.comments.length, 1);
    assert.match(ghServer.comments[0].body, /All Tests Passed/);
    assert.match(ghServer.comments[0].body, /100%/);
  } finally {
    await forgeServer.close();
    await ghServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('6. Auto-chunks 320-test Playwright suite into 3 HMAC-signed sequential batches and preserves retries', async () => {
  const token = 'fqa_chunk_secret_1234567890';
  const server = await startMockForgeServer(token);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgeqa-chunk-'));
  const reportPath = path.join(tmpDir, 'large-suite.json');

  const specs = Array.from({ length: 320 }, (_, i) => ({
    title: `handles enterprise case #${i + 1} @SAM1-7`,
    file: 'tests/enterprise.spec.ts',
    tests: [
      {
        projectName: 'chromium',
        results:
          i === 0
            ? [
                { status: 'failed', duration: 1200, error: { message: 'Transient socket hangup' } },
                { status: 'passed', duration: 600, retry: 1 }
              ]
            : [{ status: 'passed', duration: 180 }]
      }
    ]
  }));

  fs.writeFileSync(
    reportPath,
    JSON.stringify({ suites: [{ title: 'enterprise.spec.ts', file: 'tests/enterprise.spec.ts', specs }] }),
    'utf8'
  );

  try {
    const res = await runAction({
      env: {
        INPUT_WEBTRIGGER_URL: server.url,
        INPUT_WEBHOOK_TOKEN: token,
        INPUT_PROJECT_KEY: 'SAM1',
        INPUT_REPORT_PATH: reportPath,
        INPUT_RUN_NAME: 'Enterprise 320-Test Suite'
      }
    });

    assert.equal(res.ok, true);
    assert.equal(res.stats.total, 320);
    assert.equal(res.chunksUploaded, 3);
    assert.ok(res.runBatchId && res.runBatchId.startsWith('batch_'));
    assert.equal(server.received.length, 3);

    const batchIds = new Set(server.received.map((r) => r.searchParams.runBatchId));
    assert.equal(batchIds.size, 1);
    assert.deepEqual(
      server.received.map((r) => r.searchParams.chunkIndex),
      ['1', '2', '3']
    );
    assert.deepEqual(
      server.received.map((r) => r.searchParams.totalChunks),
      ['3', '3', '3']
    );

    const firstChunk = JSON.parse(server.received[0].rawBody);
    const firstTestResults = firstChunk.suites[0].specs[0].tests[0].results;
    assert.equal(firstTestResults.length, 2, 'retry attempts must be preserved');
    assert.equal(firstTestResults[0].status, 'failed');
    assert.equal(firstTestResults[1].status, 'passed');
    assert.equal(firstTestResults[1].retry, 1);
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('7. Universal CLI (cli.mjs) auto-detects GitLab CI env and uploads via real HTTP', async () => {
  const token = 'fqa_gitlab_secret_abcdef0123';
  const server = await startMockForgeServer(token);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgeqa-cli-'));
  const reportPath = path.join(tmpDir, 'gl-results.json');

  fs.writeFileSync(
    reportPath,
    JSON.stringify({
      suites: [
        {
          title: 'gitlab-smoke.spec.ts',
          specs: [
            {
              title: 'verifies invoice API @SAM1-7',
              tests: [
                {
                  results: [
                    {
                      status: 'passed',
                      duration: 420,
                      attachments: [{ name: 'trace', path: 'https://gitlab.example.com/artifacts/trace.zip' }]
                    }
                  ]
                }
              ]
            }
          ]
        }
      ]
    }),
    'utf8'
  );

  try {
    const res = await runCli(
      ['--url', server.url, '--token', token, '--project', 'SAM1', '--report', reportPath],
      {
        GITLAB_CI: 'true',
        CI_COMMIT_REF_NAME: 'release/v1.5',
        CI_COMMIT_SHA: 'gl99887766',
        CI_PIPELINE_IID: '512',
        CI_PIPELINE_URL: 'https://gitlab.example.com/acme/web/-/pipelines/512',
        CI_PROJECT_PATH: 'acme/web'
      }
    );

    assert.equal(res.ok, true);
    assert.equal(res.statusCode, 200);
    assert.equal(server.received.length, 1);
    assert.equal(server.received[0].searchParams.branch, 'release/v1.5');
    assert.equal(server.received[0].searchParams.commitSha, 'gl99887766');
    assert.equal(server.received[0].searchParams.runName, 'GitLab CI #512');

    const body = JSON.parse(server.received[0].rawBody);
    assert.equal(body.forgeqaMeta.runUrl, 'https://gitlab.example.com/acme/web/-/pipelines/512');
    assert.equal(
      body.suites[0].specs[0].tests[0].results[0].attachments[0].path,
      'https://gitlab.example.com/artifacts/trace.zip'
    );
  } finally {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
