# GitHub Marketplace listing

Copy each part into the listing form. The app owner creates the app, accepts the agreement and submits; nothing here does. Rules: [requirements](https://docs.github.com/en/apps/github-marketplace/creating-apps-for-github-marketplace/requirements-for-listing-an-app) and [writing the description](https://docs.github.com/en/apps/github-marketplace/listing-an-app-on-github-marketplace/writing-a-listing-description-for-your-app).

| Field | Text |
| --- | --- |
| Name | BotBadge |
| Very short description | See which bot made each pull request, and hold it to your rules. |
| Category | Code review |
| Plan | Free, one plan, any account |
| Homepage | https://project-driver.com/botbadge/ |
| Documentation | https://project-driver.com/botbadge/ |
| Privacy policy | <app address>/privacy (served by the app) |
| Support | <app address>/support (served by the app) |
| Logo | `docs/listing/logo-400.png` (transparent), on background `#071326` |
| Feature card | `docs/listing/feature-card-965x482.png`, white text. The left side is kept clear for it |

## Introductory description

AI coding tools open pull requests that look like yours. BotBadge adds one check to each pull request that shows which bot made it, who asked for it, and whether it kept to the rules you set.

## Detailed description

**What you get on each pull request**

- One check that says whether a bot made the change, and which one
- A clear stop when a bot changes files you protect, until a person approves
- A stop when a bot approves commits it wrote
- Limits on how large a bot's change may be
- Labels for the bot, the tool and who asked, if you want them

**You set the rules in one file.** Put `.github/botbadge.yml` in your repository. BotBadge reads it from the branch being merged into, so a bot cannot loosen the rules in the same change.

**It says what it knows and what it was told.** Who opened and approved a pull request comes from GitHub. The tool and model come from the commits, and the report marks them that way.

**It cannot change your code.** BotBadge can read pull requests and write checks and labels. It cannot push or merge, and it keeps no data.

Free and open source, under the Apache 2.0 license. The BotBadge name and logo are [trademarks](https://github.com/Project-Driver/botbadge/blob/main/TRADEMARKS.md) of Project Driver LLC.

## Permissions

| Permission | Why |
| --- | --- |
| Metadata, read | GitHub requires it |
| Contents, read | To read `.github/botbadge.yml`, and nothing else |
| Pull requests, read | Who opened it, the commits, reviews and changed file names |
| Checks, write | To post the check |
| Issues, write | To add the labels. GitHub treats pull request labels as issue labels |

## What is left before submitting

1. Make the app in GitHub from the manifest and install it on one test repository.
2. Put the app's three secrets on its Cloudflare Worker and deploy it, and set the Marketplace listing's own webhook URL and secret to match `/webhook/github` and `GITHUB_WEBHOOK_SECRET`.
3. Open real pull requests on the test repository: one that passes, one stopped by a protected file, one a bot approves itself.
4. Take the five screenshots and record the video there, on GitHub's own pages.
5. Accept the Marketplace Developer Agreement and submit.
