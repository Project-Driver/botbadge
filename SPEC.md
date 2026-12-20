# Botplate v1 spec

Private trial (Omar okayed Dec 20 2026: "Build it, try it on Relay"). Nothing public: no npm publish, no public repo,
no Marketplace listing, no GitHub App created by code here (Omar clicks Create himself later). No git remote yet.

## What it is
Give each AI agent (Codex, Claude, ...) on each machine its own GitHub App identity, so commits, pushes and PRs show
which bot did them, and an agent can never fall back to the human's GitHub credentials.

## Bot names: plainspoken (Omar, Dec 20 2026, must-have)
"Name the bots something that is a plainspoken description of a bot so we know what is what when we're
troubleshooting later."
- Default app name: `<owner>-<agent>-<machine>-bot`, e.g. `pd-codex-mammoth-bot`. Every name says whose it is, which
  agent, which machine, and that it is a bot. No cute or brand names.
- Lowercase, `a-z0-9-` only; normalize input (spaces/underscores -> `-`, collapse repeats, trim `-`).
- GitHub App names are limited to 34 characters. If the default is longer, refuse with a clear message that shows
  the would-be name and asks for a shorter `--machine` or an explicit `--name`. Never silently truncate.
- `--name` overrides, but must still end in `-bot` (refuse otherwise, with the reason).
- Commit identity shown in git: `<slug>[bot]`, so `git log` reads e.g. `pd-codex-mammoth-bot[bot]`.
- `botplate list` and `botplate doctor` print the full name next to agent, machine, app id and installs.

## Layout
Monorepo, pnpm workspaces. Node 20+, TypeScript, near-zero runtime deps (Node built-ins only at runtime; dev deps
such as typescript and a test runner are fine), MIT.
- `packages/cli`: the `botplate` bin (Codex builds this, with tests).
- `packages/onboard`: manifest flow (Claude builds later; empty stub now).
- `packages/app`: Cloudflare Worker PR checks (Claude builds later; empty stub now).
- `action/`, `docs/`: empty for now.

## Commands
- `botplate new <agent> [--machine M] [--org ORG] [--name NAME]`: calls packages/onboard through an interface the
  CLI defines and stubs: `runManifestFlow({owner, org, name}) -> {appId, slug, pem, clientId}`. Default name as
  above (owner = org if given, else the configured owner; machine defaults to the short hostname). Stores the
  result in the signer.
- `botplate run <agent> [--repo owner/name] -- <cmd...>`: resolve the repo from the git remote if not given; ask the
  signer for an installation token restricted to that repo id (`repository_ids`) and minimum permissions; spawn cmd
  with:
  - `GH_TOKEN` and `GITHUB_TOKEN` = the bot token
  - `GIT_CONFIG_GLOBAL` = a temp config with `user.name <slug>[bot]`, `user.email
    <botUserId>+<slug>[bot]@users.noreply.github.com` (bot USER id from `GET /users/<slug>[bot]`, NOT the app id),
    `credential.helper` reset (empty entry) then only `botplate credential`, and ssh remotes rewritten to https via
    `url.https://github.com/.insteadOf` for `git@github.com:` and `ssh://git@github.com/`
  - `GIT_CONFIG_NOSYSTEM=1`; `SSH_AUTH_SOCK` unset; `GIT_SSH_COMMAND=false`; `GH_CONFIG_DIR` = an empty temp dir
  - any inherited `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GITHUB_ENTERPRISE_TOKEN` from the human are
    removed before the bot's are set
  - token refresh at 50 minutes (the credential helper always asks the signer, so long runs keep working)
  - temp dirs cleaned up on exit; child exit code passed through
  FAIL CLOSED: if a bot token can't be minted, exit non-zero with a clear message; never fall back to the human's gh,
  ssh, helpers or env tokens.
- `botplate credential [get|store|erase]`: git credential helper. `get` answers only for host `github.com` over https
  (username `x-access-token`, password = current bot token); any other host or protocol gets nothing and a non-zero
  exit. `store`/`erase` are no-ops.
- `botplate doctor`: lists agents/apps/installs, mints a test token, proves fail-closed (runs `git ls-remote` style
  checks with the bot env and confirms no human credential is reachable), prints PASS/FAIL lines.
- `botplate list` and `botplate remove <agent>`.

## Signer (core design)
- A separate per-user process, `botplate signer`, started on demand by the CLI if not running.
- Listens on a unix socket (Linux/macOS, mode 0600 in a 0700 dir under `$XDG_RUNTIME_DIR` or `~/.botplate/run`) or a
  Windows named pipe (`\\.\pipe\botplate-<user>`) restricted to the current user.
- Holds PEMs encrypted at rest (AES-256-GCM) with a key from the OS keychain: macOS Keychain (`security`), Windows
  DPAPI (PowerShell `ProtectedData`), Linux libsecret (`secret-tool`); fallback a 0600 key file with a printed warning.
  Keychain access goes through one small interface so tests can mock it.
- Agents only ever get installation tokens, never the PEM. No request type returns the PEM or the key.
- Mints the app JWT itself (RS256 via node:crypto, `iat` = now-60s, `exp` = now+9 min, `iss` = app id) and calls
  `POST /app/installations/{id}/access_tokens` with `repository_ids` + `permissions`. Finds the installation id for a
  repo with `GET /repos/{owner}/{repo}/installation`. Caches tokens until 10 minutes before expiry.
- Simple JSON-lines protocol over the socket/pipe.

## Tests (mocked GitHub API; no real apps exist yet)
- Fail-closed: no fallback to human creds (human GH_TOKEN/ssh agent/gh config present, signer down or mint fails ->
  non-zero, child never spawned).
- Token scoped to one repo (`repository_ids` has exactly that id; minimal permissions sent).
- Refresh at 50 minutes (fake clock).
- Credential helper host check (github.com yes; gist.github.com, evil.com, http:// no).
- Signer never returns the PEM (every request type checked; PEM string never in any response or log).
- Socket permissions (0600 socket, 0700 dir); Windows pipe name and paths.
- Windows + Linux path handling.
- Bot naming: default `pd-codex-mammoth-bot`, normalization, 34-char refusal, `--name` must end in `-bot`, git
  identity `<slug>[bot]` and noreply email from the bot user id (not app id).
