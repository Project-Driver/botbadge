# BotBadge

[![License: Apache 2.0](https://img.shields.io/badge/License-Apache--2.0-0f766e?style=flat)](./LICENSE)
[![Node.js 20 or newer](https://img.shields.io/badge/Node.js-20%20or%20newer-0b1b33?style=flat)](https://nodejs.org/)

![BotBadge: give every AI agent its own GitHub badge. A green shield carries the badge of the Acme Software Engineer bot, with write access to contents and pull requests.](docs/images/hero.webp)

**Stop handing AI coding agents your GitHub login.** BotBadge gives each job its own GitHub bot, with only the access that job needs, its name on every commit, and an off switch. It works with Codex, Claude Code, Cursor, Aider, Copilot CLI or any script. It runs on your computer, and it is free.

[Quickstart](#quickstart) | [Command and SDK reference](docs/sdk.md) | [Pull request check](#check-pull-requests-too) | [project-driver.com/botbadge](https://project-driver.com/botbadge/)

## Quickstart

You need Git, Node.js 20 or newer, and pnpm (`npm install -g pnpm@10`). The packages are not on npm yet, so install from this repository:

```sh
git clone https://github.com/Project-Driver/botbadge.git
cd botbadge
pnpm install --frozen-lockfile
pnpm build
npm install -g ./packages/cli
botbadge doctor
```

`doctor` shows two warnings until you create your bots; that is expected. Keep the folder: the `botbadge` command runs from it.

**1. Create your bots.** GitHub opens once for each of the three roles. Press **Create GitHub App**, then **Install**, and pick the repositories that bot may use.

```sh
botbadge setup --product your-product --org your-organization
```

Change `your-product` to the name your bots will carry: up to 16 letters, numbers and spaces, no hyphens, in quotes if it has a space (`"Acme Shop"`). Change `your-organization` to your organization's name as it appears in its GitHub address, after `github.com/`.

For a personal account, use `BOTBADGE_OWNER=your-username botbadge setup --product your-product` instead, with your GitHub username and your product name.

**2. Run your agent as a bot.** Do this in a clone of a repository you installed the bot on. Everything after `--` is your own command.

```sh
cd path/to/your-repository
botbadge run software-engineer --engine Codex --requested-by alex --requester-kind human -- codex
```

**3. Stop it whenever you like.**

```sh
botbadge pause software-engineer
```

[![Terminal: a commit made with botbadge run is authored by acme-software-engineer[bot] and records the role, computer, engine and requester. After botbadge pause software-engineer, the next run is refused with "Acme Software Engineer is paused."](docs/images/terminal.png)](docs/images/terminal.png)

*Real output from the BotBadge command and Git. GitHub is simulated.*

**Next: the [command and SDK reference](docs/sdk.md)** has every command and option, role permissions, and tested examples for using the three packages in your own code.

## What it does

- **Names it.** Each job gets its own GitHub App, so commits and pull requests show `acme-software-engineer[bot]`, not you.
- **Fences it.** Each token lasts one hour and reaches one repository, with permissions fixed by role. The reviewer cannot push.
- **Tracks it.** Every commit says which role, computer and tool made it, and who asked if you say so. Every run is logged on your computer.
- **Stops it.** `botbadge pause` stops new tokens at once, without touching your own login.

If BotBadge cannot get a bot token, it stops. It never falls back to your own login.

| | BotBadge | Your own login or token | GitHub Actions `GITHUB_TOKEN` | Shared machine account |
| --- | --- | --- | --- | --- |
| Separate name for each job | Yes | No, it looks like you | One name, `github-actions[bot]` | One shared name |
| Limited to one repository | Yes, for one hour | Only with a fine-grained token | Yes, for the job | Only with a fine-grained token |
| Access set by job | Yes, fixed in code | Up to you | Set in each workflow | Shared by every job |
| Runs on your own computer | Yes | Yes | No | Yes |
| Commits say what made them | Yes | No | No | No |

## Check pull requests too

`@botbadge/app` is an optional GitHub App you host for free on Cloudflare Workers. It adds one check to each pull request: which bot made it, who asked, and whether it kept to your rules. It cannot change your code.

[![The check on a bot's pull request, titled "Made by a bot, within your rules (software-engineer)". GitHub shows it was opened by acme-software-engineer[bot], approved by nobody yet, 2 files and 54 lines. The commits say the tool was Codex, the model gpt-5, and that alex, a human, asked for task #142.](docs/listing/report-pass.png)](docs/listing/report-pass.png)

It stops a bot that changes files you protect, until a person approves:

[![The check titled "1 thing needs attention": a bot changed protected files, and a person has to approve that: billing/charge.ts.](docs/listing/report-protected.png)](docs/listing/report-protected.png)

And it stops a bot that approves its own work:

[![The check titled "1 thing needs attention": a bot approved its own work, acme-software-engineer[bot]. GitHub shows zero people approved it.](docs/listing/report-self-approval.png)](docs/listing/report-self-approval.png)

*The words are the check's own, for sample pull requests, laid out in two columns.*

[Set it up](packages/app/README.md#self-hosting-on-cloudflare-workers-free-tier) | [Write your rules](docs/sdk.md#rules-githubbotbadgeyml)

## Security

- **Keys stay with you.** Each bot's key is encrypted on your computer. The encryption key is kept by macOS Keychain, Windows DPAPI or Linux `secret-tool`, or in a file only you can read if none is available. No command prints a private key.
- **Your login stays out.** `botbadge run` removes your GitHub tokens, SSH agent and Git credential settings before it starts the command, and refuses to run if the repository's Git settings contain a login.

## Privacy, support and contributing

- [Privacy](PRIVACY.md): the command line tool sends nothing to us, and the check keeps nothing about your pull requests.
- [Support](SUPPORT.md): how to get help or report a security problem.
- [Contributing](CONTRIBUTING.md): how to build, test and send a change. To remake the pictures: `pnpm build && node tools/pictures/make.mjs`.

BotBadge is open source under the [Apache License 2.0](LICENSE). The license covers the code, not the BotBadge name or logo: see [Trademarks](TRADEMARKS.md).
Copyright 2026 [Project Driver LLC](https://project-driver.com/).
