# @botbadge/cli

Give every AI coding agent its own least-privilege GitHub App identity. Free and Apache 2.0 licensed, by [Project Driver](https://project-driver.com/botbadge/).

```sh
npm install -g @botbadge/cli      # or: npx @botbadge/cli <command>

botbadge setup --product your-product --org your-organization   # click Create + Install once per role
botbadge run software-engineer --engine Codex --requested-by alex -- git push -u origin my-branch
botbadge pause software-engineer                  # stop that bot getting new tokens
```

Change `your-product` to the name your bots will carry (up to 16 letters, numbers and spaces, no hyphens, in quotes if it has a space: `"Acme Shop"`), and `your-organization` to your organization's name as it appears in its GitHub address, after `github.com/`.

- Three roles with fixed permissions: `software-engineer`, `code-reviewer` (cannot push), `release-engineer`.
- One-hour tokens limited to one repository. Keys stay in your computer's own vault (macOS Keychain, Windows DPAPI, Linux libsecret).
- Every commit is stamped with who ran it (`Bot-Role`, `Ran-on`, `Engine`, `Model`, `Requested-by` and more), and every run is logged locally.
- Fails closed: if a bot token can't be minted, it never falls back to your personal login.

Run `botbadge --help` for every command. Node 20 or newer, no runtime dependencies besides `@botbadge/onboard`.

## As a library

```ts
import { runBot, verifyCommit, localStore } from '@botbadge/cli';

await runBot('software-engineer', 'acme/web', ['codex', 'exec', 'Fix bug'], localStore,
  undefined, process.cwd(), undefined, { engine: 'Codex', requestedBy: 'alex', requesterKind: 'human' });
const result = verifyCommit('HEAD', '.', true);
```

Questions: operations@project-driver.com · Source: https://github.com/Project-Driver/botbadge

## License

[Apache License 2.0](LICENSE). The license covers the code, not the BotBadge name or logo: see [Trademarks](https://github.com/Project-Driver/botbadge/blob/main/TRADEMARKS.md).
