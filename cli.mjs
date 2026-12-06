#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAction } from './index.mjs';

export function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const eqIdx = token.indexOf('=');
    if (eqIdx > 2) {
      args[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      args[key] = next;
      i += 1;
    } else {
      args[key] = 'true';
    }
  }
  return args;
}

export function detectUniversalCiContext(env = process.env) {
  if (env.GITLAB_CI) {
    return {
      provider: 'GitLab CI',
      branch: env.CI_COMMIT_REF_NAME || '',
      commitSha: env.CI_COMMIT_SHA || '',
      runName: `GitLab CI #${env.CI_PIPELINE_IID || env.CI_PIPELINE_ID || Date.now()}`,
      runUrl: env.CI_PIPELINE_URL || ''
    };
  }
  if (env.BITBUCKET_BUILD_NUMBER) {
    return {
      provider: 'Bitbucket Pipelines',
      branch: env.BITBUCKET_BRANCH || '',
      commitSha: env.BITBUCKET_COMMIT || '',
      runName: `Bitbucket Pipelines #${env.BITBUCKET_BUILD_NUMBER}`,
      runUrl: env.BITBUCKET_GIT_HTTP_ORIGIN
        ? `${env.BITBUCKET_GIT_HTTP_ORIGIN.replace(/\.git$/, '')}/pipelines/results/${env.BITBUCKET_BUILD_NUMBER}`
        : ''
    };
  }
  if (env.JENKINS_URL || env.BUILD_URL) {
    return {
      provider: 'Jenkins',
      branch: env.GIT_BRANCH || env.BRANCH_NAME || '',
      commitSha: env.GIT_COMMIT || '',
      runName: `Jenkins ${env.JOB_NAME || 'Build'} #${env.BUILD_NUMBER || Date.now()}`,
      runUrl: env.BUILD_URL || ''
    };
  }
  return {
    provider: env.GITHUB_ACTIONS ? 'GitHub Actions' : 'CLI',
    branch: env.GITHUB_REF_NAME || '',
    commitSha: env.GITHUB_SHA || '',
    runName: env.GITHUB_RUN_NUMBER ? `GitHub Actions #${env.GITHUB_RUN_NUMBER}` : `ForgeQA CLI ${new Date().toISOString()}`,
    runUrl: ''
  };
}

export async function runCli(argv = process.argv.slice(2), env = process.env, fetchImpl = globalThis.fetch) {
  const args = parseCliArgs(argv);
  if (args.help === 'true') {
    return {
      help: true,
      usage:
        'Usage: forgeqa-upload --url <webtrigger-url> --token <token> --project <KEY> --report <path-or-glob> [--format playwright-json|junit-xml] [--run-name <name>] [--branch <branch>] [--commit <sha>] [--auth-mode hmac|bearer] [--fail-on-error]'
    };
  }

  const ci = detectUniversalCiContext(env);
  return runAction({
    env,
    fetchImpl,
    webtriggerUrl: args.url || env.FORGEQA_WEBTRIGGER_URL || '',
    webhookToken: args.token || env.FORGEQA_WEBHOOK_TOKEN || '',
    projectKey: args.project || env.FORGEQA_PROJECT_KEY || '',
    reportPath: args.report || env.FORGEQA_REPORT_PATH || '',
    format: args.format || env.FORGEQA_FORMAT || 'playwright-json',
    runName: args['run-name'] || env.FORGEQA_RUN_NAME || ci.runName,
    branch: args.branch || env.FORGEQA_BRANCH || ci.branch,
    commitSha: args.commit || env.FORGEQA_COMMIT_SHA || ci.commitSha,
    runUrl: args['run-url'] || ci.runUrl,
    authMode: args['auth-mode'] || env.FORGEQA_AUTH_MODE || 'hmac',
    failOnError: args['fail-on-error'] === 'true' || env.FORGEQA_FAIL_ON_ERROR === 'true',
    runBatchId: args['batch-id'] || ''
  });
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
  runCli()
    .then((res) => {
      if (res.help) {
        console.log(res.usage);
        return;
      }
      const rawKb = (res.rawTotalBytes / 1024).toFixed(1);
      const slimKb = (res.payloadBytes / 1024).toFixed(1);
      console.log(
        `ForgeQA CLI upload completed: HTTP ${res.statusCode} (${res.stats.passed}/${res.stats.total} passed, ${res.stats.failed} failed, ${res.shardsMerged} shard(s), ${res.chunksUploaded} chunk(s), ${rawKb} KiB -> ${slimKb} KiB)`
      );
    })
    .catch((err) => {
      console.error(`ForgeQA CLI error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}
