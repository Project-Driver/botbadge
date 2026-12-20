import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { appName, slugFor, ROLES } from '../src/naming.js';
import { appJwt, github, type GitHubClient } from '../src/github.js';
import { signerKey } from '../src/keychain.js';
import { locations } from '../src/paths.js';
import { Signer, serve, type Token, type Request } from '../src/signer.js';
import { connect, type SignerClient } from '../src/client.js';
import { botEnvironment, credential, repoFromRemote, runBot } from '../src/run.js';
import { main } from '../src/index.js';

const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const registration = { type: 'add', agent: 'software-engineer', machine: 'build-server', name: 'Relay Software Engineer', manifest: { appId: 123, slug: 'relay-software-engineer', pem, clientId: 'client' } } as const;
const tokenRequest = { type: 'token', agent: 'software-engineer', repo: 'acme/web' } as const;
const engineerAccess = { contents: 'write', pull_requests: 'write' };
const fixtureToken: Token = { token: 'bot-token', expiresAt: Date.now() + 3600000, slug: registration.manifest.slug, botUserId: 456 };
const temp = () => mkdtempSync(path.join(os.tmpdir(), 'botplate-test-'));
const client = (signer: Signer): SignerClient => async <T>(request: Request) => await signer.handle(request) as T;
function mockApi(now: () => number, calls: unknown[][]): GitHubClient {
  return {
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
test('new passes the role name and role access to the stub and stores result', async () => {
  const dir = temp();
  try {
    const signer = new Signer(dir, Buffer.alloc(32), mockApi(Date.now, []));
    assert.equal(await main(['new', 'software-engineer', '--product', 'relay', '--org', 'pd', '--machine', 'build-server'], client(signer), async input => {
      assert.deepEqual(input, { owner: 'pd', org: 'pd', name: registration.name, description: 'Software Engineer: writes code, pushes branches and opens pull requests', permissions: engineerAccess });
      return registration.manifest;
    }), 0);
    const listed = (await signer.handle({ type: 'list' }) as {name: string; permissions: object}[])[0];
    assert.equal(listed.name, registration.name);
    assert.deepEqual(listed.permissions, engineerAccess);
    await assert.rejects(main(['new', 'fixer', '--product', 'Relay', '--org', 'pd'], client(signer), async () => assert.fail('no app for an unknown role')), /Unknown role/);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});
test('every role: app created asking for its access, token minted with exactly that access', async () => {
  for (const [key, r] of Object.entries(ROLES)) {
    const dir = temp(); const calls: unknown[][] = [];
    try {
      const signer = new Signer(dir, Buffer.alloc(32), mockApi(Date.now, calls));
      const name = appName('Relay', key);
      let asked: object | undefined;
      assert.equal(await main(['new', key, '--product', 'Relay', '--org', 'pd', '--machine', 'build-server'], client(signer), async input => {
        asked = input.permissions; return { ...registration.manifest, slug: slugFor(name) };
      }), 0);
      assert.deepEqual(asked, r.permissions);
      await signer.handle({ type: 'token', agent: key, repo: 'acme/web' });
      assert.deepEqual(calls.find(c => c[0] === 'token'), ['token', 12, 34, r.permissions]);
    } finally { rmSync(dir, {recursive: true, force: true}); }
  }
});
test('signer re-checks names and slugs, and ignores extra permission fields from callers', async () => {
  const dir = temp(); const calls: unknown[][] = [];
  try {
    const signer = new Signer(dir, Buffer.alloc(32), mockApi(Date.now, calls));
    for (const [name, slug] of [['pd-codex-build-server-bot', 'pd-codex-build-server-bot'], ['Relay Review Bot', 'relay-review-bot'], ['Relay Code Reviewer', 'relay-software-engineer']]) {
      await assert.rejects(signer.handle({ ...registration, agent: 'code-reviewer', name, manifest: { ...registration.manifest, slug } }), /capitalize|bot|slug/);
    }
    await signer.handle({ ...registration, agent: 'code-reviewer', name: 'Relay Code Reviewer', manifest: { ...registration.manifest, slug: 'relay-code-reviewer' }, permissions: { contents: 'write', administration: 'write' } } as never);
    await signer.handle({ type: 'token', agent: 'code-reviewer', repo: 'acme/web', permissions: { contents: 'write' } } as never);
    assert.deepEqual(calls.find(c => c[0] === 'token'), ['token', 12, 34, { contents: 'read', pull_requests: 'write' }]);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});
test('refuses to run in a repo whose own config could carry a human credential', async () => {
  const dir = temp();
  try {
    const git = (args: string[]) => assert.equal(spawnSync('git', args, { cwd: dir, encoding: 'utf8' }).status, 0);
    git(['init', '--quiet']);
    const ask: SignerClient = async <T>() => fixtureToken as T;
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
    const signer = new Signer(dir, Buffer.alloc(32), mockApi(() => time, calls), () => time);
    await signer.handle(registration);
    const first = await signer.handle(tokenRequest) as Token;
    assert.equal(first.botUserId, 456);
    assert.deepEqual(calls, [['installation','acme/web'], ['repo','acme/web',12], ['token',12,34,engineerAccess], ['user', registration.manifest.slug]]);
    time += 49 * 60000;
    assert.deepEqual(await signer.handle(tokenRequest), first);
    time += 60000;
    const refreshed = await signer.handle(tokenRequest) as Token;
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
test('signer unavailable or mint failure never spawns child with inherited human creds', async () => {
  const dir = temp();
  const previous = { ...process.env };
  writeFileSync(path.join(dir, 'hosts.yml'), 'github.com:\n  oauth_token: human\n');
  Object.assign(process.env, { GH_TOKEN: 'human', SSH_AUTH_SOCK: '/human/ssh', GH_CONFIG_DIR: dir });
  try {
    for (const message of ['signer down', 'mint failed']) {
      const ask: SignerClient = async () => { throw new Error(message); };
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
  const ask: SignerClient = async <T>() => fixtureToken as T;
  const code = await runBot('software-engineer','acme/web',[process.execPath,'-e','process.exit(process.env.GH_TOKEN === "bot-token" ? 17 : 1)'],ask);
  assert.equal(code,17);
});
test('credential helper checks exact host and protocol, store and erase are no-ops', async () => {
  let calls = 0; const ask: SignerClient = async <T>() => { calls++; return fixtureToken as T; };
  const env = { BOTPLATE_AGENT:'software-engineer', BOTPLATE_REPO:'acme/web' };
  assert.equal(await credential('get','protocol=https\nhost=github.com\n\n',env,ask),'username=x-access-token\npassword=bot-token\n\n');
  for (const [protocol,host] of [['https','gist.github.com'],['https','evil.com'],['http','github.com']]) await assert.rejects(credential('get',`protocol=${protocol}\nhost=${host}\n`,env,ask), /refused/);
  for (const action of ['store','erase']) assert.equal(await credential(action,'',env,ask),'');
  assert.equal(calls,1);
});
test('signer socket, every request excludes PEM, encrypted storage and remove', async () => {
  const dir = temp(); const run = path.join(dir,'run'); mkdirSync(run,{mode:0o700});
  const socket = path.join(run,'signer.sock');
  const signer = new Signer(dir, Buffer.alloc(32), mockApi(Date.now, []));
  const server = await serve(signer,socket);
  try {
    assert.equal(statSync(run).mode & 0o777,0o700); assert.equal(statSync(socket).mode & 0o777,0o600);
    for (const request of [{type:'ping'},registration,{type:'list'},tokenRequest,{type:'remove',agent:'software-engineer'}] as Request[]) {
      const response = await connect(socket,request);
      assert.ok(!JSON.stringify(response).includes('PRIVATE KEY'));
      if (request.type !== 'ping') assert.ok(!readFileSync(path.join(dir,'agents.json'),'utf8').includes('PRIVATE KEY'));
    }
    await assert.rejects(connect(socket, {type:'pem'} as never), /Signer request failed/);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); rmSync(dir,{recursive:true,force:true}); }
});
test('Linux and Windows paths and pipe name', () => {
  assert.deepEqual(locations('linux', {XDG_RUNTIME_DIR:'/run/user/1000'}, '/home/alex','alex'), {data:'/home/alex/.botplate',run:'/run/user/1000/botplate',socket:'/run/user/1000/botplate/signer.sock'});
  assert.equal(locations('linux', {}, '/home/alex','alex').socket,'/home/alex/.botplate/run/signer.sock');
  assert.deepEqual(locations('win32',{},'C:\\Users\\Alex','alex'),{data:'C:\\Users\\Alex\\.botplate',run:'C:\\Users\\Alex\\.botplate\\run',socket:'\\\\.\\pipe\\botplate-alex'});
});
test('keychain interface and fallback key file warning and permissions', () => {
  const dir = temp(); const warnings: string[] = []; const warn = (value:string) => warnings.push(value);
  try {
    const key = Buffer.alloc(32,7);
    assert.deepEqual(signerKey(dir,{load:()=>key,save:()=>assert.fail()},warn),key);
    const fallback = {load:()=>undefined,save:()=>false};
    const generated = signerKey(dir,fallback,warn);
    assert.equal(statSync(path.join(dir,'key')).mode & 0o777,0o600);
    assert.deepEqual(signerKey(dir,fallback,warn),generated); assert.equal(warnings.length,2);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('GitHub remote parsing supports HTTPS and both SSH forms', () => {
  for (const remote of ['https://github.com/Acme/Web.git','git@github.com:Acme/Web.git','ssh://git@github.com/Acme/Web.git']) assert.equal(repoFromRemote(remote),'acme/web');
  assert.throws(()=>repoFromRemote('https://evil.com/Acme/Web'),/Cannot resolve/);
});
