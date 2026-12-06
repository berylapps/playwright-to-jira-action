# ForgeQA Playwright & JUnit to Jira (Zero-Egress GitHub Action)

Push **Playwright JSON** (single file, sharded glob, or 500–2,000+ test enterprise suites via automatic multi-chunk batching) or **JUnit XML** test results straight into **Jira Cloud** in 5 lines of YAML or one CLI command — with **zero external SaaS servers**, **automatic base64 attachment slimming (`< 950 KiB`)**, **automatic `@PROJ-123` Story linking & Native JQL sync**, **Sentry-grade Error Fingerprinting & Known-Bug Deduplication**, a **10-Run & Retry-Flaky Radar**, and an optional **auto-updating GitHub PR Battle-Report Comment**.

Powered by **ForgeQA** (100% native Atlassian Forge · `"Runs on Atlassian"` zero external egress).

## Quick Start (Sharded Playwright + Optional PR Comment Bot)

1. Install **ForgeQA** on your Jira Cloud site.
2. Open **ForgeQA → 1. CI/CD & Flaky Radar** in your Jira project, copy the **Static Web Trigger URL**, and click **Generate Project Token**.
3. Save both as GitHub repository secrets: `FORGEQA_WEBTRIGGER_URL` and `FORGEQA_WEBHOOK_TOKEN`.
4. Add this step to `.github/workflows/playwright.yml`:

```yaml
permissions:
  contents: read
  pull-requests: write # Only needed if enabling optional PR comments

steps:
  - name: Upload Sharded Playwright Results to Jira (ForgeQA)
    if: always()
    uses: berylapps/playwright-to-jira-action@v1
    with:
      webtrigger-url: ${{ secrets.FORGEQA_WEBTRIGGER_URL }}
      webhook-token: ${{ secrets.FORGEQA_WEBHOOK_TOKEN }}
      project-key: 'PAY'
      report-path: 'playwright-report/shard-*.json'
      format: 'playwright-json'
      github-token: ${{ secrets.GITHUB_TOKEN }} # Optional: auto-creates/updates 1 PR summary comment
```

## Key Production Features
- **Zero External npm Dependencies**: Pure Node 20 built-ins (`node:crypto`, `node:fs`, `node:path`, `fetch`).
- **Playwright Sharding Glob Merge**: Pass `playwright-report/shard-*.json` or comma-separated paths; all shards are merged deterministically before upload.
- **Automatic Payload Slimming (`< 950 KiB`)**: Strips multi-megabyte base64 screenshots/traces and noisy stdout while preserving clean error stacks, durations, tags/annotations, and GitHub Run/PR/Commit URLs.
- **Idempotent PR Battle-Report Comment**: Posts a single clean PR comment (and updates it in place on subsequent pushes) summarizing Pass/Fail/Skipped, linked Jira Stories, and top failures.
- **Auto-Chunking for 500–2,000+ Test Suites**: Automatically splits large Playwright reports (`> 150` tests or `> 850 KiB`) into sequential HMAC-signed chunks sharing a `runBatchId`, merged cleanly into a single Jira CI Run.
- **Universal Zero-Dependency CLI (`npx -y github:berylapps/playwright-to-jira-action`)**: Works out of the box on **GitLab CI**, **Bitbucket Pipelines**, and **Jenkins** — auto-detects branch, commit SHA, pipeline number, and run URL from CI environment variables:

```bash
npx -y github:berylapps/playwright-to-jira-action \
  --url "$FORGEQA_WEBTRIGGER_URL" \
  --token "$FORGEQA_WEBHOOK_TOKEN" \
  --project "PAY" \
  --report "playwright-report/shard-*.json" \
  --format playwright-json
```
- **HMAC-SHA256 Signing by Default**: Payloads are signed with `X-ForgeQA-Signature: sha256=...` and verified against your per-project encrypted Forge Secret Store token.
