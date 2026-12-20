#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { readFileSync, mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { askSigner, type SignerClient } from './client.js';
import { appName, normalize, role, ROLES } from './naming.js';
import { runManifestFlow } from './manifest.js';
import { locations } from './paths.js';
import { startSigner, type AgentInfo, type Token } from './signer.js';
import { botEnvironment, credential, resolveRepo, runBot } from './run.js';

function options(args: string[], allowed: string[]) {
  const result: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!allowed.includes(args[i]) || !args[i + 1] || args[i + 1].startsWith('--') || result[args[i]]) throw new Error(`Invalid option ${args[i]}`);
    result[args[i]] = args[i + 1];
  }
  return result;
}
function printAgent(agent: AgentInfo) {
  const access = Object.entries(agent.permissions ?? {}).map(([k, v]) => `${k}:${v}`).join(',');
  console.log(`${agent.name} | role=${agent.agent} | machine=${agent.machine} | app id=${agent.appId} | access=${access} | installs=${agent.installs.join(',') || 'none'}`);
}
function config(): { owner?: string; product?: string } {
  try { return JSON.parse(readFileSync(path.join(locations().data, 'config.json'), 'utf8')); } catch { return {}; }
}
function owner() {
  const value = process.env.BOTPLATE_OWNER ?? config().owner;
  if (!value) throw new Error('Configure owner with BOTPLATE_OWNER or ~/.botplate/config.json, or use --org');
  return value;
}
function productName() {
  const value = process.env.BOTPLATE_PRODUCT ?? config().product;
  if (!value) throw new Error('Name the product the bot works on with --product (e.g. --product Relay), BOTPLATE_PRODUCT or ~/.botplate/config.json');
  return value;
}
export async function main(args: string[], ask: SignerClient = askSigner, manifestFlow = runManifestFlow): Promise<number> {
  const [command, ...rest] = args;
  if (command === 'signer') { await startSigner(); return 0; }
  if (command === 'new') {
    const [agent, ...flags] = rest;
    if (!agent || agent.startsWith('--')) throw new Error(`Expected a role: ${Object.keys(ROLES).join(', ')}`);
    role(agent);
    const opts = options(flags, ['--product', '--machine', '--org', '--name']);
    const machine = normalize(opts['--machine'] ?? os.hostname().split('.')[0]);
    const namespace = opts['--org'] ?? owner();
    const name = appName(opts['--name'] ? '' : (opts['--product'] ?? productName()), agent, opts['--name']);
    const r = role(agent);
    const manifest = await manifestFlow({ owner: namespace, org: opts['--org'], name, description: `${r.title}: ${r.does}`, permissions: { ...r.permissions } });
    printAgent(await ask<AgentInfo>({ type: 'add', agent, machine, name, manifest }));
    return 0;
  }
  if (command === 'remove') {
    if (rest.length !== 1) throw new Error('Expected one agent name');
    await ask({ type: 'remove', agent: rest[0] }); return 0;
  }
  if (command === 'run') {
    const boundary = rest.indexOf('--');
    if (boundary < 1 || rest[0].startsWith('--')) throw new Error('Usage: botplate run <agent> [--repo owner/name] -- <cmd...>');
    const opts = options(rest.slice(1, boundary), ['--repo']);
    return runBot(rest[0], resolveRepo(opts['--repo']), rest.slice(boundary + 1), ask);
  }
  if (command === 'credential') {
    const action = rest[0] ?? 'get';
    const input = action === 'get' ? readFileSync(0, 'utf8') : '';
    process.stdout.write(await credential(action, input, process.env, ask)); return 0;
  }
  if (command === 'list' || command === 'doctor') {
    const agents = await ask<AgentInfo[]>({ type: 'list' });
    agents.forEach(printAgent);
    if (command === 'list') return 0;
    const opts = options(rest, ['--repo']);
    const repo = resolveRepo(opts['--repo']);
    if (!agents.length) { console.log('FAIL no registered agents'); return 1; }
    let failed = false;
    for (const agent of agents) {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'botplate-doctor-'));
      try {
        const token = await ask<Token>({ type: 'token', agent: agent.agent, repo });
        console.log(`PASS ${agent.name} test token`);
        const env = botEnvironment(agent.agent, repo, token, dir);
        const check = spawnSync('git', ['credential', 'fill'], { env, input: 'protocol=https\nhost=evil.invalid\n\n', encoding: 'utf8' });
        const ssh = spawnSync('git', ['ls-remote', 'ssh://git@127.0.0.1/botplate-doctor'], { env, encoding: 'utf8', timeout: 5000 });
        if (check.status === 0 || check.stdout.includes('password=') || ssh.status === 0 || env.SSH_AUTH_SOCK || env.GH_ENTERPRISE_TOKEN || env.GITHUB_ENTERPRISE_TOKEN) throw new Error('Credential isolation check failed');
        console.log(`PASS ${agent.name} blocked foreign credential and SSH access`);
      } catch { failed = true; console.log(`FAIL ${agent.name} token or credential isolation check`); }
      finally { rmSync(dir, { recursive: true, force: true }); }
    }
    return failed ? 1 : 0;
  }
  console.log([
    'Usage: botplate new <role> [--product P] [--org ORG] [--name "Display Name"] [--machine M]',
    '       botplate run <role> [--repo owner/name] -- <cmd...>',
    '       botplate credential | doctor [--repo owner/name] | list | remove <role> | signer',
    'Roles:',
    ...Object.entries(ROLES).map(([key, r]) => `  ${key.padEnd(18)} "<Product> ${r.title}": ${r.does}`),
    'Configure owner and product with BOTPLATE_OWNER / BOTPLATE_PRODUCT or ~/.botplate/config.json.',
  ].join('\n'));
  return command === '--help' || command === undefined ? 0 : 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(error => { console.error(`botplate: ${error.message}`); process.exitCode = 1; });
}
