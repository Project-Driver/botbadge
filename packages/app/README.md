# `@botbadge/app`

Free, MIT-licensed **BotBadge GitHub Marketplace Companion App** running on Cloudflare Workers with **zero external runtime dependencies** (pure Web Crypto API + standard `fetch`).

What it does on your pull requests:
- Reads BotBadge provenance from bot authors (`*[bot]`), PR bodies, and commit trailers (`Bot-Role`, `Ran-on`, `Engine`, `Model`, `Agent`, `Lane`, `Requested-by`, `Requester-kind`, `Task`, `Tier`, `Reviewed-by`, `Review-verdict`).
- Publishes a **`BotBadge Provenance`** GitHub Check Run with a structured summary and optional `.github/botbadge.yml` policy enforcement.
- Enforces separation of duties (an AI agent or role cannot approve its own pull request).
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

1. Create a GitHub App using the manifest served at `GET /manifest` (or configure the permissions and webhook events `pull_request` and `pull_request_review` manually).
2. Convert GitHub's downloaded PKCS#1 private key (`BEGIN RSA PRIVATE KEY`) to PKCS#8 (`BEGIN PRIVATE KEY`) for Web Crypto:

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
   - `GET /health` returns `{"ok":true,"app":"botbadge","version":"0.1.0"}`
   - `GET /manifest` returns the GitHub App Manifest JSON
   - `POST /webhook/github` receives signed GitHub webhooks

## Endpoints

- `GET /` - Landing page (HTML for browsers, JSON for API clients) linking to [project-driver.com/botbadge](https://project-driver.com/botbadge/) and [github.com/Project-Driver/botbadge](https://github.com/Project-Driver/botbadge).
- `GET /health` - Health check returning `{ ok: true, app: "botbadge", version: "0.1.0" }`.
- `GET /manifest` - GitHub App Manifest JSON with minimal permissions.
- `POST /webhook/github` - Signed (`X-Hub-Signature-256`) webhook receiver handling `pull_request`, `pull_request_review`, `installation`, `installation_repositories`, `marketplace_purchase`, and `ping`.

## GitHub Marketplace Listing Checklist

- [ ] App created as **Public** under the owning GitHub organization with minimal permissions (`metadata: read`, `contents: read`, `pull_requests: read`, `checks: write`, `issues: write`).
- [ ] Webhook URL set to `https://<your-worker-domain>/webhook/github` with a strong webhook secret (`X-Hub-Signature-256` verified on every request).
- [ ] Subscribed events: `pull_request`, `pull_request_review` (plus Marketplace webhook events enabled in Marketplace listing settings).
- [ ] Free plan configured in GitHub Marketplace (`marketplace_purchase` events acknowledged cleanly with HTTP 200).
- [ ] Homepage URL, Setup URL, Support URL, and Privacy Policy URL point to `https://project-driver.com/botbadge/`.
- [ ] Logo, screenshots, and description emphasize MIT license, zero bot-key storage, and read-only repository contents.

## Privacy Policy & Zero-Key-Storage Statement

- **Zero bot-key storage:** BotBadge's companion app never receives, sees, stores, or proxies your local AI bot GitHub App private keys. All bot credentials stay exclusively in your local OS keychain via `@botbadge/cli`.
- **Stateless processing:** The Worker processes each GitHub webhook in memory (verifying HMAC signature, reading PR metadata/trailers/`.github/botbadge.yml`, posting a Check Run and optional labels) and stores **no** database records, source code, diffs, or tokens.
- **No external telemetry or third-party calls:** The Worker communicates only with `https://api.github.com` using short-lived, single-repository installation tokens.

## License

MIT
