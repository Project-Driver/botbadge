// Produces the words in the pictures by running BotBadge itself: the check's report from @botbadge/app and a
// terminal session from the built CLI. GitHub is the only stand-in (fake-github.mjs). Run `pnpm build` first.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '../..');

/** The three reports: what formatCheckRunOutput returns for three pull requests. */
export async function reports() {
  const app = await import(path.join(root, 'packages/app/dist/index.js'));
  const bot = 'acme-software-engineer[bot]';
  const message = ['Bot-Role: software-engineer', 'Engine: Codex', 'Model: gpt-5', 'Requested-by: alex', 'Requester-kind: human', 'Task: #142'].join('\n');
  const policy = app.parsePolicyYaml('require_provenance: true\nprotected_paths:\n  - billing/**\n');
  const report = (authorLogin, files, reviews = []) => {
    const provenance = app.extractProvenance({
      authorLogin,
      commits: [{ message: `Change\n\n${message}`, authorLogin: bot, authorType: 'Bot' }],
      reviews,
    });
    const result = app.evaluatePolicy({ policy, provenance, files });
    return { ...app.formatCheckRunOutput(result, policy), passed: result.passed };
  };
  return {
    pass: report(bot, [{ filename: 'src/limits.ts', additions: 41, deletions: 3 }, { filename: 'test/limits.test.ts', additions: 10, deletions: 0 }]),
    protected: report(bot, [{ filename: 'billing/charge.ts', additions: 12, deletions: 4 }]),
    'self-approval': report('alex', [{ filename: 'src/limits.ts', additions: 20, deletions: 4 }], [{ userLogin: bot, userType: 'Bot', state: 'APPROVED' }]),
  };
}

/** A real CLI session: commit as the bot, read the commit, pause the bot, try again. */
export function session() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'botbadge-pictures-'));
  const repo = path.join(dir, 'web');
  const bin = path.join(dir, 'bin');
  mkdirSync(repo);
  mkdirSync(bin);
  const script = (name, body) => { writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(path.join(bin, name), 0o755); };
  const cli = path.join(root, 'packages/cli/dist/index.js');
  script('botbadge', `exec "${process.execPath}" --import "${path.join(here, 'fake-github.mjs')}" "${cli}" "$@"`);
  // Stand-ins for the desktop: a keychain kept in this folder, and a browser that presses Create on GitHub.
  script('secret-tool', `if [ "$1" = store ]; then cat > "${dir}/key"; else cat "${dir}/key" 2>/dev/null; fi`);
  const browser = `"${process.execPath}" -e '
    const u = new URL(process.argv[1]);
    fetch(u).then((r) => r.text()).then((html) => {
      const slug = /&quot;name&quot;:&quot;([^&]+)&quot;/.exec(html)[1].toLowerCase().replace(/ /g, "-");
      return fetch(u.origin + "/callback?code=" + slug + "&state=" + u.searchParams.get("token"));
    });' "$1"`;
  script('wslview', browser);
  script('xdg-open', browser);
  const env = {
    PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: dir, BOTBADGE_HOME: path.join(dir, 'store'), TZ: 'UTC', LANG: 'C.UTF-8',
    GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_DATE: '2026-12-30T15:04:00Z', GIT_COMMITTER_DATE: '2026-12-30T15:04:00Z',
  };
  // Commits record the computer's own name, so this runs where the name really is "laptop" (needs Linux).
  const sh = (command) => {
    const r = spawnSync('unshare', ['--user', '--map-root-user', '--uts', 'sh', '-c', 'hostname laptop && eval "$1" 2>&1', 'sh', command], { cwd: repo, env, encoding: 'utf8' });
    if (r.error) throw r.error;
    return r.stdout.trimEnd();
  };
  try {
    sh('git init -q -b main && git remote add origin https://github.com/acme/web.git && echo "export const perMinute = 60;" > limits.js && git add .');
    const setup = sh('botbadge setup --product Acme --org acme');
    const steps = [
      'botbadge run software-engineer --engine Codex --requested-by alex -- git commit -qm "Add limits"',
      'git log -1',
      'botbadge pause software-engineer',
      'botbadge run software-engineer -- git push',
    ].map((command) => ({ command, output: sh(command) }));
    const text = JSON.stringify(steps);
    if (!text.includes('Ran-on: laptop') || !text.includes('is paused')) throw new Error(`Unexpected session: ${text}`);
    if (text.includes(os.hostname()) || text.includes(os.userInfo().username)) throw new Error('The session names this computer or its user');
    return { setup, steps };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(JSON.stringify({ reports: await reports(), session: session() }, null, 1));
