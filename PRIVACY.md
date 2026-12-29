# BotBadge privacy

Last updated December 24, 2026

BotBadge has two parts. The command line tool runs on your computer and sends nothing to us. This page is about the **BotBadge GitHub App**.

## What the app reads

When a pull request opens or changes, or someone reviews it, GitHub sends the app a message. The app then asks GitHub for:

- who opened the pull request, its description, commits and reviews
- the names and sizes of the changed files, not what is inside them
- one file of yours, `.github/botbadge.yml`, if you have one

GitHub's "contents: read" permission is needed to read that one file. The app asks for no other file.

## What the app writes

One check on the pull request, and labels such as `by: software-engineer`. You can turn the labels off. It cannot push code, merge or change settings.

## What we keep

Nothing. The app has no database. It handles each message in memory and forgets it. If something fails, it logs a short error with no names, code or tokens. Our host, Cloudflare, may keep ordinary connection records for a short time.

GitHub tells us when an account installs or removes the app. We do not sell or share that.

## Your bots' keys

The app never sees them. They stay on your computer.

## Stopping

Uninstall the app in GitHub, under Settings, Applications. Its access ends at once. Checks and labels it already wrote stay on your pull requests.

## Questions

operations@project-driver.com, or https://project-driver.com/contact/. BotBadge is made by Project Driver LLC, Fort Lauderdale, Florida.
