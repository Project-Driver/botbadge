# BotBadge

[![Verified AI Provenance - BotBadge](https://img.shields.io/badge/Verified%20AI%20Provenance-BotBadge-2d6bf0?style=flat)](https://project-driver.com/botbadge/)
[![License: MIT](https://img.shields.io/badge/License-MIT-1e9e6a?style=flat)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-0b1f3f?style=flat)](https://nodejs.org/)

**Give every AI coding agent its own scoped GitHub bot identity. Local, $0, fail-closed.**

BotBadge replaces shared personal tokens and anonymous commits with real, least-privilege GitHub Apps for every engineering role (`software-engineer`, `code-reviewer`, `release-engineer`). It works with any AI coding agent (Codex, Claude Code, Antigravity, Cursor, Aider, Copilot CLI, or custom scripts), on any machine, on any repository, with your bots' keys kept on your own computer and zero external runtime dependencies.

```sh
npm install -g @botbadge/cli
botbadge setup --product Acme --org acme
```

Learn more at [project-driver.com/botbadge](https://project-driver.com/botbadge/) | Built by [Project Driver](https://project-driver.com/)

![BotBadge pull request check](docs/listing/report-pass.png)

---

## Why BotBadge?

When coding agents run under your personal GitHub login, every commit looks like you wrote it, every agent inherits access to all of your repositories, and a reviewing agent shares the same push token as the coding agent.

BotBadge enforces four properties by default:

1. **Name it:** Each engineering job gets its own real GitHub App (`<Product> Software Engineer`, `<Product> Code Reviewer`, `<Product> Release Engineer`) so GitHub shows `*[bot]` badges natively on commits, pushes, and PRs.
2. **Fence it:** Installation tokens expire in 60 minutes, are pinned to a single `repository_id`, and are locked to fixed least-privilege role permissions in code. If token minting fails or repo config contains embedded credentials, BotBadge **fails closed** and never falls back to your personal `gh`, SSH, or git credentials.
3. **Track it:** A `prepare-commit-msg` hook (which runs even with `--no-verify` while chaining your existing repo hooks) stamps structured provenance trailers (`Bot-Role`, `Ran-on`, `Engine`, `Model`, `Agent`, `Lane`, `Requested-by`, `Requester-kind`, `Task`, `Tier`, `Reviewed-by`, `Review-verdict`) on every commit and writes a local `0600` audit trail to `~/.botbadge/log.jsonl`.
4. **Stop it:** `botbadge pause <role|all>` immediately halts new token issuance for one bot or all bots without touching your personal GitHub credentials.

---

## Comparison

| Capability | BotBadge (`@botbadge/cli` + `@botbadge/app`) | Personal PATs / `gh auth` | GitHub Actions `GITHUB_TOKEN` | Shared Machine Account |
| --- | --- | --- | --- | --- |
| **Distinct bot identity per role** | Yes (`*[bot]` GitHub App per role) | No (impersonates human) | Single `github-actions[bot]` | Single shared user |
| **Single-repository token scope** | Yes (`repository_ids` + 60m TTL) | Rarely (often account-wide) | Current workflow repo only | Account-wide |
| **Least-privilege role separation** | Enforced in code (reviewer cannot push) | Full human permissions | Per-workflow YAML | Shared permissions |
| **Runs locally on developer workstation** | Yes ($0, no Actions minutes required) | Yes | No (CI runner only) | Yes |
| **Fail-closed credential isolation** | Yes (scrubs `GH_TOKEN`, SSH, helpers) | No | N/A | Manual |
| **Automatic commit provenance trailers** | Yes (even with `--no-verify`) | No | Manual | No |
| **Separation-of-duties PR check** | Yes (`botbadge verify` + `@botbadge/app`) | No | Custom scripting | No |
| **Cost** | $0 forever (MIT) | $0 | Paid minutes on private repos | Extra seat cost on orgs |

---

## Packages

This monorepo contains three zero-runtime-dependency TypeScript packages (Node 20+):

| Package | Path | Purpose |
| --- | --- | --- |
| `@botbadge/cli` | [`packages/cli`](./packages/cli) | Local fail-closed runner, OS keychain encrypted store, git credential helper, commit hook chaining, provenance verifier, audit log, `doctor`, and `badge`. |
| `@botbadge/onboard` | [`packages/onboard`](./packages/onboard) | Loopback-only (`127.0.0.1`) GitHub App Manifest flow with CSRF `state` validation. Never prints or renders private keys. |
| `@botbadge/app` | [`packages/app`](./packages/app) | Optional free Cloudflare Workers GitHub App companion that evaluates `.github/botbadge.yml`, publishes `BotBadge Provenance` Check Runs, and applies informational PR labels with read-only code access. |

---

## Quickstart: Local CLI (`@botbadge/cli`)

### 1. Install and build

```bash
git clone https://github.com/Project-Driver/botbadge.git
cd botbadge
pnpm install --frozen-lockfile
pnpm build
pnpm test
```

### 2. Register your role GitHub Apps (one-time)

```bash
# Creates Software Engineer, Code Reviewer, and Release Engineer GitHub Apps
# via GitHub's native App Manifest flow and encrypts each PEM in your OS keychain
node packages/cli/dist/index.js setup --product Acme --org your-org
```

Default fixed least-privilege role matrix:

| Role Key | Display Name | GitHub Permissions |
| --- | --- | --- |
| `software-engineer` | `<Product> Software Engineer` | `contents: write`, `pull_requests: write` |
| `code-reviewer` | `<Product> Code Reviewer` | `contents: read`, `pull_requests: write` (cannot push) |
| `release-engineer` | `<Product> Release Engineer` | `contents: write`, `pull_requests: write`, `checks: read`, `statuses: read` |

#### Importing an existing GitHub App (`botbadge import`)

If you already created a GitHub App on GitHub (or are adding an existing role bot to a second workstation such as a `build-server`), import its App ID and downloaded `.pem` private key directly into BotBadge's encrypted vault:

```bash
botbadge import code-reviewer \
  --app-id 123456 \
  --key ./acme-code-reviewer.private-key.pem \
  --machine build-server \
  --delete-key
```

`botbadge import` signs a short-lived App JWT locally, fetches the app's metadata from `GET /app`, verifies its ID, display name, slug, `client_id`, and exact least-privilege role permissions (refusing elevated access such as `contents: write` on `code-reviewer`, or `workflows: write` / `administration: write` on any role), and encrypts the key in your local vault. Pass `--delete-key` to delete the plaintext `.pem` file automatically once the bot is safely stored; without `--delete-key`, remove the `.pem` file manually afterward.

### 3. Run any AI agent or command as a scoped bot

```bash
node packages/cli/dist/index.js run software-engineer \
  --engine Codex \
  --model gpt-5 \
  --requested-by alice \
  --requester-kind human \
  --task "#142" \
  --tier sub \
  --require-provenance \
  -- git commit -m "feat: add rate limiter"
```

Every bot commit is authored by `<slug>[bot]` and stamped with clean provenance trailers:

### 4. Verify commits, inspect logs, and pause bots

```bash
# Verify provenance trailers and separation of duties (author != reviewer)
botbadge verify HEAD --strict

# Generate standardized provenance trailers for PR descriptions
botbadge trailers software-engineer --engine Codex --requested-by alice --requester-kind human

# Summarize local activity by role, engine, model, requester kind, and tier
botbadge audit --last 50
botbadge log --role software-engineer --last 20

# Emergency stop for one bot or all bots
botbadge pause software-engineer
botbadge pause all
botbadge unpause software-engineer
```

---

## Pre-Flight Diagnostics (`botbadge doctor`)

Run an instant local pre-flight diagnostic before onboarding agents or debugging a workstation. `botbadge doctor` checks:

- Node.js version (`>= 20`)
- `git` availability
- Repository `prepare-commit-msg` hook status and credential isolation (`http.<url>.extraHeader`, embedded remote URLs)
- `~/.botbadge/` directory (`0700`) and sensitive file (`0600`) permissions
- Encryption key storage status (OS keychain vs `0600` fallback file, without ever reading or printing key material)
- Configured roles, encrypted key presence, and pause states

```bash
# Human-readable pass/warn/fail output with concrete fix steps
botbadge doctor

# Machine-readable JSON output for scripts or CI checks
botbadge doctor --json
```

---

## Trust Badge (`botbadge badge`)

Generate a ready-to-paste Shields.io README badge linking to [project-driver.com/botbadge](https://project-driver.com/botbadge/) to show that your repository enforces verified AI provenance:

```bash
# Default Markdown badge (Verified AI Provenance | BotBadge)
botbadge badge

# Role-specific badge with custom style and output format
botbadge badge software-engineer --style for-the-badge --format md
botbadge badge code-reviewer --style flat --format html
botbadge badge release-engineer --style for-the-badge --format html
```

Options:
- `[role]`: optional (`software-engineer`, `code-reviewer`, or `release-engineer`)
- `--style`: `flat` (default) or `for-the-badge`
- `--format`: `md` (default) or `html`

---

## Quickstart: Companion GitHub App (`@botbadge/app`)

`@botbadge/app` is a stateless, zero-dependency Cloudflare Worker that posts **`BotBadge Provenance`** Check Runs on pull requests, enforces separation of duties, flags protected paths, and applies optional informational labels (`by: botbadge`, `by: <role>`, `engine: <engine>`, `model: <model>`, `from: <requester>`). It **never** requests `contents: write` and **never** stores bot keys or source code.

### 1. Deploy to Cloudflare Workers (Free Tier)

```bash
# Convert GitHub's PKCS#1 private key to PKCS#8 for Web Crypto
openssl pkcs8 -topk8 -inform PEM -outform PEM -nocrypt \
  -in botbadge.private-key.pem \
  -out botbadge.pkcs8.pem

# Configure Worker secrets and deploy
cd packages/app
wrangler secret put GITHUB_APP_ID
wrangler secret put GITHUB_PRIVATE_KEY_PEM < botbadge.pkcs8.pem
wrangler secret put GITHUB_WEBHOOK_SECRET
wrangler deploy
```

See [`packages/app/README.md`](./packages/app/README.md) for minimal app permissions, webhook endpoints (`/`, `/health`, `/manifest`, `/webhook/github`), and Marketplace setup details.

### 2. Optional `.github/botbadge.yml` Policy

Drop `.github/botbadge.yml` in any repository to customize PR governance (all fields are optional):

```yaml
# Require at least one human approval on AI agent pull requests (default: false)
require_human_approval: true

# Require Engine, Requested-by, and Requester-kind trailers on AI agent PRs (default: false)
require_provenance: true

# Fail if PR author/role matches an approving reviewer or Reviewed-by trailer (default: true)
require_separation_of_duties: true

# Agent edits matching these globs require a human approval (default: [])
protected_paths:
  - .github/**
  - migrations/**
  - src/auth*.ts

# Optional diff size guardrails for agent PRs
max_files: 25
max_lines: 1000

# Automatically add by:/engine:/model:/from: labels on agent PRs (default: true)
auto_labels: true

# Include BotBadge attribution footer in Check Run summaries (default: true)
footer: true
```

---

## Security Architecture

- **Zero hosted private keys:** Local role GitHub App PEMs stay encrypted with AES-256-GCM in `~/.botbadge/agents.json` (`0600`), protected by macOS Keychain, Windows DPAPI, or Linux `secret-tool` (with a `0600` key-file fallback when no OS keychain is available).
- **Fail-closed execution:** `botbadge run` strips inherited `GH_TOKEN`, `GITHUB_TOKEN`, enterprise tokens, `SSH_AUTH_SOCK`, `GIT_CONFIG*`, `GIT_SSH*`, and `GIT_DIR` overrides, blocks repos with `http.<url>.extraHeader` or embedded remote URL credentials, and refuses to spawn the child process if token minting fails.
- **No PEM exposure:** No CLI command, store response, log entry, or `doctor` check ever prints or returns a private key.

---

## Contributing & License

Contributions are welcome. Read [CONTRIBUTING.md](./CONTRIBUTING.md) before opening a pull request.

BotBadge is open source under the [MIT License](./LICENSE).
Copyright 2026 [Project Driver LLC](https://project-driver.com/).
