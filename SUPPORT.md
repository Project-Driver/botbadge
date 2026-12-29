# BotBadge support

- **Something is broken, or you have an idea:** [open an issue](https://github.com/Project-Driver/botbadge/issues). Leave out tokens and private code.
- **Anything private, or a security problem:** operations@project-driver.com. Please do not put a security problem in an issue.

## Common questions

**The check says "No bot in this pull request", but a bot made it.** The bot used a person's account and its commits do not say so. Give it its own identity with `botbadge setup`.

**I changed `.github/botbadge.yml` and nothing happened.** The rules are read from the branch you are merging into. A change to the rules counts once it is merged, so a bot cannot loosen them for itself.

**A person approved, then the bot pushed more.** The approval still counts unless you turn on GitHub's own setting, "Dismiss stale pull request approvals when new commits are pushed". We suggest you do.

**The check never appears.** GitHub may have failed to deliver the message. Push again, or close and reopen the pull request.
