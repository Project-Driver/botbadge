# `@botbadge/app`

Free, Apache 2.0 licensed **BotBadge companion GitHub App** running on Cloudflare Workers with **zero external runtime dependencies** (pure Web Crypto API + standard `fetch`).

What it does on your pull requests:
- Reads BotBadge provenance from bot authors (`*[bot]`), PR bodies, and commit trailers (`Bot-Role`, `Ran-on`, `Engine`, `Model`, `Agent`, `Lane`, `Requested-by`, `Requester-kind`, `Task`, `Tier`, `Reviewed-by`, `Review-verdict`).
- Publishes a **`BotBadge Provenance`** GitHub Check Run with a structured summary and optional `.github/botbadge.yml` policy enforcement.
- Enforces separation of duties (a bot cannot approve commits it wrote, or work done under its own role).
- Flags agent edits to protected paths (e.g. `.github/**`, `migrations/**`, `src/auth*.ts`) until a human approves.
- Optionally applies clean informational labels (`by: botbadge`, `by: <role>`, `engine: <engine>`, `model: <model>`, `from: <requester>`) without ever touching merge or hold labels.

## Minimal Permissions (Read-Only Code)

The companion app requests **only** the permissions it needs to read PR metadata and publish checks/labels. It **never** requests `contents: write`:

| Permission | Access | Why |
| --- | --- | --- |
| `metadata` | `read` | Required by GitHub for all GitHub Apps |
| `contents` | `read` | Read optional `.github/botbadge.yml` policy file |
| `pull_requests` | `read` | Read PR files, commits, and reviews |
| `checks` | `write` | Publish the `BotBadge Provenance` Check Run |
| `issues` | `write` | Apply BotBadge informational labels |

## Optional `.github/botbadge.yml`

Drop `.github/botbadge.yml` in any repository to customize policy (all fields are optional):

```yaml
# Require at least one human approval on AI agent pull requests (default: false)
require_human_approval: false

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

## Self-Hosting on Cloudflare Workers (Free Tier)

**One-click way:** bind a KV namespace as `BOTBADGE_KV`, set a `SETUP_TOKEN` secret, deploy, then open `/setup?token=<SETUP_TOKEN>`. It sends you to GitHub with the app's settings filled in; press **Create GitHub App** and the app's id, key and webhook secret are stored for you. `/setup` works once and is closed without the token. The app is private to your account unless `APP_PUBLIC="true"`.

**By hand:**

1. Create a GitHub App using the manifest served at `GET /manifest` (or configure the permissions and webhook events `pull_request` and `pull_request_review` manually).
2. (Optional; GitHub's PKCS#1 key also works as is.) Convert GitHub's downloaded PKCS#1 private key (`BEGIN RSA PRIVATE KEY`) to PKCS#8 (`BEGIN PRIVATE KEY`) for Web Crypto:

   ```bash
   openssl pkcs8 -topk8 -inform PEM -outform PEM -nocrypt \
     -in botbadge.private-key.pem \
     -out botbadge.pkcs8.pem
   ```

3. Set Cloudflare Worker secrets and deploy:

   ```bash
   cd packages/app
   wrangler secret put GITHUB_APP_ID
   wrangler secret put GITHUB_PRIVATE_KEY_PEM < botbadge.pkcs8.pem
   wrangler secret put GITHUB_WEBHOOK_SECRET
   wrangler deploy
   ```

4. Verify deployment:
   - `GET /health` returns `{"ok":true,"app":"botbadge","version":"0.2.0"}`
   - `GET /manifest` returns the GitHub App Manifest JSON
   - `POST /webhook/github` receives signed GitHub webhooks

## Endpoints

- `GET /` - Landing page (HTML for browsers, JSON for API clients) linking to [project-driver.com/botbadge](https://project-driver.com/botbadge/) and [github.com/Project-Driver/botbadge](https://github.com/Project-Driver/botbadge).
- `GET /health` - Health check returning `{ ok: true, app: "botbadge", version: "0.2.0" }`.
- `GET /manifest` - GitHub App Manifest JSON with minimal permissions.
- `POST /webhook/github` - Signed (`X-Hub-Signature-256`) webhook receiver handling `pull_request`, `pull_request_review`, `installation`, `installation_repositories`, `marketplace_purchase`, and `ping`.

## What the check can and cannot tell you

- The rules in `.github/botbadge.yml` are read from the branch the pull request will merge into, so a bot cannot loosen them in the change being checked.
- Who opened and approved the pull request comes from GitHub. The tool, model and requester come from the commits, and the report says so.
- A bot that works through a person's account and says nothing in its commits looks like that person.
- Turn on GitHub's "Dismiss stale pull request approvals when new commits are pushed", so an approval does not cover later commits.
- Make the `BotBadge Provenance` check required in your branch rules. Until then it informs and does not block.

Privacy: [PRIVACY.md](../../PRIVACY.md). Help: [SUPPORT.md](../../SUPPORT.md). Listing text: [MARKETPLACE_LISTING.md](../../MARKETPLACE_LISTING.md).

## License

[Apache License 2.0](LICENSE). The license covers the code, not the BotBadge name or logo: see [Trademarks](https://github.com/Project-Driver/botbadge/blob/main/TRADEMARKS.md).
