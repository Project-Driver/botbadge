// Records a real BotBadge session (real CLI code, real git) with GitHub simulated, as JSON steps for the demo page.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

const home = mkdtempSync(path.join(os.tmpdir(), 'botbadge-demo-home-'));
process.env.BOTBADGE_HOME = home;
const dist = path.join(os.homedir(), 'botbadge/packages/cli/dist');
const { main } = await import(path.join(dist, 'index.js'));
const { Store } = await import(path.join(dist, 'store.js'));

let tokenNo = 0;
const fakeGitHub = {
  async installations() { return [5551]; },
  async installation() { return 5551; },
  async repositoryId() { return 881234; },
  async token() { tokenNo++; return { token: `ghs_demo${tokenNo}`, expires_at: new Date(Date.now() + 3600e3).toISOString() }; },
  async botUserId() { return 190000000 + tokenNo; },
};
const store = new Store(home, Buffer.alloc(32, 7), fakeGitHub);
const ask = async (request) => await store.handle(request);
const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
let appId = 1100;
const fakeCreate = async (input) => ({ appId: ++appId, slug: input.name.toLowerCase().replace(/\s+/g, '-'), pem, clientId: `Iv23demo${appId}` });

const repo = mkdtempSync(path.join(os.tmpdir(), 'relay-'));
const git = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
git('init', '-q', '-b', 'main');
git('remote', 'add', 'origin', 'https://github.com/project-driver/relay.git');
writeFileSync(path.join(repo, 'lead-form.js'), 'export const required = ["name", "phone"];\n');
git('add', '.');

const steps = [];
async function step(cmd, fn) {
  const out = [];
  const log = console.log, err = console.error;
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => out.push(a.join(' '));
  const cwd = process.cwd();
  process.chdir(repo);
  try { await fn(out); } catch (e) { out.push(`botbadge: ${e.message}`); }
  finally { console.log = log; console.error = err; process.chdir(cwd); }
  steps.push({ cmd, out: out.join('\n').replaceAll(home, '~/.botbadge').replaceAll(repo, '~/relay') });
}

await step('botbadge setup --product Relay --org project-driver', () => main(['setup', '--product', 'Relay', '--org', 'project-driver', '--machine', 'mammoth'], ask, fakeCreate));
await step('botbadge run software-engineer --engine Codex -- git commit -m "Require email on the lead form"', () =>
  main(['run', 'software-engineer', '--engine', 'Codex', '--', 'git', 'commit', '-q', '-m', 'Require email on the lead form'], ask));
await step('git log -1', (out) => { out.push(git('log', '-1', '--format=commit %h%nAuthor: %an%n%n    %B').stdout.trimEnd().replace(/\n(?=[^\n])/g, '\n    ').replace('\n    \n    ', '\n\n    ').replace(/^    Author/m, 'Author')); });
await step('botbadge pause software-engineer', () => main(['pause', 'software-engineer'], ask));
await step('botbadge run software-engineer -- git push', () => main(['run', 'software-engineer', '--', 'git', 'push'], ask));
await step('botbadge log', () => main(['log'], ask));
console.log(JSON.stringify(steps, null, 1));
