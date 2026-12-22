# BotBadge v1 spec

Private trial (Omar okayed Dec 20 2026: "Build it, try it on Relay"). Nothing public: no npm publish, no public repo,
no Marketplace listing, no GitHub App created by code here (Omar clicks Create himself later). No git remote yet.

## What it is: keep it simple (Omar, Dec 20 2026)
"we should make this very simple and not overcomplicate it. I want the safe and most flexible way to do this.
Afterall, all were fucking doing is naming the bots...."

BotBadge gives each AI job (writing code, reviewing, releasing) its own named GitHub bot, so commits, pushes and PRs
show which job did them. Each bot has only the access its job needs, and an agent never falls back to the human's
GitHub login. It works with any agent (Codex, Claude, a script), on any computer, on any repo. It does not route work;
the caller's dispatcher decides who does what.

The product is two commands:
1. `botbadge setup`: creates the bots on GitHub (click Create, click Install) and saves each key in the computer's
   secure storage.
2. `botbadge run <role> -- <command>`: runs any command as that bot.
Plus `botbadge list` and `botbadge remove <role>`. (`botbadge credential` is internal: git calls it.)

Small free extras (Omar okayed Dec 20 2026):
- Who-ran-it & provenance block: every bot commit gets `Bot-Role: <role>`, `Ran-on: <machine>`, and
  `Engine: <AI tool>` (plus optional `Model`, `Agent`, `Lane`, `Requested-by`, `Requester-kind`
  [`human|team|system|agent`], `Task`, `Tier` [`local|free|sub|paid`], `Reviewed-by`, and `Review-verdict`
  [`approved|changes-requested|commented`] trailers when supplied via flags or `BOTBADGE_*` env vars),
  added by a `prepare-commit-msg` hook (runs even with `--no-verify`). BotBadge's hooks first run the repo's
  own hooks, so those keep working. `--require-provenance` fails closed when `--requested-by` or
  `--requester-kind` is missing. `botbadge trailers <role> ...` prints the same trailer block for pull
  request bodies, `botbadge verify [rev] [--strict]` enforces separation of duties (author/role != reviewer)
  and required trailers, and `botbadge audit [--last N]` summarizes local `log.jsonl` activity by role,
  engine, model, requester-kind, and cost tier.
- Pause switch: `botbadge pause <role|all>` / `unpause`. A paused bot gets no new access; tokens it already has end
  within the hour; it prints how to Suspend the app on GitHub for an instant stop.
- Activity log: `botbadge log [--role R] [--last N]`. One line per run or refusal in ~/.botbadge/log.jsonl (0600),
  local only.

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
- Each word capitalized, letters/digits/single spaces. No owner prefix, never the word "bot" (GitHub adds `[bot]`
  and a bot label itself). Max 34 characters (GitHub limit): refuse with the reason, never truncate.
- `--name "Display Name"` (with one role) overrides and is checked by the same rules. The slug GitHub derives is
  lowercase with hyphens (`relay-software-engineer`); git shows `relay-software-engineer[bot]`.
- Role access is fixed in code; callers cannot ask for more. Each app is created asking for exactly its role's access.
- Which engine and machine did the work is not in the name (it changes); it goes on the who-ran-it line instead.

## Free for everyone (Omar, Dec 20 2026, must-have)
"i want this to be usable by everyone...so i dont want it to be where they can only do it with github actions becasue
that costs people money"
- The default path is local and costs $0: a free GitHub account plus the user's own computer. GitHub Apps and
  installation tokens are free; everything runs on the user's machine; we host nothing and hold no keys.
- GitHub Actions (or any keyless mode that depends on it) is only an optional extra, never required or the default.
- GitHub only for v1 (no GitLab/Bitbucket).

## Layout
Monorepo, pnpm workspaces. Node 20+, TypeScript, Node built-ins only at runtime, MIT.
- `packages/cli`: the `botbadge` command, with tests.
- `packages/onboard`: the GitHub side of `setup` (app manifest flow: Create + Install). Claude builds it next; the
  CLI already defines the interface `runManifestFlow({owner, org, name, description, permissions}) ->
  {appId, slug, pem, clientId}`.
- `docs/`. Cut for simplicity (Dec 20): the Cloudflare PR-check service, the Python library, the GitHub Action, the
  separate background key-holder program and the `doctor` command. Add back only if people ask.

## Commands
- `botbadge setup [--product P] [--org ORG] [--roles r1,r2] [--name "Display Name"] [--machine M]`: makes all three
  role bots unless `--roles` says otherwise. Checks every name before any GitHub step. Product from --product,
  BOTBADGE_PRODUCT or ~/.botbadge/config.json; owner = org if given, else the configured owner; machine (shown by
  `list`) defaults to the short hostname.
- `botbadge run <role> [--repo owner/name] -- <cmd...>`: resolve the repo from the git remote if not given; mint an
  installation token restricted to that repo id (`repository_ids`) and the role's access; run cmd with:
  - `GH_TOKEN` and `GITHUB_TOKEN` = the bot token; the human's `GH_TOKEN`, `GITHUB_TOKEN`, enterprise tokens,
    `SSH_AUTH_SOCK`, `GIT_CONFIG*`, `GIT_SSH*`, askpass and `GIT_DIR`-style repo overrides removed first
  - `GIT_CONFIG_GLOBAL` = a temp config with `user.name <slug>[bot]`, `user.email
    <botUserId>+<slug>[bot]@users.noreply.github.com` (bot USER id from `GET /users/<slug>[bot]`, not the app id),
    `credential.helper` reset then only `botbadge credential`, ssh GitHub remotes rewritten to https; the same
    settings also passed as command-scope config so repo-local helpers and identities cannot win
  - `GIT_CONFIG_NOSYSTEM=1`; `GIT_SSH_COMMAND=false`; `GH_CONFIG_DIR` = an empty temp dir
  - refuses to run if the repo's own config (local, worktree, includes) has an `http.<url>.extraHeader` or a remote
    URL / insteadOf / pushInsteadOf with an embedded credential
  - temp dirs cleaned up on exit; child exit code passed through
  FAIL CLOSED: if a bot token can't be minted, exit non-zero with a clear message; never fall back to the human's gh,
  ssh, helpers or env tokens.
- `botbadge credential [get|store|erase]` (internal): `get` answers only for `https` + host `github.com`
  (username `x-access-token`, password = a fresh bot token); anything else is refused. `store`/`erase` are no-ops.
- `botbadge list`, `botbadge remove <role>`.

## Key storage
- In-process, no background program. Each bot's GitHub App private key (PEM) is stored in ~/.botbadge/agents.json
  (0600, folder 0700), encrypted with AES-256-GCM. The encryption key lives in the OS secure storage: macOS Keychain
  (`security`), Windows DPAPI (PowerShell `ProtectedData`), Linux libsecret (`secret-tool`); fallback a 0600 key file
  with a printed warning.
- The PEM never leaves the store: no command prints or returns it. Agents only get short-lived installation tokens.
- Mints the app JWT itself (RS256, `iat` = now-60s, `exp` = now+9 min, `iss` = app id), finds the installation with
  `GET /repos/{owner}/{repo}/installation`, then `POST /app/installations/{id}/access_tokens` with `repository_ids` +
  the role's `permissions`.

## Tests (mocked GitHub API; no real apps exist yet)
- Fail-closed: store or mint failure -> non-zero, child never spawned, human creds never used.
- Token scoped to one repo; each role's exact access in both the app request and the token request.
- Token reuse until 10 minutes before expiry; refresh after (fake clock).
- Credential helper host/protocol check; real git cannot run a repo-local human helper.
- The PEM is never in any response or in the stored file; stored file is 0600.
- Naming rules (role names, capitals, no "bot", 34-char boundary, overrides as typed, store re-checks name and slug).
- `setup` makes all three bots and checks every name before any GitHub step.
- Repo-config credential refusal (extraHeader, embedded URLs, includes, pushInsteadOf, GIT_* overrides).
- Linux and Windows data folders; keychain interface and fallback key file.

## Known limits (v1 private trial)
- Same user: anything running as the same OS user can read the key from secure storage and act as any role. Real
  separation needs BotBadge's keys under their own OS user (planned before public).
- Long runs: git gets fresh tokens through the credential helper, but GH_TOKEN/GITHUB_TOKEN in a child's environment
  expire after about an hour (a running process's environment cannot be changed).
- Windows and macOS secure-storage code is written but only tested on Linux so far.
