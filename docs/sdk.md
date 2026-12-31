# BotBadge reference

Everything the BotBadge packages and the `botbadge` command can do. New here? Start with the [quickstart](../README.md#quickstart).

- [Which package do I need?](#which-package-do-i-need)
- [Install](#install)
- [`@botbadge/cli`](#botbadgecli): run agents as bots
- [`@botbadge/onboard`](#botbadgeonboard): create GitHub Apps from your own tool
- [`@botbadge/app`](#botbadgeapp): check pull requests
- [Command reference](#command-reference)
- [Role permissions](#role-permissions)

## Which package do I need?

| Package | What it is for | Who needs it |
| --- | --- | --- |
| `@botbadge/cli` | The `botbadge` command, and the same functions as a library. Keeps each bot's key, gets one-hour tokens for one repository, stamps commits and keeps a local log. | Everyone who runs coding agents. **Most people need only this.** |
| `@botbadge/onboard` | Creates a GitHub App through GitHub's own "Create GitHub App" page and hands the key to your code. `botbadge setup` uses it. | People building their own developer tool. |
| `@botbadge/app` | A Cloudflare Worker that posts one check on each pull request and applies the rules in `.github/botbadge.yml`. Its rule engine also works on its own. | Teams that want pull requests checked. Optional. |

All three are ES modules for Node.js 20 or newer. None has a third-party runtime dependency.

## Install

The packages are not on npm yet, so install them from this repository. You need Git, Node.js 20 or newer, and pnpm (`npm install -g pnpm@10`).

```sh
git clone https://github.com/Project-Driver/botbadge.git
cd botbadge
pnpm install --frozen-lockfile
pnpm build
```

For the `botbadge` command, run this in the same folder:

```sh
npm install -g ./packages/cli
```

To use a package as a library, run this in your own project, with the path to your clone:

```sh
npm install ../botbadge/packages/cli        # or packages/onboard, or packages/app
```

npm links to the clone instead of copying it, so keep the folder. To update, run `git pull`, `pnpm install --frozen-lockfile` and `pnpm build` there.

## `@botbadge/cli`

Run a command as a bot, then check the commit it made. Set the bot up first with `botbadge setup`, and run this from a clone of the repository the bot works on.

```js
// run-as-bot.mjs
import { localStore, runBot, verifyCommit } from '@botbadge/cli';

const exitCode = await runBot(
  'software-engineer',                       // role
  'acme/web',                                // the one repository its token can reach
  ['git', 'commit', '-m', 'Add rate limit'], // command and arguments
  localStore,                                // the bots saved on this computer
  undefined,                                 // how to start the command (default: spawn)
  process.cwd(),                             // folder to run in
  undefined,                                 // log file (default: ~/.botbadge/log.jsonl)
  { engine: 'Codex', requestedBy: 'alex', requesterKind: 'human', requireProvenance: true },
);

const report = verifyCommit('HEAD', process.cwd(), true);
console.log(exitCode, report.ok, report.author, report.issues);
```

After Git's own output, it prints:

```text
0 true acme-software-engineer[bot] []
```

- `runBot` resolves to the command's exit code. It throws, and starts nothing, if the bot is paused, a token cannot be had, or the repository's Git settings contain a login. It never uses your own login instead.
- `verifyCommit` returns an object. Read `report.ok`; the object itself is always truthy. It reads local Git data only and does not ask GitHub who the author is.

Also exported: `formatTrailers`, `readLog`, `summarizeAudit`, `resolveRepo`, `generateBadge`, `runDoctor`, `formatDoctorReport`, `fetchReport`, `formatCards`, `ROLES`, `role`, `appName`, `normalize` and `main`.

## `@botbadge/onboard`

Create a GitHub App from your own tool. This opens a browser, waits up to five minutes for you to press **Create GitHub App**, and returns the new app.

```js
// create-app.mjs
import { runManifestFlow } from '@botbadge/onboard';

const app = await runManifestFlow({
  owner: 'acme',
  org: 'acme', // leave this out for a personal account
  name: 'Acme Software Engineer',
  description: 'Writes code and opens pull requests',
  permissions: { contents: 'write', pull_requests: 'write' },
});

console.log(app.appId, app.slug, app.clientId);
// app.pem is the private key. Store it somewhere safe and never print it.
```

- `owner`, `name` and at least one permission are required.
- The local page listens on `127.0.0.1` only, on a random port, and refuses a reply without the right one-time state.
- An optional second argument takes `timeoutMs`, `openUrl`, `log`, `fetchImpl`, `githubWebBase` and `githubApiBase`.
- The app still has to be installed on a repository. The page shown at the end links to that step.

Also exported: `buildManifest`, `manifestActionUrl` and `openBrowser`.

## `@botbadge/app`

### Check a change with your own code

The rule engine needs no server, no network and no GitHub App. Each function takes one object.

```js
// check.mjs
import { evaluatePolicy, extractProvenance, formatCheckRunOutput, parsePolicyYaml } from '@botbadge/app';

const policy = parsePolicyYaml(`
require_provenance: true
protected_paths:
  - billing/**
`);

const provenance = extractProvenance({
  authorLogin: 'acme-software-engineer[bot]',
  authorType: 'Bot',
  commits: [{ message: 'Fix total\n\nBot-Role: software-engineer\nEngine: Codex\nRequested-by: alex\nRequester-kind: human' }],
  reviews: [],
});

const result = evaluatePolicy({
  policy,
  provenance,
  files: [{ filename: 'billing/charge.ts', additions: 12, deletions: 4 }],
});

console.log(result.passed, result.violations);
console.log(formatCheckRunOutput(result, policy).title);
```

```text
false [
  'A bot changed protected files, and a person has to approve that: `billing/charge.ts`'
]
1 thing needs attention
```

### Run the pull request check

The package is also a complete Cloudflare Worker. To add it to a Worker of your own:

```js
// worker.mjs
import { handleRequest } from '@botbadge/app';

export default {
  fetch: (request, env) => handleRequest(request, env),
};
```

It needs `GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY_PEM` and `GITHUB_WEBHOOK_SECRET`. [Self-hosting](../packages/app/README.md#self-hosting-on-cloudflare-workers-free-tier) has the full steps, the app's permissions and its addresses.

### Rules: `.github/botbadge.yml`

Every rule is optional. The check reads them from the branch being merged into, so a bot cannot loosen them in the same change.

| Rule | Default | What it does |
| --- | --- | --- |
| `require_human_approval` | `false` | A person must approve every bot change |
| `require_provenance` | `false` | Commits must have `Engine`, `Requested-by` and `Requester-kind` |
| `require_separation_of_duties` | `true` | A bot cannot approve its own work, or work done under its own role |
| `protected_paths` | none | A person must approve bot changes to these files (`*`, `**` and `?` work) |
| `max_files` | no limit | Most files in a bot change |
| `max_lines` | no limit | Most added and removed lines in a bot change |
| `auto_labels` | `true` | Adds `by:`, `engine:`, `model:` and `from:` labels |
| `footer` | `true` | Adds a line about BotBadge under the report |

```yaml
require_human_approval: true
require_provenance: true
protected_paths:
  - .github/**
  - migrations/**
max_files: 25
max_lines: 1000
```

An unknown rule or a line it cannot read stops bot changes until the file is fixed. The check only blocks a merge if you make `BotBadge Provenance` a required check in your branch rules.

## Command reference

| Command | What it does | Options |
| --- | --- | --- |
| `botbadge setup` | Creates a GitHub App for each role. Opens GitHub once per role; you press Create, then Install. Safe to run again: it makes only the missing ones. | `--product`, `--org`, `--roles r1,r2`, `--name`, `--machine` |
| `botbadge import <role>` | Saves a GitHub App you already have, after checking its name and permissions with GitHub. | `--app-id` and `--key` (both required), `--machine`, `--delete-key` |
| `botbadge run <role> -- <command>` | Runs any command as that bot, with a token for one repository. Exits with the command's own exit code. | `--repo owner/name` (default: `origin`), `--require-provenance`, [who-ran-it options](#who-ran-it-options) |
| `botbadge trailers <role>` | Prints the who-ran-it lines, for a pull request description. | `--machine`, `--require-provenance`, [who-ran-it options](#who-ran-it-options) |
| `botbadge verify [commit]` | Checks a commit (default `HEAD`) for self-review. Prints JSON. Exits 1 if there is a problem. | `--strict` also requires `Bot-Role`, `Ran-on`, `Engine`, `Requested-by` and `Requester-kind` |
| `botbadge audit` | Counts runs in the local log by role, engine, model, requester kind and tier. Prints JSON. | `--last N` |
| `botbadge log` | Lists recent runs, including refused ones. | `--role`, `--last N` (default 20) |
| `botbadge report` | Counts each bot's pull requests on GitHub: opened, merged, closed, reverted. Needs `GH_TOKEN` or `GITHUB_TOKEN`. | `--repo owner/name` (default: `origin`), `--days N` (default 30) |
| `botbadge pause <role\|all>` | Stops new tokens at once. A token already given out lasts up to an hour; the command prints how to stop that too. | |
| `botbadge unpause <role\|all>` | Lets the bot work again. | |
| `botbadge list` | Shows each saved bot, its access and where it is installed. Asks GitHub. | |
| `botbadge remove <role>` | Forgets the bot on this computer. The GitHub App stays until you delete it on GitHub. | |
| `botbadge doctor` | Checks Node.js, Git, folder permissions, key storage and saved bots. Exits 1 on a failure. | `--json` |
| `botbadge badge [role]` | Prints a badge for your own README. | `--style flat\|for-the-badge`, `--format md\|html` |
| `botbadge --help` | Lists every command. | |

### Personal account or organization

`--org` creates the bots under a GitHub organization. For a personal account, leave it out and name the account like this:

```sh
BOTBADGE_OWNER=your-username botbadge setup --product your-product
```

Change `your-username` to your GitHub username, and `your-product` to the name your bots will carry: up to 16 letters, numbers and spaces, no hyphens, in quotes if it has a space (`"Acme Shop"`).

You can also save both answers in `~/.botbadge/config.json`: `{ "owner": "your-username", "product": "your-product" }`.

### Who-ran-it options

`run` stamps these on every commit, even with `git commit --no-verify`. `Bot-Role`, `Ran-on` (this computer's name) and `Engine` are always added; the rest appear when given.

| Option | Commit line | Environment variable |
| --- | --- | --- |
| `--engine` | `Engine` | `BOTBADGE_ENGINE` |
| `--model` | `Model` | `BOTBADGE_MODEL` |
| `--agent` | `Agent` | `BOTBADGE_AGENT_NAME` |
| `--lane` | `Lane` | `BOTBADGE_LANE` |
| `--requested-by` | `Requested-by` | `BOTBADGE_REQUESTED_BY` |
| `--requester-kind human\|team\|system\|agent` | `Requester-kind` | `BOTBADGE_REQUESTER_KIND` |
| `--task` | `Task` | `BOTBADGE_TASK` |
| `--tier local\|free\|sub\|paid` | `Tier` | `BOTBADGE_TIER` |
| `--reviewed-by` | `Reviewed-by` | `BOTBADGE_REVIEWED_BY` |
| `--review-verdict approved\|changes-requested\|commented` | `Review-verdict` | `BOTBADGE_REVIEW_VERDICT` |

`--require-provenance` refuses to run unless `--requested-by` and `--requester-kind` are given.

### Bring a bot you already have

On a second computer, or for an app made by hand, use its App ID and the `.pem` key from GitHub:

```sh
botbadge import code-reviewer --app-id 123456 --key ./acme-code-reviewer.private-key.pem --delete-key
```

The app must have the role's permissions, and may not have write access to workflows or administration. `--delete-key` deletes the `.pem` file once the bot is saved; without it, delete the file yourself.

### Where things are kept

Everything is in `~/.botbadge` (or `BOTBADGE_HOME`), readable only by you: the bots, with keys encrypted (AES-256-GCM), and `log.jsonl`. The encryption key is kept by macOS Keychain, Windows DPAPI or Linux `secret-tool`. Without one of those, BotBadge uses a key file only you can read, and says so.

## Role permissions

Fixed in code, so a command cannot ask for more. GitHub adds read access to basic repository details for every app.

| Role | Name on GitHub | Permissions | In practice |
| --- | --- | --- | --- |
| `software-engineer` | `<Product> Software Engineer` | `contents: write`, `pull_requests: write` | Pushes branches and opens pull requests |
| `code-reviewer` | `<Product> Code Reviewer` | `contents: read`, `pull_requests: write` | Reviews and comments. Cannot push. |
| `release-engineer` | `<Product> Release Engineer` | `contents: write`, `pull_requests: write`, `checks: read`, `statuses: read` | Merges once checks pass |

On GitHub, `contents: write` is enough to push to or merge into any branch your rules leave open. Protect `main` with a branch rule to decide who may merge and whether a person must approve.
