# Contributing to BotBadge

Thank you for contributing to BotBadge. BotBadge is a local-first, zero-dependency, fail-closed toolkit for giving AI coding agents scoped GitHub App identities and verifiable provenance.

## Prerequisites

- Node.js 20 or newer
- pnpm (or `corepack pnpm`)
- Git

## Local Development

```bash
git clone https://github.com/Project-Driver/botbadge.git
cd botbadge
pnpm install --frozen-lockfile
pnpm build
pnpm test
```

All three workspace packages must build cleanly and pass 100% of tests:

- `@botbadge/onboard` (`packages/onboard`)
- `@botbadge/cli` (`packages/cli`)
- `@botbadge/app` (`packages/app`)

## Engineering Standards

1. **Zero external runtime dependencies:** All three packages use Node.js built-ins or Web Standard APIs only at runtime. Do not add runtime packages to `dependencies`.
2. **Fail closed:** Any security check, credential lookup, provenance requirement, or token minting failure must exit non-zero and never fall back to a human's personal GitHub credentials.
3. **Never expose key material:** Private keys (PEMs), encryption keys, and raw tokens must never be logged, serialized into diagnostics, or returned from store queries.
4. **Least privilege:** Role permissions are fixed in code (`packages/cli/src/naming.ts`). Do not allow callers to escalate permissions at runtime.
5. **Local and $0 by default:** Core workflows must run on a developer's machine with a free GitHub account and never require paid GitHub Actions minutes or hosted key storage.
6. **Tests for every change:** Add unit tests using Node's built-in `node:test` runner for new commands, flags, policy rules, and failure modes.

## Pull Requests

1. Fork the repository and create a focused branch for one topic.
2. Keep changes minimal, readable, and strictly typed (`strict: true` in TypeScript).
3. Run `pnpm build && pnpm test` and confirm every suite passes locally.
4. Open a pull request explaining the problem, design, and test coverage.

## Security Issues

If you discover a credential isolation bug, key leakage path, or privilege escalation issue, please avoid posting exploit details in a public issue before a fix is ready. Contact the maintainers via [project-driver.com/botbadge](https://project-driver.com/botbadge/).

## License

By contributing to BotBadge, you agree that your contributions will be licensed under the Apache License 2.0 (see [LICENSE](./LICENSE)). The license does not cover our names and logos (see [TRADEMARKS.md](./TRADEMARKS.md)).
