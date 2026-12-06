# ForgeQA — Playwright, Cypress, Vitest & Pytest to Jira (Zero-Egress GitHub Action & CLI)

[![Runs on Atlassian](https://img.shields.io/badge/Atlassian%20Forge-Runs%20on%20Atlassian%20(Zero%20Egress)-0052CC?style=flat-square)](https://berylapps.com)
[![Node 20 Zero Dependencies](https://img.shields.io/badge/Node%2020-Zero%20Dependencies-339933?style=flat-square)](https://github.com/berylapps/playwright-to-jira-action)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](LICENSE)

Push **Playwright JSON** (single file, sharded glob, or 500–2,000+ test enterprise suites via automatic multi-chunk batching) or **JUnit XML** (Cypress, Vitest, Pytest, Jest) straight into **Jira Cloud** in 5 lines of YAML or one CLI command — with **zero external SaaS servers**, **zero manual test-case migration**, **automatic base64 slimming (`< 950 KiB`)**, **automatic `@PROJ-123` Story linking & Native Jira JQL sync**, **Known-Bug Deduplication**, a **10-Run & Retry-Flaky Radar with Quarantine**, and an optional **auto-updating GitHub PR Battle-Report Comment**.

> **Powered by [ForgeQA V2.0](https://berylapps.com)** (100% native Atlassian Forge · `Runs on Atlassian` zero external egress · [Docs](https://berylapps.com/docs) · [Watch 45s HD Demo](https://berylapps.com/assets/forgeqa-demo-45s.mp4))

![ForgeQA V2.0 Demo](forgeqa-demo-github.gif)

---

## Why Teams Use ForgeQA Instead of `$700+/mo` Legacy QA Plugins

| Capability | ForgeQA V2.0 (Native Forge) | Legacy External Connect Plugins |
|---|---|---|
| **Architecture & Security** | 100% Native Forge (`Runs on Atlassian`, zero external egress) | External SaaS servers & Connect EOS (Jan 2027) |
| **Time to First Value** | **5 minutes** — tag tests `@PROJ-123`, zero manual migration | Weeks of manual test-case import & issue-type bloat |
| **CI Radar & Flaky Quarantine** | 15-run trends, Top 10 Slowest, 10-run + `retry_flaky` Quarantine | Separate paid add-ons or no retry-flaky detection |
| **Release Test Cycles & JQL** | Go/No-Go Release Readiness, `forgeqaFailedCount > 0`, Dashboard Gadget | Heavy custom JQL or external BI exports |
| **Manual QA + Rovo AI** | Dual-Track Issue Panel, Jira Native Attachments, Shared Steps, Datasets, Rovo AI (`$0` fee) | Extra AI credits / per-seat upcharges |

> **Transparent Early Access Beta**: Free forever for Jira sites with `<= 10` users. Teams with `11+` users enjoy full V2.0 access during Early Access Beta and lock in **Founding Beta Team pricing (50% off for the first 12 months)** with at least **30 days advance written notice** before Paid via Atlassian launches.

---

## Quick Start (Sharded Playwright + Optional PR Comment Bot)

1. Install **ForgeQA** on your Jira Cloud site (see [berylapps.com/docs](https://berylapps.com/docs)).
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

## Universal Zero-Dependency CLI (GitLab CI, Bitbucket Pipelines & Jenkins)

Works out of the box without installing any npm package — auto-detects branch, commit SHA, pipeline number, and run URL from CI environment variables:

```bash
npx -y github:berylapps/playwright-to-jira-action \
  --url "$FORGEQA_WEBTRIGGER_URL" \
  --token "$FORGEQA_WEBHOOK_TOKEN" \
  --project "PAY" \
  --report "playwright-report/shard-*.json" \
  --format playwright-json
```

Use `--format junit-xml` for **Cypress**, **Vitest**, **Pytest**, or **Jest** JUnit XML reports.

## Key Production Features

- **Zero External npm Dependencies**: Pure Node 20 built-ins (`node:crypto`, `node:fs`, `node:path`, `fetch`).
- **Playwright Sharding Glob Merge**: Pass `playwright-report/shard-*.json` or comma-separated paths; all shards merge deterministically before upload.
- **Automatic Payload Slimming (`< 950 KiB`)**: Strips multi-megabyte base64 screenshots/traces and noisy stdout while preserving clean error stacks, durations, tags/annotations, and GitHub Run/PR/Commit URLs.
- **Auto-Chunking for 500–2,000+ Test Suites**: Automatically splits large reports (`> 150` tests or `> 850 KiB`) into sequential HMAC-signed chunks sharing a `runBatchId`, merged cleanly into a single Jira CI Run.
- **Idempotent PR Battle-Report Comment**: Posts a single clean PR comment (and updates it in place on subsequent pushes) summarizing Pass/Fail/Skipped, linked Jira Stories, and top failures.
- **HMAC-SHA256 Signing by Default**: Payloads are signed with `X-ForgeQA-Signature: sha256=...` and verified against your per-project encrypted Forge Secret Store token.

## Links & Support

- **Website**: [https://berylapps.com](https://berylapps.com)
- **Documentation & 6-Framework Templates**: [https://berylapps.com/docs](https://berylapps.com/docs)
- **Privacy Policy (Zero External Egress)**: [https://berylapps.com/privacy](https://berylapps.com/privacy)
- **Support**: [support@berylapps.com](mailto:support@berylapps.com) · [https://berylapps.com/support](https://berylapps.com/support)
