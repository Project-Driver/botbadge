import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { appName, slugFor, ROLES } from '../src/naming.js';
import { appJwt, github, type GitHubAppInfo, type GitHubClient } from '../src/github.js';
import { encryptionKey } from '../src/keychain.js';
import { locations } from '../src/paths.js';
import { Store, withLock, type Token, type Request } from '../src/store.js';
import type { StoreClient } from '../src/client.js';
import { botEnvironment, credential, formatTrailers, readLog, repoFromRemote, runBot, summarizeAudit, validateProvenance, verifyCommit } from '../src/run.js';
import { generateBadge, BOTBADGE_URL } from '../src/badge.js';
import { formatDoctorReport, runDoctor } from '../src/doctor.js';
import { main } from '../src/index.js';

process.env.BOTBADGE_HOME = mkdtempSync(path.join(os.tmpdir(), 'botbadge-home-'));
const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const registration = { type: 'add', agent: 'software-engineer', machine: 'build-server', name: 'Relay Software Engineer', manifest: { appId: 123, slug: 'relay-software-engineer', pem, clientId: 'client' } } as const;
const tokenRequest = { type: 'token', agent: 'software-engineer', repo: 'acme/web' } as const;
const engineerAccess = { contents: 'write', pull_requests: 'write' };
const fixtureToken: Token = { token: 'bot-token', expiresAt: Date.now() + 3600000, slug: registration.manifest.slug, botUserId: 456 };
const temp = () => mkdtempSync(path.join(os.tmpdir(), 'botbadge-test-'));
const client = (store: Store): StoreClient => async <T>(request: Request) => await store.handle(request) as T;
function mockApi(now: () => number, calls: unknown[][]): GitHubClient {
  return {
    async app() { return { id: 123, slug: 'acme-software-engineer', name: 'Acme Software Engineer', client_id: 'Iv1.test', permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' } }; },
    async installations() { return [12]; },
    async installation(repo) { calls.push(['installation', repo]); return 12; },
    async repositoryId(repo, _jwt, installation) { calls.push(['repo', repo, installation]); return 34; },
    async token(installation, id, permissions) { calls.push(['token', installation, id, permissions]); return { token: `bot-${calls.length}`, expires_at: new Date(now() + 3600000).toISOString() }; },
    async botUserId(slug) { calls.push(['user', slug]); return 456; },
  };
}

test('role names: professional, capitalized, no owner prefix, no "bot"', () => {
  assert.equal(appName('Relay', 'software-engineer'), 'Relay Software Engineer');
  assert.equal(appName('Relay', 'code-reviewer'), 'Relay Code Reviewer');
  assert.equal(appName('Relay', 'release-engineer'), 'Relay Release Engineer');
  assert.equal(appName('  relay  ', 'code-reviewer'), 'Relay Code Reviewer');
  for (const key of Object.keys(ROLES)) assert.ok(!/bot|pd/i.test(appName('Relay', key)));
  assert.equal(slugFor('Relay Software Engineer'), 'relay-software-engineer');
});
test('unknown role, bad override, "bot" in name and 34-character limit refuse with the reason', () => {
  assert.throws(() => appName('Relay', 'fixer'), /Unknown role 'fixer'.*software-engineer/);
  assert.throws(() => appName('Relay', 'toString'), /Unknown role/);
  assert.equal(appName('Relay', 'code-reviewer', 'Relay Code Review'), 'Relay Code Review');
  assert.equal(appName('Relay', 'code-reviewer', 'Relay Reviewer 2'), 'Relay Reviewer 2');
  for (const bad of ['relay reviewer', 'Relay code reviewer', '1 Reviewer', 'Relay   Code Review', ' Relay Review', 'Relay\tReview', 'Relay Review-Bot']) {
    assert.throws(() => appName('Relay', 'code-reviewer', bad), /capitalize each word/, bad);
  }
  for (const bad of ['Relay Review Bot', 'Relay BOT', 'Relay Bots']) assert.throws(() => appName('Relay', 'code-reviewer', bad), /must not contain "bot"/, bad);
  assert.equal(appName('Relay', 'code-reviewer', 'A' + 'a'.repeat(33)).length, 34);
  assert.throws(() => appName('Relay', 'code-reviewer', 'A' + 'a'.repeat(34)), /35 characters; GitHub allows 34/);
  assert.equal(appName('Abcdefghijklmnop', 'release-engineer').length, 33);
  assert.throws(() => appName('Abcdefghijklmnopqr', 'release-engineer'), /--product or --name/);
});
test('roles get only the access their job needs; the reviewer cannot push', () => {
  assert.deepEqual(ROLES['software-engineer'].permissions, engineerAccess);
  assert.deepEqual(ROLES['code-reviewer'].permissions, { contents: 'read', pull_requests: 'write' });
  assert.deepEqual(ROLES['release-engineer'].permissions, { contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read' });
});
test('setup passes the role name and role access to the stub and stores result', async () => {
  const dir = temp();
  try {
    const store = new Store(dir, Buffer.alloc(32), mockApi(Date.now, []));
    assert.equal(await main(['setup', '--roles', 'software-engineer', '--product', 'relay', '--org', 'pd', '--machine', 'Build-Server'], client(store), async input => {
      assert.deepEqual(input, { owner: 'pd', org: 'pd', name: registration.name, description: 'Software Engineer: writes code, pushes branches and opens pull requests', permissions: engineerAccess });
      return registration.manifest;
    }), 0);
    const listed = (await store.handle({ type: 'list' }) as {name: string; permissions: object}[])[0];
    assert.equal(listed.name, registration.name);
    assert.deepEqual(listed.permissions, engineerAccess);
    await assert.rejects(main(['setup', '--roles', 'fixer', '--product', 'Relay', '--org', 'pd'], client(store), async () => assert.fail('no app for an unknown role')), /Unknown role/);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});
test('every role: app created asking for its access, token minted with exactly that access', async () => {
  for (const [key, r] of Object.entries(ROLES)) {
    const dir = temp(); const calls: unknown[][] = [];
    try {
      const store = new Store(dir, Buffer.alloc(32), mockApi(Date.now, calls));
      const name = appName('Relay', key);
      let asked: object | undefined;
      assert.equal(await main(['setup', '--roles', key, '--product', 'Relay', '--org', 'pd', '--machine', 'build-server'], client(store), async input => {
        asked = input.permissions; return { ...registration.manifest, slug: slugFor(name) };
      }), 0);
      assert.deepEqual(asked, r.permissions);
      await store.handle({ type: 'token', agent: key, repo: 'acme/web' });
      assert.deepEqual(calls.find(c => c[0] === 'token'), ['token', 12, 34, r.permissions]);
    } finally { rmSync(dir, {recursive: true, force: true}); }
  }
});
test('store re-checks names and slugs, and ignores extra permission fields from callers', async () => {
  const dir = temp(); const calls: unknown[][] = [];
  try {
    const store = new Store(dir, Buffer.alloc(32), mockApi(Date.now, calls));
    for (const [name, slug] of [['acme-codex-build-bot', 'acme-codex-build-bot'], ['Relay Review Bot', 'relay-review-bot'], ['Relay Code Reviewer', 'relay-software-engineer']]) {
      await assert.rejects(store.handle({ ...registration, agent: 'code-reviewer', name, manifest: { ...registration.manifest, slug } }), /capitalize|bot|slug/);
    }
    await store.handle({ ...registration, agent: 'code-reviewer', name: 'Relay Code Reviewer', manifest: { ...registration.manifest, slug: 'relay-code-reviewer' }, permissions: { contents: 'write', administration: 'write' } } as never);
    await store.handle({ type: 'token', agent: 'code-reviewer', repo: 'acme/web', permissions: { contents: 'write' } } as never);
    assert.deepEqual(calls.find(c => c[0] === 'token'), ['token', 12, 34, { contents: 'read', pull_requests: 'write' }]);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});
test('refuses to run in a repo whose own config could carry a human credential', async () => {
  const dir = temp();
  try {
    const git = (args: string[]) => assert.equal(spawnSync('git', args, { cwd: dir, encoding: 'utf8' }).status, 0);
    git(['init', '--quiet']);
    const ask: StoreClient = async <T>() => fixtureToken as T;
    const never = (() => { assert.fail('child spawned'); }) as never;
    git(['config', 'http.https://github.com/.extraHeader', 'AUTHORIZATION: basic human']);
    await assert.rejects(runBot('software-engineer', 'acme/web', ['x'], ask, never, dir), /extraHeader/);
    git(['config', '--unset', 'http.https://github.com/.extraHeader']);
    git(['remote', 'add', 'origin', 'https://human:ghp_secret@github.com/acme/web.git']);
    await assert.rejects(runBot('software-engineer', 'acme/web', ['x'], ask, never, dir), /embedded/);
    git(['remote', 'set-url', 'origin', 'git@github.com:acme/web.git']);
    git(['config', 'url.https://human:ghp_secret@github.com/.pushInsteadOf', 'https://github.com/']);
    await assert.rejects(runBot('software-engineer', 'acme/web', ['x'], ask, never, dir), /embedded/);
    git(['config', '--remove-section', 'url.https://human:ghp_secret@github.com/']);
    // A header hidden in an included file is caught too, and inherited GIT_CONFIG_* cannot blind the check.
    writeFileSync(path.join(dir, 'extra.inc'), '[http "https://github.com/"]\n\textraHeader = AUTHORIZATION: basic human\n');
    git(['config', 'include.path', path.join(dir, 'extra.inc')]);
    const saved = { ...process.env };
    Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'include.path', GIT_CONFIG_VALUE_0: '' });
    try { await assert.rejects(runBot('software-engineer', 'acme/web', ['x'], ask, never, dir), /extraHeader/); }
    finally { for (const k of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0']) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
    git(['config', '--unset', 'include.path']);
    // The child cannot be pointed at a different, unchecked repo through GIT_DIR and friends.
    const env = botEnvironment('software-engineer', 'acme/web', fixtureToken, mkdtempSync(path.join(dir, 'envtmp-')), { ...process.env, GIT_DIR: '/elsewhere/.git', GIT_WORK_TREE: '/elsewhere', GIT_COMMON_DIR: '/elsewhere/.git' });
    for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR']) assert.equal(env[k], undefined);
    // The command runs in the folder that was checked.
    const code = await runBot('software-engineer', 'acme/web', [process.execPath, '-e', `process.exit(require('node:fs').realpathSync(process.cwd()) === require('node:fs').realpathSync(${JSON.stringify(dir)}) ? 5 : 1)`], ask, undefined, dir);
    assert.equal(code, 5);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});
test('scope, cache and refresh at 50 minutes with fake clock', async () => {
  const dir = temp(); let time = Date.now(); const calls: unknown[][] = [];
  try {
    const store = new Store(dir, Buffer.alloc(32), mockApi(() => time, calls), () => time);
    await store.handle(registration);
    const first = await store.handle(tokenRequest) as Token;
    assert.equal(first.botUserId, 456);
    assert.deepEqual(calls, [['installation','acme/web'], ['repo','acme/web',12], ['token',12,34,engineerAccess], ['user', registration.manifest.slug]]);
    time += 49 * 60000;
    assert.deepEqual(await store.handle(tokenRequest), first);
    time += 60000;
    const refreshed = await store.handle(tokenRequest) as Token;
    assert.notEqual(refreshed.token, first.token);
    assert.equal(calls.filter(c => c[0] === 'token').length, 2);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});
test('GitHub client sends exact narrowly scoped token body and user endpoint (mock fetch)', async () => {
  const original = globalThis.fetch; const calls: {url: string; body?: string}[] = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), body: opts?.body as string });
    return new Response(JSON.stringify({id: 456, token: 'bot', expires_at: new Date().toISOString()}));
  };
  try {
    await github.token(12, 34, engineerAccess as never, 'jwt');
    await github.botUserId('relay-software-engineer', 'bot');
    assert.deepEqual(JSON.parse(calls[0].body!), { repository_ids: [34], permissions: { contents: 'write', pull_requests: 'write' } });
    assert.match(calls[1].url, /\/users\/relay-software-engineer%5Bbot%5D$/);
  } finally { globalThis.fetch = original; }
});
test('JWT claims are app id and specified time window', () => {
  const now = 1800000000000;
  const [header, payload] = appJwt(123, pem, now).split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url').toString()), {alg:'RS256',typ:'JWT'});
  assert.deepEqual(JSON.parse(Buffer.from(payload, 'base64url').toString()), {iat: now/1000-60,exp:now/1000+540,iss:123});
});
test('isolated environment and bot user identity, ignoring inherited human credentials', () => {
  const dir = temp();
  try {
    const env = botEnvironment('software-engineer', 'acme/web', fixtureToken, dir, { ...process.env, GH_TOKEN:'human', GITHUB_TOKEN:'human', GH_ENTERPRISE_TOKEN:'human', GITHUB_ENTERPRISE_TOKEN:'human', SSH_AUTH_SOCK:'/human/ssh', GH_CONFIG_DIR:'/human/gh', GIT_CONFIG_COUNT:'1', GIT_CONFIG_KEY_0:'credential.helper', GIT_CONFIG_VALUE_0:'human' });
    assert.equal(env.GH_TOKEN, 'bot-token'); assert.equal(env.GITHUB_TOKEN, 'bot-token');
    for (const key of ['GH_ENTERPRISE_TOKEN','GITHUB_ENTERPRISE_TOKEN','SSH_AUTH_SOCK']) assert.equal(env[key], undefined);
    assert.equal(env.GIT_CONFIG_NOSYSTEM, '1'); assert.equal(env.GIT_SSH_COMMAND,'false');
    assert.equal(env.GH_CONFIG_DIR, path.join(dir,'gh'));
    const config = readFileSync(env.GIT_CONFIG_GLOBAL!, 'utf8');
    assert.match(config, /name = relay-software-engineer\[bot\]/);
    assert.match(config, /email = 456\+relay-software-engineer\[bot\]@users.noreply.github.com/);
    assert.match(config, /helper =\s*\n\s*helper = .*credential/);
    assert.match(config, /insteadOf = git@github.com:/); assert.match(config, /insteadOf = ssh:\/\/git@github.com\//);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('store or mint failure never spawns child with inherited human creds', async () => {
  const dir = temp();
  const previous = { ...process.env };
  writeFileSync(path.join(dir, 'hosts.yml'), 'github.com:\n  oauth_token: human\n');
  Object.assign(process.env, { GH_TOKEN: 'human', SSH_AUTH_SOCK: '/human/ssh', GH_CONFIG_DIR: dir });
  try {
    for (const message of ['store unreadable', 'mint failed']) {
      const ask: StoreClient = async () => { throw new Error(message); };
      await assert.rejects(runBot('software-engineer','acme/web',['never'],ask, (() => { assert.fail('child spawned'); }) as never), new RegExp(message));
    }
  } finally {
    for (const key of ['GH_TOKEN', 'SSH_AUTH_SOCK', 'GH_CONFIG_DIR']) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
    rmSync(dir, {recursive: true, force: true});
  }
});
test('real git credential lookup cannot execute a repository-local human helper', () => {
  const dir = temp();
  try {
    const repo = path.join(dir, 'repo'); mkdirSync(repo);
    const marker = path.join(dir, 'human-helper-ran');
    const git = (args: string[]) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    assert.equal(git(['init', '--quiet']).status, 0);
    assert.equal(git(['config', 'credential.helper', `!echo human > '${marker}'`]).status, 0);
    const env = botEnvironment('software-engineer', 'acme/web', fixtureToken, dir);
    const result = spawnSync('git', ['credential', 'fill'], { cwd: repo, env, input: 'protocol=https\nhost=evil.com\n\n', encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.ok(!result.stdout.includes('password='));
    assert.equal(existsSync(marker), false);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});
test('child receives bot token and exit code passes through', async () => {
  const ask: StoreClient = async <T>() => fixtureToken as T;
  const code = await runBot('software-engineer','acme/web',[process.execPath,'-e','process.exit(process.env.GH_TOKEN === "bot-token" ? 17 : 1)'],ask);
  assert.equal(code,17);
});
test('credential helper checks exact host and protocol, store and erase are no-ops', async () => {
  let calls = 0; const ask: StoreClient = async <T>() => { calls++; return fixtureToken as T; };
  const env = { BOTBADGE_AGENT:'software-engineer', BOTBADGE_REPO:'acme/web' };
  assert.equal(await credential('get','protocol=https\nhost=github.com\n\n',env,ask),'username=x-access-token\npassword=bot-token\n\n');
  for (const [protocol,host] of [['https','gist.github.com'],['https','evil.com'],['http','github.com']]) await assert.rejects(credential('get',`protocol=${protocol}\nhost=${host}\n`,env,ask), /refused/);
  for (const action of ['store','erase']) assert.equal(await credential(action,'',env,ask),'');
  assert.equal(calls,1);
});
test('no response ever carries the PEM; storage is encrypted; remove works', async () => {
  const dir = temp();
  const store = new Store(dir, Buffer.alloc(32), mockApi(Date.now, []));
  try {
    for (const request of [registration, {type:'list'}, tokenRequest, {type:'remove',agent:'software-engineer'}] as Request[]) {
      const response = await store.handle(request);
      assert.ok(!JSON.stringify(response).includes('PRIVATE KEY'));
      assert.ok(!readFileSync(path.join(dir,'agents.json'),'utf8').includes('PRIVATE KEY'));
    }
    assert.equal(statSync(path.join(dir,'agents.json')).mode & 0o777, 0o600);
    await assert.rejects(store.handle({type:'pem'} as never), /Unknown request/);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('setup makes all three role bots in one go, and checks every name before any GitHub step', async () => {
  const dir = temp();
  try {
    const store = new Store(dir, Buffer.alloc(32), mockApi(Date.now, []));
    const made: string[] = [];
    assert.equal(await main(['setup', '--product', 'Relay', '--org', 'pd', '--machine', 'build-server'], client(store), async input => {
      made.push(input.name); return { ...registration.manifest, slug: slugFor(input.name) };
    }), 0);
    assert.deepEqual(made, ['Relay Software Engineer', 'Relay Code Reviewer', 'Relay Release Engineer']);
    await assert.rejects(main(['setup', '--product', 'Abcdefghijklmnopqr', '--org', 'pd'], client(store), async () => assert.fail('no GitHub step when a name is bad')), /34/);
    await assert.rejects(main(['setup', '--name', 'Relay Code Review', '--org', 'pd'], client(store), async () => assert.fail('one name for many bots')), /--roles <one role>/);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('setup: empty or repeated roles refuse; a re-run only makes the missing bots', async () => {
  const dir = temp();
  try {
    const store = new Store(dir, Buffer.alloc(32), mockApi(Date.now, []));
    const flow = async (input: { name: string }) => ({ ...registration.manifest, slug: slugFor(input.name) });
    await assert.rejects(main(['setup', '--roles', ',', '--product', 'Relay', '--org', 'pd'], client(store), flow), /empty/);
    await assert.rejects(main(['setup', '--roles', 'code-reviewer,code-reviewer', '--product', 'Relay', '--org', 'pd'], client(store), flow), /twice/);
    await main(['setup', '--roles', 'code-reviewer', '--product', 'Relay', '--org', 'pd'], client(store), flow);
    const made: string[] = [];
    await main(['setup', '--product', 'Relay', '--org', 'pd'], client(store), async input => { made.push(input.name); return flow(input); });
    assert.deepEqual(made, ['Relay Software Engineer', 'Relay Release Engineer']);
    await assert.rejects(main(['setup', '--roles', 'code-reviewer', '--name', 'Relay Code Review', '--org', 'pd'], client(store), flow), /already set up as "Relay Code Reviewer"/);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('two store copies never clobber each other; a removed role stops minting at once', async () => {
  const dir = temp();
  try {
    const a = new Store(dir, Buffer.alloc(32), mockApi(Date.now, []));
    const b = new Store(dir, Buffer.alloc(32), mockApi(Date.now, []));
    await a.handle(registration);
    await b.handle({ ...registration, agent: 'code-reviewer', name: 'Relay Code Reviewer', manifest: { ...registration.manifest, slug: 'relay-code-reviewer' } });
    await a.handle(tokenRequest);
    assert.deepEqual((await b.handle({ type: 'roles' }) as {agent: string}[]).map(r => r.agent).sort(), ['code-reviewer', 'software-engineer']);
    await b.handle({ type: 'remove', agent: 'software-engineer' });
    await assert.rejects(a.handle(tokenRequest), /Unknown agent/);
    assert.deepEqual(await a.handle({ type: 'roles' }), [{ agent: 'code-reviewer', name: 'Relay Code Reviewer' }]);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('never makes a new key when bots are already saved', () => {
  const dir = temp();
  try {
    assert.throws(() => encryptionKey(dir, { load: () => undefined, save: () => assert.fail('must not save') }, () => undefined, true), /refusing to make a new key/);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('the lock: one holder at a time, a crashed holder is reported and never auto-deleted', () => {
  const dir = temp();
  try {
    assert.equal(withLock(dir, () => withLock.length), 2);
    writeFileSync(path.join(dir, 'botbadge.lock'), '999999999 dead');
    assert.throws(() => withLock(dir, () => assert.fail('must not run')), /stopped while saving/);
    assert.ok(existsSync(path.join(dir, 'botbadge.lock')));
    writeFileSync(path.join(dir, 'botbadge.lock'), `${process.pid} alive`);
    assert.throws(() => withLock(dir, () => assert.fail('must not run'), 200), /busy/);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('a bot is never saved under a key that changed meanwhile', async () => {
  const dir = temp();
  try {
    let stored: Buffer | undefined = Buffer.alloc(32, 1);
    const store = new Store(dir, Buffer.alloc(32, 1), mockApi(Date.now, []), Date.now, () => stored);
    stored = Buffer.alloc(32, 2);
    await assert.rejects(store.handle(registration), /key changed/);
    stored = Buffer.alloc(32, 1);
    await store.handle(registration);
    assert.deepEqual(await store.handle({ type: 'roles' }), [{ agent: 'software-engineer', name: 'Relay Software Engineer' }]);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('who-ran-it line on every bot commit, even with --no-verify; repo hooks still run', () => {
  const dir = temp();
  try {
    const repo = path.join(dir, 'repo'); mkdirSync(repo);
    const git = (args: string[], env?: NodeJS.ProcessEnv) => spawnSync('git', args, { cwd: repo, encoding: 'utf8', env });
    assert.equal(git(['init', '--quiet']).status, 0);
    const marker = path.join(dir, 'repo-hook-ran');
    writeFileSync(path.join(repo, '.git', 'hooks', 'pre-commit'), `#!/bin/sh
touch '${marker}'
`, { mode: 0o755 });
    const envdir = mkdtempSync(path.join(dir, 'env-'));
    const env = botEnvironment('software-engineer', 'acme/web', fixtureToken, envdir, process.env, 'Codex');
    assert.equal(git(['commit', '--allow-empty', '-q', '-m', 'first'], env).status, 0);
    assert.ok(existsSync(marker), 'repo pre-commit hook still runs');
    assert.equal(git(['commit', '--allow-empty', '-q', '--no-verify', '-m', 'second'], env).status, 0);
    const host = os.hostname().split('.')[0].replace(/[^A-Za-z0-9 ._-]/g, '');
    for (const ref of ['HEAD', 'HEAD~1']) {
      const msg = git(['log', '-1', '--format=%B%n%an', ref]).stdout;
      assert.match(msg, new RegExp(`Ran-on: ${host}`));
      assert.match(msg, /Engine: Codex/);
      assert.match(msg, /relay-software-engineer\[bot\]/);
    }
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('repo hooks in a custom folder (core.hooksPath, e.g. .husky) still run, and a failing repo hook still blocks', () => {
  const dir = temp();
  try {
    const repo = path.join(dir, 'repo'); mkdirSync(repo);
    const git = (args: string[], env?: NodeJS.ProcessEnv) => spawnSync('git', args, { cwd: repo, encoding: 'utf8', env });
    assert.equal(git(['init', '--quiet']).status, 0);
    mkdirSync(path.join(repo, '.husky'));
    const marker = path.join(dir, 'husky-ran');
    writeFileSync(path.join(repo, '.husky', 'pre-commit'), `#!/bin/sh\ntouch '${marker}'\n[ -f '${path.join(dir, 'block')}' ] && exit 1\nexit 0\n`, { mode: 0o755 });
    assert.equal(git(['config', 'core.hooksPath', '.husky']).status, 0);
    const env = botEnvironment('software-engineer', 'acme/web', fixtureToken, mkdtempSync(path.join(dir, 'env-')), process.env, 'Claude');
    assert.equal(git(['commit', '--allow-empty', '-q', '-m', 'one'], env).status, 0);
    assert.ok(existsSync(marker));
    writeFileSync(path.join(dir, 'block'), '');
    assert.notEqual(git(['commit', '--allow-empty', '-q', '-m', 'two'], env).status, 0);
    assert.match(git(['log', '-1', '--format=%B']).stdout, /Engine: Claude/);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('pause switch: a paused bot gets no access until unpaused; pause all works', async () => {
  const dir = temp();
  try {
    const store = new Store(dir, Buffer.alloc(32), mockApi(Date.now, []));
    await store.handle(registration);
    await store.handle(tokenRequest);
    assert.equal(await main(['pause', 'all'], client(store)), 0);
    await assert.rejects(store.handle(tokenRequest), /Relay Software Engineer is paused.*botbadge unpause software-engineer/);
    assert.equal((await store.handle({ type: 'list' }) as {paused: boolean}[])[0].paused, true);
    assert.equal(await main(['unpause', 'software-engineer'], client(store)), 0);
    await store.handle(tokenRequest);
    await assert.rejects(main(['pause', 'fixer'], client(store)), /Unknown role/);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('activity log: every run and every refusal is recorded locally', async () => {
  const dir = temp(); const logFile = path.join(dir, 'log.jsonl');
  try {
    const ok: StoreClient = async <T>() => fixtureToken as T;
    const paused: StoreClient = async () => { throw new Error('Relay Software Engineer is paused.'); };
    assert.equal(await runBot('software-engineer', 'acme/web', [process.execPath, '-e', 'process.exit(0)'], ok, undefined, dir, logFile), 0);
    assert.equal(await runBot('software-engineer', 'acme/web', [process.execPath, '-e', 'process.exit(3)'], ok, undefined, dir, logFile), 3);
    await assert.rejects(runBot('software-engineer', 'acme/web', ['x'], paused, undefined, dir, logFile), /paused/);
    const entries = readLog(logFile);
    assert.deepEqual(entries.map(e => e.result), ['ok', 'exit 3', 'refused: Relay Software Engineer is paused.']);
    assert.ok(entries.every(e => e.role === 'software-engineer' && e.repo === 'acme/web' && e.folder === dir));
    assert.equal(statSync(logFile).mode & 0o777, 0o600);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('Linux and Windows data folders', () => {
  assert.deepEqual(locations('linux', '/home/alex', {}), {data:'/home/alex/.botbadge'});
  assert.deepEqual(locations('win32', 'C:\\Users\\Alex', {}), {data:'C:\\Users\\Alex\\.botbadge'});
  assert.deepEqual(locations('linux', '/home/alex', { BOTBADGE_HOME: '/srv/botbadge' }), {data:'/srv/botbadge'});
});
test('keychain interface and fallback key file warning and permissions', () => {
  const dir = temp(); const warnings: string[] = []; const warn = (value:string) => warnings.push(value);
  try {
    const key = Buffer.alloc(32,7);
    assert.deepEqual(encryptionKey(dir,{load:()=>key,save:()=>assert.fail()},warn),key);
    const fallback = {load:()=>undefined,save:()=>false};
    const generated = encryptionKey(dir,fallback,warn);
    assert.equal(statSync(path.join(dir,'key')).mode & 0o777,0o600);
    assert.deepEqual(encryptionKey(dir,fallback,warn),generated); assert.equal(warnings.length,2);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('GitHub remote parsing supports HTTPS and both SSH forms', () => {
  for (const remote of ['https://github.com/Acme/Web.git','git@github.com:Acme/Web.git','ssh://git@github.com/Acme/Web.git']) assert.equal(repoFromRemote(remote),'acme/web');
  assert.throws(()=>repoFromRemote('https://evil.com/Acme/Web'),/Cannot resolve/);
});
test('full provenance trailers written into real git commits; blank optionals omitted', () => {
  const dir = temp();
  try {
    const repo = path.join(dir, 'repo'); mkdirSync(repo);
    const git = (args: string[], env?: NodeJS.ProcessEnv) => spawnSync('git', args, { cwd: repo, encoding: 'utf8', env });
    assert.equal(git(['init', '--quiet']).status, 0);
    const fullEnv = botEnvironment('software-engineer', 'acme/web', fixtureToken, mkdtempSync(path.join(dir, 'env1-')), process.env, {
      engine: 'antigravity',
      model: 'gemini',
      agent: 'relay-builder',
      lane: 'pr-autoclear',
      requestedBy: 'alex',
      requesterKind: 'human',
      task: '#3408',
      tier: 'sub',
    });
    assert.equal(git(['commit', '--allow-empty', '-q', '-m', 'full provenance'], fullEnv).status, 0);
    const fullMsg = git(['log', '-1', '--format=%B']).stdout;
    assert.match(fullMsg, /^Bot-Role: software-engineer$/m);
    assert.match(fullMsg, /^Engine: antigravity$/m);
    assert.match(fullMsg, /^Model: gemini$/m);
    assert.match(fullMsg, /^Agent: relay-builder$/m);
    assert.match(fullMsg, /^Lane: pr-autoclear$/m);
    assert.match(fullMsg, /^Requested-by: alex$/m);
    assert.match(fullMsg, /^Requester-kind: human$/m);
    assert.match(fullMsg, /^Task: #3408$/m);
    assert.match(fullMsg, /^Tier: sub$/m);

    const minEnv = botEnvironment('software-engineer', 'acme/web', fixtureToken, mkdtempSync(path.join(dir, 'env2-')), {}, { engine: 'codex' });
    assert.equal(git(['commit', '--allow-empty', '-q', '-m', 'minimal provenance'], minEnv).status, 0);
    const minMsg = git(['log', '-1', '--format=%B']).stdout;
    assert.match(minMsg, /^Bot-Role: software-engineer$/m);
    assert.match(minMsg, /^Engine: codex$/m);
    assert.doesNotMatch(minMsg, /^(Model|Agent|Lane|Requested-by|Requester-kind|Task|Tier):/m);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('provenance validation rejects bad enums and --require-provenance fails closed', async () => {
  assert.throws(() => validateProvenance({ requesterKind: 'robot' as never }), /Invalid --requester-kind/);
  assert.throws(() => validateProvenance({ tier: 'enterprise' as never }), /Invalid --tier/);
  assert.equal(validateProvenance({ requesterKind: 'TEAM' as never, tier: 'FREE' as never }).requesterKind, 'team');
  assert.equal(validateProvenance({ requesterKind: 'TEAM' as never, tier: 'FREE' as never }).tier, 'free');

  const dir = temp(); const logFile = path.join(dir, 'log.jsonl');
  try {
    const ok: StoreClient = async <T>() => fixtureToken as T;
    const never = (() => { assert.fail('child spawned'); }) as never;
    await assert.rejects(
      runBot('software-engineer', 'acme/web', ['x'], ok, never, dir, logFile, { engine: 'codex', requireProvenance: true }),
      /--require-provenance requires/,
    );
    const code = await runBot('software-engineer', 'acme/web', [process.execPath, '-e', 'process.exit(0)'], ok, undefined, dir, logFile, {
      engine: 'antigravity',
      model: 'gemini',
      agent: 'relay-builder',
      lane: 'pr-autoclear',
      requestedBy: 'sam',
      requesterKind: 'team',
      task: '#49',
      tier: 'sub',
      requireProvenance: true,
    });
    assert.equal(code, 0);
    const entries = readLog(logFile);
    assert.match(entries[0].result, /^refused: Refusing to run: --require-provenance/);
    assert.equal(entries[1].result, 'ok');
    assert.equal(entries[1].model, 'gemini');
    assert.equal(entries[1].agent, 'relay-builder');
    assert.equal(entries[1].lane, 'pr-autoclear');
    assert.equal(entries[1].requestedBy, 'sam');
    assert.equal(entries[1].requesterKind, 'team');
    assert.equal(entries[1].task, '#49');
    assert.equal(entries[1].tier, 'sub');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('botbadge trailers command formats exact trailer lines', async () => {
  const lines = formatTrailers('software-engineer', 'build-server', {
    engine: 'antigravity',
    model: 'gemini',
    agent: 'relay-builder',
    lane: 'pr-autoclear',
    requestedBy: 'alex',
    requesterKind: 'human',
    task: '#274',
    tier: 'sub',
  });
  assert.deepEqual(lines, [
    'Bot-Role: software-engineer',
    'Ran-on: build-server',
    'Engine: antigravity',
    'Model: gemini',
    'Agent: relay-builder',
    'Lane: pr-autoclear',
    'Requested-by: alex',
    'Requester-kind: human',
    'Task: #274',
    'Tier: sub',
  ]);
  const out: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => out.push(a.join(' '));
  try {
    assert.equal(await main(['trailers', 'code-reviewer', '--machine', 'laptop', '--engine', 'codex', '--requested-by', 'system', '--requester-kind', 'system', '--tier', 'local', '--require-provenance']), 0);
  } finally { console.log = orig; }
  assert.match(out.join('\n'), /Bot-Role: code-reviewer/);
  assert.match(out.join('\n'), /Ran-on: laptop/);
  assert.match(out.join('\n'), /Requester-kind: system/);
  assert.match(out.join('\n'), /Tier: local/);
});
test('reviewed-by trailers, separation-of-duties verify, and audit summary', async () => {
  const dir = temp();
  try {
    assert.throws(() => validateProvenance({ reviewVerdict: 'lgtm' as never }), /Invalid --review-verdict/);
    const repo = path.join(dir, 'repo'); mkdirSync(repo);
    const git = (args: string[], env?: NodeJS.ProcessEnv) => spawnSync('git', args, { cwd: repo, encoding: 'utf8', env });
    assert.equal(git(['init', '--quiet']).status, 0);

    const goodEnv = botEnvironment('software-engineer', 'acme/web', fixtureToken, mkdtempSync(path.join(dir, 'env-g-')), {}, {
      engine: 'antigravity',
      model: 'gemini',
      agent: 'relay-builder',
      lane: 'pr-autoclear',
      requestedBy: 'alex',
      requesterKind: 'human',
      task: '#3408',
      tier: 'sub',
      reviewedBy: 'relay-code-reviewer[bot]',
      reviewVerdict: 'approved',
    });
    assert.equal(git(['commit', '--allow-empty', '-q', '-m', 'reviewed change'], goodEnv).status, 0);
    const goodCheck = verifyCommit('HEAD', repo, true);
    assert.equal(goodCheck.ok, true);
    assert.equal(goodCheck.trailers['Reviewed-by'], 'relay-code-reviewer[bot]');
    assert.equal(goodCheck.trailers['Review-verdict'], 'approved');

    const selfEnv = botEnvironment('software-engineer', 'acme/web', fixtureToken, mkdtempSync(path.join(dir, 'env-s-')), {}, {
      engine: 'codex',
      reviewedBy: 'relay-software-engineer[bot]',
      reviewVerdict: 'approved',
    });
    assert.equal(git(['commit', '--allow-empty', '-q', '-m', 'self reviewed'], selfEnv).status, 0);
    const selfCheck = verifyCommit('HEAD', repo, true);
    assert.equal(selfCheck.ok, false);
    assert.ok(selfCheck.issues.some(i => /Separation-of-duties/.test(i)));
    assert.ok(selfCheck.issues.some(i => /Requested-by/.test(i)));
    assert.ok(selfCheck.issues.some(i => /Requester-kind/.test(i)));

    // Same-role conflict even with a different bot slug or forged Bot-Role trailer
    const roleEnv = botEnvironment('helper', 'acme/web', fixtureToken, mkdtempSync(path.join(dir, 'env-r-')), {}, {
      engine: 'codex',
      requestedBy: 'alex',
      requesterKind: 'human',
      reviewedBy: 'other-software-engineer[bot]',
      reviewVerdict: 'approved',
    });
    assert.equal(git(['commit', '--allow-empty', '-q', '-m', 'forged role check'], roleEnv).status, 0);
    const roleCheck = verifyCommit('HEAD', repo, true);
    assert.equal(roleCheck.ok, false);
    assert.ok(roleCheck.issues.some(i => /Separation-of-duties/.test(i)));

    // Duplicate Agent trailers: first matches Reviewed-by, second tries to overwrite it
    const humanGitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'alice',
      GIT_AUTHOR_EMAIL: 'alice@example.com',
      GIT_COMMITTER_NAME: 'alice',
      GIT_COMMITTER_EMAIL: 'alice@example.com',
    };
    assert.equal(
      git(
        [
          'commit',
          '--allow-empty',
          '-q',
          '-m',
          [
            'dup agent trailers',
            '',
            'Bot-Role: helper',
            'Ran-on: build-server',
            'Engine: codex',
            'Agent: relay-code-reviewer',
            'Agent: other-agent',
            'Requested-by: alex',
            'Requester-kind: human',
            'Reviewed-by: relay-code-reviewer[bot]',
          ].join('\n'),
        ],
        humanGitEnv,
      ).status,
      0,
    );
    const dupAgentCheck = verifyCommit('HEAD', repo, true);
    assert.equal(dupAgentCheck.ok, false);
    assert.deepEqual(dupAgentCheck.allTrailers?.['Agent'], ['relay-code-reviewer', 'other-agent']);
    assert.ok(dupAgentCheck.issues.some(i => /Separation-of-duties/.test(i)));

    // Duplicate Bot-Role trailers: first matches Reviewed-by role, second tries to overwrite it
    assert.equal(
      git(
        [
          'commit',
          '--allow-empty',
          '-q',
          '-m',
          [
            'dup role trailers',
            '',
            'Bot-Role: code-reviewer',
            'Bot-Role: helper',
            'Ran-on: build-server',
            'Engine: codex',
            'Requested-by: alex',
            'Requester-kind: human',
            'Reviewed-by: acme-code-reviewer[bot]',
          ].join('\n'),
        ],
        humanGitEnv,
      ).status,
      0,
    );
    const dupRoleCheck = verifyCommit('HEAD', repo, true);
    assert.equal(dupRoleCheck.ok, false);
    assert.deepEqual(dupRoleCheck.allTrailers?.['Bot-Role'], ['code-reviewer', 'helper']);
    assert.ok(dupRoleCheck.issues.some(i => /Separation-of-duties/.test(i)));

    // Duplicate Co-authored-by and Reviewed-by trailers preserve all actors
    assert.equal(
      git(
        [
          'commit',
          '--allow-empty',
          '-q',
          '-m',
          [
            'dup co-author and reviewed-by',
            '',
            'Bot-Role: software-engineer',
            'Ran-on: build-server',
            'Engine: codex',
            'Requested-by: alex',
            'Requester-kind: human',
            'Co-authored-by: Reviewer Bot <99+relay-code-reviewer[bot]@users.noreply.github.com>',
            'Co-authored-by: Helper Bot <100+helper-bot[bot]@users.noreply.github.com>',
            'Reviewed-by: relay-code-reviewer[bot]',
            'Reviewed-by: independent-reviewer[bot]',
          ].join('\n'),
        ],
        humanGitEnv,
      ).status,
      0,
    );
    const dupCoAuthorCheck = verifyCommit('HEAD', repo, true);
    assert.equal(dupCoAuthorCheck.ok, false);
    assert.equal(dupCoAuthorCheck.allTrailers?.['Co-authored-by']?.length, 2);
    assert.equal(dupCoAuthorCheck.allTrailers?.['Reviewed-by']?.length, 2);
    assert.ok(dupCoAuthorCheck.issues.some(i => /Separation-of-duties/.test(i)));

    // Human committer differing from bot author cannot pass Reviewed-by separation of duties;
    // verifyCommit reports local Git attribution explicitly (not GitHub-authenticated identity).
    const humanCommitterEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'relay-software-engineer[bot]',
      GIT_AUTHOR_EMAIL: '456+relay-software-engineer[bot]@users.noreply.github.com',
      GIT_COMMITTER_NAME: 'Alice Smith',
      GIT_COMMITTER_EMAIL: '789+alice@users.noreply.github.com',
    };
    assert.equal(
      git(
        [
          'commit',
          '--allow-empty',
          '-q',
          '-m',
          [
            'human committer self-review',
            '',
            'Bot-Role: software-engineer',
            'Ran-on: build-server',
            'Engine: codex',
            'Requested-by: alex',
            'Requester-kind: human',
            'Reviewed-by: @alice',
            'Review-verdict: approved',
          ].join('\n'),
        ],
        humanCommitterEnv,
      ).status,
      0,
    );
    const humanCommitterCheck = verifyCommit('HEAD', repo, true);
    assert.equal(humanCommitterCheck.ok, false);
    assert.equal(humanCommitterCheck.committer, 'Alice Smith');
    assert.equal(humanCommitterCheck.attribution, 'local-git');
    assert.ok(
      humanCommitterCheck.issues.some(i => /Separation-of-duties.*local Git attribution.*@alice/.test(i)),
    );

    // Same bot author + human committer passes when reviewed by an independent reviewer.
    assert.equal(
      git(
        [
          'commit',
          '--allow-empty',
          '-q',
          '-m',
          [
            'human committer independent review',
            '',
            'Bot-Role: software-engineer',
            'Ran-on: build-server',
            'Engine: codex',
            'Requested-by: alex',
            'Requester-kind: human',
            'Reviewed-by: alex',
            'Review-verdict: approved',
          ].join('\n'),
        ],
        humanCommitterEnv,
      ).status,
      0,
    );
    const independentCommitterCheck = verifyCommit('HEAD', repo, true);
    assert.equal(independentCommitterCheck.ok, true);
    assert.equal(independentCommitterCheck.attribution, 'local-git');

    const summary = summarizeAudit([
      { time: new Date().toISOString(), role: 'software-engineer', repo: 'acme/web', command: 'git push', folder: dir, result: 'ok', seconds: 2, engine: 'antigravity', model: 'gemini', requesterKind: 'human', tier: 'sub' },
      { time: new Date().toISOString(), role: 'code-reviewer', repo: 'acme/web', command: 'gh pr review', folder: dir, result: 'refused: paused', seconds: 0, engine: 'muse', model: 'muse-wonder', requesterKind: 'system', tier: 'free' },
      { time: new Date().toISOString(), role: 'software-engineer', repo: 'acme/web', command: 'npm test', folder: dir, result: 'exit 1', seconds: 5, engine: 'opencode', model: 'nim-super', requesterKind: 'team', tier: 'free' },
    ]);
    assert.equal(summary.total, 3);
    assert.equal(summary.ok, 1);
    assert.equal(summary.refused, 1);
    assert.equal(summary.failed, 1);
    assert.equal(summary.byRole['software-engineer'], 2);
    assert.equal(summary.byTier['free'], 2);
    assert.equal(summary.byRequesterKind['team'], 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('botbadge doctor: healthy repo and 0600 store pass and never leak key material', async () => {
  const dir = temp();
  try {
    const repo = path.join(dir, 'repo');
    const dataDir = path.join(dir, 'home');
    mkdirSync(repo);
    mkdirSync(dataDir, { mode: 0o700 });
    const git = (args: string[]) => assert.equal(spawnSync('git', args, { cwd: repo, encoding: 'utf8' }).status, 0);
    git(['init', '--quiet']);
    writeFileSync(path.join(repo, '.git', 'hooks', 'prepare-commit-msg'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const key = Buffer.alloc(32, 9);
    const store = new Store(dataDir, key, mockApi(Date.now, []));
    await store.handle(registration);
    writeFileSync(path.join(dataDir, 'log.jsonl'), '', { mode: 0o600 });

    const report = runDoctor({
      cwd: repo,
      dataDir,
      nodeVersion: '22.12.0',
      platform: 'linux',
      checkKeychain: () => 'present',
    });
    assert.equal(report.ok, true);
    assert.equal(report.summary.fail, 0);
    assert.equal(report.summary.warn, 0);
    assert.equal(report.roles.length, 1);
    assert.equal(report.roles[0].role, 'software-engineer');
    assert.equal(report.roles[0].paused, false);
    assert.equal(report.roles[0].hasEncryptedKey, true);

    const rawAgents = readFileSync(path.join(dataDir, 'agents.json'), 'utf8');
    const encryptedVal = (JSON.parse(rawAgents) as { encrypted: string }[])[0].encrypted;
    const textOut = formatDoctorReport(report);
    const jsonOut = JSON.stringify(report);
    for (const out of [textOut, jsonOut]) {
      assert.ok(!out.includes('PRIVATE KEY'));
      assert.ok(!out.includes(encryptedVal));
      assert.ok(!out.includes(key.toString('base64')));
      assert.ok(!out.includes(key.toString('hex')));
    }
    assert.match(textOut, /\[PASS\] Node\.js version/);
    assert.match(textOut, /\[PASS\] Repo prepare-commit-msg hook/);
    assert.match(textOut, /\[PASS\] Data directory permissions/);
    assert.match(textOut, /software-engineer \| Relay Software Engineer/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('botbadge doctor: catches insecure permissions, paused roles, non-exec hook, old node, and repo credential leaks', async () => {
  const dir = temp();
  try {
    const repo = path.join(dir, 'repo');
    const dataDir = path.join(dir, 'home');
    mkdirSync(repo);
    mkdirSync(dataDir, { mode: 0o755 });
    const git = (args: string[]) => assert.equal(spawnSync('git', args, { cwd: repo, encoding: 'utf8' }).status, 0);
    git(['init', '--quiet']);
    git(['config', 'http.https://github.com/.extraHeader', 'AUTHORIZATION: basic human']);
    writeFileSync(path.join(repo, '.git', 'hooks', 'prepare-commit-msg'), '#!/bin/sh\nexit 0\n', { mode: 0o644 });

    const key = Buffer.alloc(32, 3);
    const store = new Store(dataDir, key, mockApi(Date.now, []));
    await store.handle(registration);
    await store.handle({ type: 'pause', agent: 'software-engineer', paused: true });
    // Deliberately make agents.json world-readable and add a 0600 fallback key file + stale lock
    const { chmodSync } = await import('node:fs');
    chmodSync(dataDir, 0o755);
    chmodSync(path.join(dataDir, 'agents.json'), 0o644);
    writeFileSync(path.join(dataDir, 'key'), key, { mode: 0o600 });
    writeFileSync(path.join(dataDir, 'botbadge.lock'), '999999999 dead', { mode: 0o600 });

    const report = runDoctor({
      cwd: repo,
      dataDir,
      nodeVersion: '18.20.0',
      platform: 'linux',
    });
    assert.equal(report.ok, false);
    const byId = new Map(report.checks.map(c => [c.id, c]));
    assert.equal(byId.get('node')?.status, 'fail');
    assert.equal(byId.get('repo-hooks')?.status, 'warn');
    assert.match(byId.get('repo-hooks')?.fix ?? '', /chmod \+x/);
    assert.equal(byId.get('repo-credentials')?.status, 'fail');
    assert.equal(byId.get('home-permissions')?.status, 'fail');
    assert.match(byId.get('home-permissions')?.fix ?? '', /chmod 700.*chmod 600/);
    assert.equal(byId.get('key-storage')?.status, 'warn');
    assert.equal(byId.get('roles')?.status, 'warn');
    assert.match(byId.get('roles')?.detail ?? '', /1 paused: software-engineer/);
    assert.match(formatDoctorReport(report), /PAUSED/);

    // Never leaks the fallback key bytes
    const combined = JSON.stringify(report) + formatDoctorReport(report);
    assert.ok(!combined.includes(key.toString('base64')));
    assert.ok(!combined.includes(key.toString('hex')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('botbadge doctor CLI: supports --json, exits non-zero on failure, rejects bad flags', async () => {
  const dir = temp();
  const prevHome = process.env.BOTBADGE_HOME;
  try {
    mkdirSync(path.join(dir, 'home'), { mode: 0o700 });
    process.env.BOTBADGE_HOME = path.join(dir, 'home');
    const out: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => out.push(a.join(' '));
    try {
      const code = await main(['doctor', '--json']);
      assert.equal(code, 0);
      const parsed = JSON.parse(out.join('\n')) as { ok: boolean; checks: { id: string }[] };
      assert.equal(parsed.ok, true);
      assert.ok(parsed.checks.some(c => c.id === 'node'));
      assert.ok(parsed.checks.some(c => c.id === 'git'));

      out.length = 0;
      const textCode = await main(['doctor']);
      assert.equal(textCode, 0);
      assert.match(out.join('\n'), /BotBadge Doctor/);
    } finally { console.log = orig; }

    await assert.rejects(main(['doctor', '--bogus']), /Invalid option/);
  } finally {
    if (prevHome === undefined) delete process.env.BOTBADGE_HOME;
    else process.env.BOTBADGE_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  }
});
test('botbadge badge: generates Shields.io markdown and HTML badges for default and role-specific targets', async () => {
  const def = generateBadge();
  assert.equal(def.label, 'Verified AI Provenance');
  assert.equal(def.message, 'BotBadge');
  assert.equal(def.style, 'flat');
  assert.equal(def.format, 'md');
  assert.equal(def.linkUrl, BOTBADGE_URL);
  assert.equal(def.imageUrl, 'https://img.shields.io/badge/Verified%20AI%20Provenance-BotBadge-2d6bf0?style=flat');
  assert.equal(def.snippet, `[![Verified AI Provenance - BotBadge](https://img.shields.io/badge/Verified%20AI%20Provenance-BotBadge-2d6bf0?style=flat)](${BOTBADGE_URL})`);

  const reviewer = generateBadge('code-reviewer', 'for-the-badge', 'html');
  assert.equal(reviewer.role, 'code-reviewer');
  assert.equal(reviewer.message, 'BotBadge: Code Reviewer');
  assert.equal(reviewer.color, '1e9e6a');
  assert.equal(reviewer.imageUrl, 'https://img.shields.io/badge/Verified%20AI%20Provenance-BotBadge%3A%20Code%20Reviewer-1e9e6a?style=for-the-badge');
  assert.equal(reviewer.snippet, `<a href="${BOTBADGE_URL}"><img src="${reviewer.imageUrl}" alt="Verified AI Provenance - BotBadge (Code Reviewer)"></a>`);

  const release = generateBadge('release-engineer', 'flat', 'md');
  assert.equal(release.color, '0b1f3f');
  assert.match(release.snippet, /Release%20Engineer/);

  const out: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => out.push(a.join(' '));
  try {
    assert.equal(await main(['badge']), 0);
    assert.equal(out[0], def.snippet);
    out.length = 0;
    assert.equal(await main(['badge', 'code-reviewer', '--style', 'for-the-badge', '--format', 'html']), 0);
    assert.equal(out[0], reviewer.snippet);
    out.length = 0;
    assert.equal(await main(['badge', '--style', 'for-the-badge']), 0);
    assert.match(out[0], /\?style=for-the-badge\)\]\(https:\/\/project-driver\.com\/botbadge\/\)$/);
  } finally { console.log = orig; }

  assert.throws(() => generateBadge('unknown-role'), /Unknown role/);
  assert.throws(() => generateBadge(undefined, 'plastic'), /Invalid --style/);
  assert.throws(() => generateBadge(undefined, 'flat', 'svg'), /Invalid --format/);
  await assert.rejects(main(['badge', 'software-engineer', '--bogus', '1']), /Invalid option/);
});

test('github.app fetches GET /app with App JWT bearer token', async () => {
  const original = globalThis.fetch;
  const seen: { url: string; method?: string; auth?: string }[] = [];
  globalThis.fetch = async (url, opts) => {
    const headers = opts?.headers as Record<string, string> | undefined;
    seen.push({ url: String(url), method: opts?.method, auth: headers?.Authorization });
    return new Response(JSON.stringify({
      id: 4242,
      slug: 'acme-code-reviewer',
      name: 'Acme Code Reviewer',
      client_id: 'Iv1.abc123',
      permissions: { contents: 'read', pull_requests: 'write', metadata: 'read' },
    }));
  };
  try {
    const info = await github.app('test-app-jwt');
    assert.equal(info.id, 4242);
    assert.equal(info.slug, 'acme-code-reviewer');
    assert.equal(info.name, 'Acme Code Reviewer');
    assert.equal(info.client_id, 'Iv1.abc123');
    assert.deepEqual(seen, [{ url: 'https://api.github.com/app', method: 'GET', auth: 'Bearer test-app-jwt' }]);
  } finally {
    globalThis.fetch = original;
  }
});

test('botbadge import: happy path for all three roles, encrypted vault save, list/roles, and zero PEM leak', async () => {
  const dir = temp();
  try {
    const store = new Store(dir, Buffer.alloc(32, 5), mockApi(Date.now, []));
    const pkcs1Pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pkcs1Pem = pkcs1Pair.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
    const pkcs8Pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pkcs8Pem = pkcs8Pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    const cases: { roleKey: string; appId: number; name: string; slug: string; pemText: string; pubKey: typeof pkcs1Pair.publicKey; perms: Record<string, string> }[] = [
      {
        roleKey: 'software-engineer',
        appId: 1001,
        name: 'Acme Software Engineer',
        slug: 'acme-software-engineer',
        pemText: pkcs1Pem,
        pubKey: pkcs1Pair.publicKey,
        perms: { contents: 'write', pull_requests: 'write', metadata: 'read' },
      },
      {
        roleKey: 'code-reviewer',
        appId: 1002,
        name: 'Acme Code Reviewer',
        slug: 'acme-code-reviewer',
        pemText: pkcs8Pem,
        pubKey: pkcs8Pair.publicKey,
        perms: { contents: 'read', pull_requests: 'write', metadata: 'read' },
      },
      {
        roleKey: 'release-engineer',
        appId: 1003,
        name: 'Acme Release Engineer',
        slug: 'acme-release-engineer',
        pemText: pkcs1Pem,
        pubKey: pkcs1Pair.publicKey,
        perms: { contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read', metadata: 'read' },
      },
    ];

    for (const c of cases) {
      const keyFile = path.join(dir, `${c.roleKey}.pem`);
      writeFileSync(keyFile, c.pemText, { mode: 0o600 });
      const out: string[] = [];
      const err: string[] = [];
      const origLog = console.log;
      const origErr = console.error;
      let seenJwt = '';
      console.log = (...a: unknown[]) => out.push(a.join(' '));
      console.error = (...a: unknown[]) => err.push(a.join(' '));
      try {
        const code = await main(
          ['import', c.roleKey, '--app-id', String(c.appId), '--key', keyFile, '--machine', 'Build-Server'],
          client(store),
          undefined,
          async jwt => {
            seenJwt = jwt;
            const [headerB64, payloadB64, sigB64] = jwt.split('.');
            const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as { iss: number };
            assert.equal(payload.iss, c.appId);
            assert.equal(verify('RSA-SHA256', Buffer.from(`${headerB64}.${payloadB64}`), c.pubKey, Buffer.from(sigB64, 'base64url')), true);
            return { id: c.appId, name: c.name, slug: c.slug, client_id: `Iv1.${c.roleKey}`, permissions: c.perms };
          },
        );
        assert.equal(code, 0);
      } finally {
        console.log = origLog;
        console.error = origErr;
      }

      const combinedOut = out.join('\n') + '\n' + err.join('\n');
      assert.match(out[0], new RegExp(`${c.name} \\| role=${c.roleKey} \\| machine=build-server \\| app id=${c.appId}`));
      assert.match(out.join('\n'), /Delete the plaintext key file/i);
      assert.equal(err.length, 0);
      assert.equal(existsSync(keyFile), true, 'key file stays on disk without --delete-key');
      assert.ok(!combinedOut.includes('PRIVATE KEY'));
      assert.ok(!combinedOut.includes(seenJwt));
      const rawAgents = readFileSync(path.join(dir, 'agents.json'), 'utf8');
      assert.ok(!rawAgents.includes('PRIVATE KEY'));
      for (const rec of JSON.parse(rawAgents) as { encrypted: string }[]) {
        assert.ok(!combinedOut.includes(rec.encrypted));
      }
    }

    const roles = await store.handle({ type: 'roles' }) as { agent: string; name: string }[];
    assert.deepEqual(roles.map(r => r.agent).sort(), ['code-reviewer', 'release-engineer', 'software-engineer']);

    const listOut: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => listOut.push(a.join(' '));
    try {
      assert.equal(await main(['list'], client(store)), 0);
    } finally {
      console.log = origLog;
    }
    assert.equal(listOut.length, 3);
    assert.ok(listOut.some(l => l.includes('Acme Software Engineer') && l.includes('app id=1001')));
    assert.ok(listOut.some(l => l.includes('Acme Code Reviewer') && l.includes('app id=1002')));
    assert.ok(listOut.some(l => l.includes('Acme Release Engineer') && l.includes('app id=1003')));
    assert.ok(!listOut.join('\n').includes('PRIVATE KEY'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('botbadge import: --delete-key removes key only on success and warns without failing if unlink throws', async () => {
  const dir = temp();
  try {
    const store = new Store(dir, Buffer.alloc(32, 6), mockApi(Date.now, []));
    const okApp: GitHubAppInfo = {
      id: 2001,
      name: 'Acme Code Reviewer',
      slug: 'acme-code-reviewer',
      client_id: 'Iv1.reviewer',
      permissions: { contents: 'read', pull_requests: 'write', metadata: 'read' },
    };

    // 1. Failure during GitHub fetch leaves key file untouched
    const failFetchKey = path.join(dir, 'fail-fetch.pem');
    writeFileSync(failFetchKey, pem, { mode: 0o600 });
    await assert.rejects(
      main(['import', 'code-reviewer', '--app-id', '2001', '--key', failFetchKey, '--delete-key'], client(store), undefined, async () => {
        throw new Error('GitHub request failed (401)');
      }),
      /GitHub request failed \(401\)/,
    );
    assert.equal(existsSync(failFetchKey), true, 'key must remain after GitHub failure');

    // 2. Failure during permission validation leaves key file untouched
    await assert.rejects(
      main(['import', 'code-reviewer', '--app-id', '2001', '--key', failFetchKey, '--delete-key'], client(store), undefined, async () => ({
        ...okApp,
        permissions: { contents: 'write', pull_requests: 'write' },
      })),
      /contents/,
    );
    assert.equal(existsSync(failFetchKey), true, 'key must remain after validation failure');

    // 3. Failure during store add leaves key file untouched
    const failingStore: StoreClient = async <T>(req: Request) => {
      if (req.type === 'roles') return [] as T;
      throw new Error('vault write failed');
    };
    await assert.rejects(
      main(['import', 'code-reviewer', '--app-id', '2001', '--key', failFetchKey, '--delete-key'], failingStore, undefined, async () => okApp),
      /vault write failed/,
    );
    assert.equal(existsSync(failFetchKey), true, 'key must remain after store failure');

    // 4. Success with --delete-key deletes the key file on disk
    const out: string[] = [];
    const err: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...a: unknown[]) => out.push(a.join(' '));
    console.error = (...a: unknown[]) => err.push(a.join(' '));
    try {
      const code = await main(
        ['import', 'code-reviewer', '--app-id', '2001', '--key', failFetchKey, '--machine', 'build-server', '--delete-key'],
        client(store),
        undefined,
        async () => okApp,
      );
      assert.equal(code, 0);
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
    assert.equal(existsSync(failFetchKey), false, 'key must be deleted after successful save');
    assert.equal(err.length, 0);
    assert.doesNotMatch(out.join('\n'), /Delete the plaintext key file/i);

    // 5. Unlink failure warns clearly on stderr without failing the import
    const stuckKey = path.join(dir, 'stuck.pem');
    writeFileSync(stuckKey, pem, { mode: 0o600 });
    const warnOut: string[] = [];
    const warnErr: string[] = [];
    console.log = (...a: unknown[]) => warnOut.push(a.join(' '));
    console.error = (...a: unknown[]) => warnErr.push(a.join(' '));
    try {
      const code = await main(
        ['import', 'software-engineer', '--app-id', '2002', '--key', stuckKey, '--machine', 'build-server', '--delete-key'],
        client(store),
        undefined,
        async () => ({
          id: 2002,
          name: 'Acme Software Engineer',
          slug: 'acme-software-engineer',
          client_id: 'Iv1.eng',
          permissions: { contents: 'write', pull_requests: 'write' },
        }),
        () => { throw new Error('EACCES: permission denied'); },
      );
      assert.equal(code, 0);
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
    assert.equal(existsSync(stuckKey), true);
    assert.match(warnErr.join('\n'), /saved in BotBadge's vault.*could not be deleted.*Delete it manually/i);
    assert.ok(!warnErr.join('\n').includes('PRIVATE KEY'));
    const savedRoles = await store.handle({ type: 'roles' }) as { agent: string }[];
    assert.ok(savedRoles.some(r => r.agent === 'software-engineer'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('botbadge import: rejects invalid inputs, bad keys, already-configured role, bad metadata, and permission violations', async () => {
  const dir = temp();
  try {
    const store = new Store(dir, Buffer.alloc(32, 7), mockApi(Date.now, []));
    const validKey = path.join(dir, 'valid.pem');
    writeFileSync(validKey, pem, { mode: 0o600 });
    const neverApp = async (): Promise<GitHubAppInfo> => assert.fail('must not call GitHub');

    // Missing or invalid role
    await assert.rejects(main(['import'], client(store), undefined, neverApp), /Usage: botbadge import/);
    await assert.rejects(main(['import', '--app-id', '123', '--key', validKey], client(store), undefined, neverApp), /Usage: botbadge import/);
    await assert.rejects(main(['import', 'unknown-role', '--app-id', '123', '--key', validKey], client(store), undefined, neverApp), /Unknown role 'unknown-role'/);
    await assert.rejects(main(['import', 'toString', '--app-id', '123', '--key', validKey], client(store), undefined, neverApp), /Unknown role/);

    // Invalid or missing --app-id
    await assert.rejects(main(['import', 'software-engineer', '--key', validKey], client(store), undefined, neverApp), /--app-id/);
    for (const badId of ['0', '-1', '1.5', 'abc', '0123', '9007199254740993']) {
      await assert.rejects(main(['import', 'software-engineer', '--app-id', badId, '--key', validKey], client(store), undefined, neverApp), /--app-id/, badId);
    }

    // Missing --key or unknown/duplicate options
    await assert.rejects(main(['import', 'software-engineer', '--app-id', '123'], client(store), undefined, neverApp), /--key/);
    await assert.rejects(main(['import', 'software-engineer', '--app-id', '123', '--key', validKey, '--bogus', '1'], client(store), undefined, neverApp), /Invalid option/);
    await assert.rejects(main(['import', 'software-engineer', '--app-id', '123', '--key', validKey, '--delete-key', '--delete-key'], client(store), undefined, neverApp), /Invalid option/);

    // Bad --key files: missing, directory, empty, oversized, invalid PEM, public key, non-RSA private key
    await assert.rejects(main(['import', 'software-engineer', '--app-id', '123', '--key', path.join(dir, 'missing.pem')], client(store), undefined, neverApp), /not found/i);
    const subDir = path.join(dir, 'subdir');
    mkdirSync(subDir);
    await assert.rejects(main(['import', 'software-engineer', '--app-id', '123', '--key', subDir], client(store), undefined, neverApp), /regular file/i);

    const emptyKey = path.join(dir, 'empty.pem');
    writeFileSync(emptyKey, '');
    await assert.rejects(main(['import', 'software-engineer', '--app-id', '123', '--key', emptyKey], client(store), undefined, neverApp), /empty/i);

    const hugeKey = path.join(dir, 'huge.pem');
    writeFileSync(hugeKey, 'x'.repeat(65 * 1024));
    await assert.rejects(main(['import', 'software-engineer', '--app-id', '123', '--key', hugeKey], client(store), undefined, neverApp), /too large/i);

    const bogusKey = path.join(dir, 'bogus.pem');
    const secretSentinel = 'SECRET-SENTINEL-NEVER-PRINT';
    writeFileSync(bogusKey, `-----BEGIN RSA PRIVATE KEY-----\n${secretSentinel}\n-----END RSA PRIVATE KEY-----\n`);
    await assert.rejects(
      main(['import', 'software-engineer', '--app-id', '123', '--key', bogusKey], client(store), undefined, neverApp),
      err => {
        assert.match((err as Error).message, /Invalid private key/i);
        assert.ok(!(err as Error).message.includes(secretSentinel), 'error must never leak key contents');
        return true;
      },
    );

    const edPair = generateKeyPairSync('ed25519');
    const edKey = path.join(dir, 'ed25519.pem');
    writeFileSync(edKey, edPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    await assert.rejects(main(['import', 'software-engineer', '--app-id', '123', '--key', edKey], client(store), undefined, neverApp), /RSA private key/i);

    const ecPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const ecKey = path.join(dir, 'ec.pem');
    writeFileSync(ecKey, ecPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    await assert.rejects(main(['import', 'software-engineer', '--app-id', '123', '--key', ecKey], client(store), undefined, neverApp), /RSA private key/i);

    const pubKeyFile = path.join(dir, 'pub.pem');
    writeFileSync(pubKeyFile, generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' }).toString());
    await assert.rejects(main(['import', 'software-engineer', '--app-id', '123', '--key', pubKeyFile], client(store), undefined, neverApp), /Invalid private key/i);

    // Already-configured role refuses BEFORE reading key file or calling GitHub
    await store.handle({
      type: 'add',
      agent: 'code-reviewer',
      machine: 'build-server',
      name: 'Acme Code Reviewer',
      manifest: { appId: 500, slug: 'acme-code-reviewer', clientId: 'Iv1.existing', pem },
    });
    await assert.rejects(
      main(['import', 'code-reviewer', '--app-id', '501', '--key', path.join(dir, 'does-not-exist.pem')], client(store), undefined, neverApp),
      /code-reviewer is already set up as "Acme Code Reviewer"\. Run botbadge remove code-reviewer first\./,
    );

    // Metadata validation failures
    const baseEng: GitHubAppInfo = {
      id: 3001,
      name: 'Acme Software Engineer',
      slug: 'acme-software-engineer',
      client_id: 'Iv1.eng',
      permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
    };

    // Mismatched app.id
    await assert.rejects(
      main(['import', 'software-engineer', '--app-id', '3001', '--key', validKey], client(store), undefined, async () => ({ ...baseEng, id: 9999 })),
      /does not match --app-id 3001/,
    );
    // Invalid app names
    for (const badName of ['', '   ', 'acme software engineer', 'Acme Bot', 'A' + 'a'.repeat(34)]) {
      await assert.rejects(
        main(['import', 'software-engineer', '--app-id', '3001', '--key', validKey], client(store), undefined, async () => ({ ...baseEng, name: badName, slug: slugFor(badName || 'x') })),
        /missing a valid name|capitalize|bot|34/,
        badName,
      );
    }
    // Mismatched slug
    await assert.rejects(
      main(['import', 'software-engineer', '--app-id', '3001', '--key', validKey], client(store), undefined, async () => ({ ...baseEng, slug: 'wrong-slug' })),
      /slug "wrong-slug" does not match expected slug "acme-software-engineer"/,
    );
    // Missing client_id
    for (const badClient of ['', '   ', undefined as unknown as string]) {
      await assert.rejects(
        main(['import', 'software-engineer', '--app-id', '3001', '--key', validKey], client(store), undefined, async () => ({ ...baseEng, client_id: badClient })),
        /missing client_id/,
      );
    }

    // Permission boundary failures
    // Missing permissions object
    await assert.rejects(
      main(['import', 'software-engineer', '--app-id', '3001', '--key', validKey], client(store), undefined, async () => ({ ...baseEng, permissions: undefined })),
      /missing permissions/,
    );
    // Missing required permission on release-engineer
    await assert.rejects(
      main(['import', 'release-engineer', '--app-id', '3002', '--key', validKey], client(store), undefined, async () => ({
        id: 3002,
        name: 'Acme Release Engineer',
        slug: 'acme-release-engineer',
        client_id: 'Iv1.rel',
        permissions: { contents: 'write', pull_requests: 'write', checks: 'read' },
      })),
      /statuses must be "read"/,
    );
    // Wrong level on required permission
    await assert.rejects(
      main(['import', 'software-engineer', '--app-id', '3001', '--key', validKey], client(store), undefined, async () => ({
        ...baseEng,
        permissions: { contents: 'read', pull_requests: 'write' },
      })),
      /contents must be "write" \(got "read"\)/,
    );
    // code-reviewer with contents: write
    await store.handle({ type: 'remove', agent: 'code-reviewer' });
    await assert.rejects(
      main(['import', 'code-reviewer', '--app-id', '3003', '--key', validKey], client(store), undefined, async () => ({
        id: 3003,
        name: 'Acme Code Reviewer',
        slug: 'acme-code-reviewer',
        client_id: 'Iv1.rev',
        permissions: { contents: 'write', pull_requests: 'write' },
      })),
      /contents is "write".*code-reviewer/,
    );
    // Dangerous elevated permissions (workflows: write, administration: write) refused for EVERY role
    for (const roleKey of Object.keys(ROLES)) {
      const name = appName('Acme', roleKey);
      const basePerms = { ...ROLES[roleKey].permissions, metadata: 'read' };
      for (const forbidden of ['workflows', 'administration'] as const) {
        await assert.rejects(
          main(['import', roleKey, '--app-id', '3004', '--key', validKey], client(store), undefined, async () => ({
            id: 3004,
            name,
            slug: slugFor(name),
            client_id: 'Iv1.elevated',
            permissions: { ...basePerms, [forbidden]: 'write' },
          })),
          new RegExp(`${forbidden}: "write" is forbidden`),
          `${roleKey} with ${forbidden}: write`,
        );
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
