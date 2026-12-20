# BotBadge v1 spec

Private trial (Omar okayed Dec 20 2026: "Build it, try it on Relay"). Nothing public: no npm publish, no public repo,
no Marketplace listing, no GitHub App created by code here (Omar clicks Create himself later). No git remote yet.

## What it is
Give each job in an AI engineering setup (writing code, reviewing, releasing) its own GitHub App identity, so
commits, pushes and PRs show which job did them, each job has only the access it needs, and an agent can never fall
back to the human's GitHub credentials. BotBadge does not route work; the caller's dispatcher decides who does what.

## Bot names (Omar, Dec 20 2026, must-haves)
"Name the bots something that is a plainspoken description of a bot so we know what is what when we're
troubleshooting later." / "wouldnt this be focused on what each one does?" / "i dont think it needs to say pd or bot
in the name ... dont names start with a capital letter?" / "make the description names more professional ... We are
an engineering firm."
- One bot per job (role), named by engineering role: display name `<Product> <Role title>`.
  - `software-engineer` -> "Relay Software Engineer": writes code, pushes branches, opens PRs.
    Access: contents write, pull_requests write.
  - `code-reviewer` -> "Relay Code Reviewer": reviews PRs and comments; cannot push.
    Access: contents read, pull_requests write.
  - `release-engineer` -> "Relay Release Engineer": merges PRs after checks pass.
    Access: contents write, pull_requests write, checks read, statuses read.
  All three names were checked free on GitHub (no user, org or app) on Dec 20 2026.
- Capitalized like a real name, letters/digits/single spaces. No owner prefix, never the word "bot" (GitHub adds
  `[bot]` and a bot label itself). Max 34 characters (GitHub limit): refuse with the reason, never truncate.
- `--name "Display Name"` overrides and is checked by the same rules. The slug GitHub derives is lowercase with
  hyphens (`relay-software-engineer`); git shows `relay-software-engineer[bot]`.
- Role access is fixed in code and sent by the signer; callers cannot ask for more. The manifest flow creates each
  app asking for exactly its role's access.
- Which engine and machine did the work is not in the name (it changes); planned: a commit trailer line.
- `botbadge list` and `botbadge doctor` print the name next to role, machine, app id, access and installs.

## Free for everyone (Omar, Dec 20 2026, must-have)
"i want this to be usable by everyone...so i dont want it to be where they can only do it with github actions becasue
that costs people money"
- The default path is local and costs $0: a free GitHub account plus the user's own computer. GitHub Apps and
  installation tokens are free; the signer runs on the user's machine; we host nothing and hold no keys.
- GitHub Actions (or any keyless mode that depends on it) is only an optional extra, never required or the default.
- GitHub only for v1 (no GitLab/Bitbucket).

## Layout
Monorepo, pnpm workspaces. Node 20+, TypeScript, near-zero runtime deps (Node built-ins only at runtime; dev deps
such as typescript and a test runner are fine), MIT.
- `packages/cli`: the `botbadge` bin (Codex builds this, with tests).
- `packages/onboard`: manifest flow (Claude builds later; empty stub now).
- `packages/app`: Cloudflare Worker PR checks (Claude builds later; empty stub now).
- `action/`, `docs/`: empty for now.

## Commands
- `botbadge new <role> [--product P] [--org ORG] [--name "Display Name"] [--machine M]`: calls packages/onboard
  through an interface the CLI defines and stubs: `runManifestFlow({owner, org, name, description, permissions}) ->
  {appId, slug, pem, clientId}`. Default name as above (product from --product, BOTBADGE_PRODUCT or config; owner =
  org if given, else the configured owner; machine, recorded for `list`, defaults to the short hostname). Stores the
  result in the signer.
- `botbadge run <role> [--repo owner/name] -- <cmd...>`: resolve the repo from the git remote if not given; ask the
  signer for an installation token restricted to that repo id (`repository_ids`) and the role's access; spawn cmd
  with:
  - `GH_TOKEN` and `GITHUB_TOKEN` = the bot token
  - `GIT_CONFIG_GLOBAL` = a temp config with `user.name <slug>[bot]`, `user.email
    <botUserId>+<slug>[bot]@users.noreply.github.com` (bot USER id from `GET /users/<slug>[bot]`, NOT the app id),
    `credential.helper` reset (empty entry) then only `botbadge credential`, and ssh remotes rewritten to https via
    `url.https://github.com/.insteadOf` for `git@github.com:` and `ssh://git@github.com/`
  - `GIT_CONFIG_NOSYSTEM=1`; `SSH_AUTH_SOCK` unset; `GIT_SSH_COMMAND=false`; `GH_CONFIG_DIR` = an empty temp dir
  - any inherited `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GITHUB_ENTERPRISE_TOKEN` from the human are
    removed before the bot's are set
  - token refresh at 50 minutes (the credential helper always asks the signer, so long runs keep working)
  - temp dirs cleaned up on exit; child exit code passed through
  FAIL CLOSED: if a bot token can't be minted, exit non-zero with a clear message; never fall back to the human's gh,
  ssh, helpers or env tokens.
- `botbadge credential [get|store|erase]`: git credential helper. `get` answers only for host `github.com` over https
  (username `x-access-token`, password = current bot token); any other host or protocol gets nothing and a non-zero
  exit. `store`/`erase` are no-ops.
- `botbadge doctor`: lists agents/apps/installs, mints a test token, proves fail-closed (runs `git ls-remote` style
  checks with the bot env and confirms no human credential is reachable), prints PASS/FAIL lines.
- `botbadge list` and `botbadge remove <agent>`.

## Signer (core design)
- A separate per-user process, `botbadge signer`, started on demand by the CLI if not running.
- Listens on a unix socket (Linux/macOS, mode 0600 in a 0700 dir under `$XDG_RUNTIME_DIR` or `~/.botbadge/run`) or a
  Windows named pipe (`\\.\pipe\botbadge-<user>`) restricted to the current user.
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
- Bot naming: role names ("Relay Software Engineer", "Relay Code Reviewer", "Relay Release Engineer"), each word
  capitalized, never "bot", exact 34-char boundary, overrides checked as typed, the signer re-checks names and that
  the slug matches; git identity `<slug>[bot]` and noreply email from the bot user id (not app id).
- Per-role access for all three roles, in the manifest input and in the token request; the reviewer cannot push.
- Refuse to run in a repo whose own config has http.<url>.extraHeader or a remote URL with an embedded credential.

## Known limits (v1 private trial)
- Same-user signer: any process running as the same OS user can ask the signer for any role's token, and can read
  the key file/keychain entry. Real separation needs the signer under its own OS user (planned before public).
- Long runs: git refreshes through the credential helper, but GH_TOKEN/GITHUB_TOKEN in a child's environment
  expire after about an hour (a running process's environment cannot be changed).
- Engine/machine commit trailer line: planned, not built.
