#!/usr/bin/env node
// BotBadge: give each AI job its own named GitHub bot. Two commands matter: setup and run.
import os from 'node:os';
import path from 'node:path';
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { localStore, type StoreClient } from './client.js';
import { appName, normalize, role, ROLES } from './naming.js';
import { runManifestFlow } from './manifest.js';
import { locations } from './paths.js';
import type { AgentInfo } from './store.js';
import { credential, readLog, resolveRepo, runBot } from './run.js';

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
  console.log(`${agent.name}${agent.paused ? ' (PAUSED)' : ''} | role=${agent.agent} | machine=${agent.machine} | app id=${agent.appId} | access=${access} | installs=${agent.installs.join(',') || 'none'}`);
}
function config(): { owner?: string; product?: string } {
  try { return JSON.parse(readFileSync(path.join(locations().data, 'config.json'), 'utf8')); } catch { return {}; }
}
function owner() {
  const value = process.env.BOTBADGE_OWNER ?? config().owner;
  if (!value) throw new Error('Say whose GitHub account the bots belong to with --org, BOTBADGE_OWNER or ~/.botbadge/config.json');
  return value;
}
function productName() {
  const value = process.env.BOTBADGE_PRODUCT ?? config().product;
  if (!value) throw new Error('Name the product the bots work on with --product (e.g. --product Relay), BOTBADGE_PRODUCT or ~/.botbadge/config.json');
  return value;
}
const USAGE = [
  'Usage: botbadge setup [--product P] [--org ORG] [--roles r1,r2] [--name "Display Name"] [--machine M]',
  '       botbadge run <role> [--repo owner/name] [--engine NAME] -- <cmd...>',
  '       botbadge pause <role|all> | unpause <role|all>',
  '       botbadge log [--role R] [--last N]',
  '       botbadge list | remove <role>',
  'Roles (setup makes all three unless --roles says otherwise):',
  ...Object.entries(ROLES).map(([key, r]) => `  ${key.padEnd(18)} "<Product> ${r.title}": ${r.does}`),
].join('\n');

export async function main(args: string[], ask: StoreClient = localStore, manifestFlow = runManifestFlow): Promise<number> {
  const [command, ...rest] = args;
  if (command === 'setup') {
    const opts = options(rest, ['--product', '--machine', '--org', '--roles', '--name']);
    const roles = (opts['--roles'] ?? Object.keys(ROLES).join(',')).split(',').map(r => r.trim()).filter(Boolean);
    roles.forEach(role);
    if (!roles.length) throw new Error(`--roles is empty. Roles: ${Object.keys(ROLES).join(', ')}`);
    if (new Set(roles).size !== roles.length) throw new Error('--roles lists a role twice');
    if (opts['--name'] && roles.length !== 1) throw new Error('--name names one bot; use it with --roles <one role>');
    const machine = normalize(opts['--machine'] ?? os.hostname().split('.')[0]);
    const namespace = opts['--org'] ?? owner();
    const product = opts['--name'] ? '' : (opts['--product'] ?? productName());
    const names = new Map(roles.map(key => [key, appName(product, key, opts['--name'])])); // check every name before any GitHub step
    // Re-running setup after a partial run only makes the bots that are still missing.
    const existing = new Map((await ask<{ agent: string; name: string }[]>({ type: 'roles' })).map(r => [r.agent, r.name]));
    for (const key of roles) {
      const had = existing.get(key);
      if (had !== undefined && had !== names.get(key)) throw new Error(`${key} is already set up as "${had}". Run botbadge remove ${key} first to rename it.`);
    }
    for (const key of roles) {
      if (existing.has(key)) { console.log(`${key}: already set up as "${existing.get(key)}"`); continue; }
      const r = role(key);
      const name = names.get(key)!;
      const manifest = await manifestFlow({ owner: namespace, org: opts['--org'], name, description: `${r.title}: ${r.does}`, permissions: { ...r.permissions } });
      printAgent(await ask<AgentInfo>({ type: 'add', agent: key, machine, name, manifest }));
    }
    return 0;
  }
  if (command === 'run') {
    const boundary = rest.indexOf('--');
    if (boundary < 1 || rest[0].startsWith('--')) throw new Error('Usage: botbadge run <role> [--repo owner/name] -- <cmd...>');
    const opts = options(rest.slice(1, boundary), ['--repo', '--engine']);
    return runBot(rest[0], resolveRepo(opts['--repo']), rest.slice(boundary + 1), ask, undefined, undefined, undefined, opts['--engine'] ?? process.env.BOTBADGE_ENGINE);
  }
  if (command === 'pause' || command === 'unpause') {
    if (rest.length !== 1) throw new Error(`Usage: botbadge ${command} <role|all>`);
    const saved = (await ask<{ agent: string; name: string }[]>({ type: 'roles' }));
    const targets = rest[0] === 'all' ? saved : saved.filter(r => r.agent === rest[0]);
    if (!targets.length) throw new Error(rest[0] === 'all' ? 'No bots are set up' : `Unknown role '${rest[0]}'`);
    for (const t of targets) {
      await ask({ type: 'pause', agent: t.agent, paused: command === 'pause' });
      console.log(`${t.name}: ${command === 'pause' ? 'paused. It gets no new access until you run botbadge unpause ' + t.agent : 'working again'}`);
    }
    if (command === 'pause') console.log('Access it already has ends within the hour. To stop it on GitHub right away too, open the bot under Settings > GitHub Apps (Installed GitHub Apps) for the account or organization and click Suspend.');
    return 0;
  }
  if (command === 'log') {
    const opts = options(rest, ['--role', '--last']);
    const last = Number(opts['--last'] ?? 20);
    if (!Number.isInteger(last) || last < 1) throw new Error('--last needs a whole number');
    const entries = readLog(path.join(locations().data, 'log.jsonl')).filter(e => !opts['--role'] || e.role === opts['--role']).slice(-last);
    if (!entries.length) console.log('No bot activity logged yet.');
    for (const e of entries) console.log(`${new Date(e.time).toLocaleString()} | ${e.role} | ${e.repo} | ${e.result} | ${e.seconds}s | ${e.command} | ${e.folder}`);
    return 0;
  }
  if (command === 'list') { (await ask<AgentInfo[]>({ type: 'list' })).forEach(printAgent); return 0; }
  if (command === 'remove') {
    if (rest.length !== 1) throw new Error('Expected one role');
    await ask({ type: 'remove', agent: rest[0] }); return 0;
  }
  // Internal: git calls this as its credential helper inside `botbadge run`.
  if (command === 'credential') {
    const action = rest[0] ?? 'get';
    const input = action === 'get' ? readFileSync(0, 'utf8') : '';
    process.stdout.write(await credential(action, input, process.env, ask)); return 0;
  }
  console.log(USAGE);
  return command === '--help' || command === undefined ? 0 : 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(error => { console.error(`botbadge: ${error.message}`); process.exitCode = 1; });
}
