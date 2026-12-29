#!/usr/bin/env node
// BotBadge: give each AI job its own named GitHub bot. Two commands matter: setup and run.
import { createPrivateKey, type KeyObject } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { readFileSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { localStore, type StoreClient } from './client.js';
import { generateBadge } from './badge.js';
import { formatDoctorReport, runDoctor } from './doctor.js';
import { appJwt, github, type GitHubAppInfo } from './github.js';
import { appName, checkName, normalize, role, ROLES, slugFor } from './naming.js';
import { runManifestFlow } from './manifest.js';
import { locations } from './paths.js';
import { fetchReport, formatCards } from './report.js';
import type { AgentInfo } from './store.js';
import { credential, formatTrailers, readLog, resolveRepo, runBot, summarizeAudit, verifyCommit, type CostTier, type Provenance, type RequesterKind, type ReviewVerdict } from './run.js';

function options(args: string[], allowed: string[], flags: string[] = []) {
  const result: Record<string, string> = {};
  const setFlags = new Set<string>();
  for (let i = 0; i < args.length; ) {
    const key = args[i];
    if (flags.includes(key)) {
      if (setFlags.has(key)) throw new Error(`Invalid option ${key}`);
      setFlags.add(key);
      i += 1;
      continue;
    }
    if (!allowed.includes(key) || !args[i + 1] || args[i + 1].startsWith('--') || result[key]) throw new Error(`Invalid option ${key}`);
    result[key] = args[i + 1];
    i += 2;
  }
  return { values: result, flags: setFlags };
}
const PROVENANCE_OPTS = ['--engine', '--model', '--agent', '--lane', '--requested-by', '--requester-kind', '--task', '--tier', '--reviewed-by', '--review-verdict'];
function parseProvenance(values: Record<string, string>, flags: Set<string>): Provenance {
  return {
    engine: values['--engine'] ?? process.env.BOTBADGE_ENGINE,
    model: values['--model'] ?? process.env.BOTBADGE_MODEL,
    agent: values['--agent'] ?? process.env.BOTBADGE_AGENT_NAME,
    lane: values['--lane'] ?? process.env.BOTBADGE_LANE,
    requestedBy: values['--requested-by'] ?? process.env.BOTBADGE_REQUESTED_BY,
    requesterKind: (values['--requester-kind'] ?? process.env.BOTBADGE_REQUESTER_KIND) as RequesterKind | undefined,
    task: values['--task'] ?? process.env.BOTBADGE_TASK,
    tier: (values['--tier'] ?? process.env.BOTBADGE_TIER) as CostTier | undefined,
    reviewedBy: values['--reviewed-by'] ?? process.env.BOTBADGE_REVIEWED_BY,
    reviewVerdict: (values['--review-verdict'] ?? process.env.BOTBADGE_REVIEW_VERDICT) as ReviewVerdict | undefined,
    requireProvenance: flags.has('--require-provenance'),
  };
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
const MAX_KEY_BYTES = 64 * 1024;
const FORBIDDEN_PERMISSIONS = ['workflows', 'administration'] as const;

function readRsaPrivateKey(keyPath: string): string {
  let stat;
  try {
    stat = statSync(keyPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new Error(code === 'ENOENT' ? `Private key file not found: ${keyPath}` : `Cannot read private key file "${keyPath}" (${code ?? 'stat failed'})`);
  }
  if (!stat.isFile()) throw new Error(`Private key path "${keyPath}" must be a regular file`);
  if (stat.size === 0) throw new Error(`Private key file "${keyPath}" is empty`);
  if (stat.size > MAX_KEY_BYTES) throw new Error(`Private key file "${keyPath}" is too large (max 64 KB)`);
  const raw = readFileSync(keyPath);
  if (raw.length === 0) throw new Error(`Private key file "${keyPath}" is empty`);
  if (raw.length > MAX_KEY_BYTES) throw new Error(`Private key file "${keyPath}" is too large (max 64 KB)`);
  const pem = raw.toString('utf8');
  let parsed: KeyObject;
  try {
    parsed = createPrivateKey(pem);
  } catch {
    throw new Error(`Invalid private key in "${keyPath}": expected an unencrypted PEM-encoded RSA private key`);
  }
  if (parsed.asymmetricKeyType !== 'rsa') {
    throw new Error(`Unsupported private key type "${parsed.asymmetricKeyType ?? 'unknown'}" in "${keyPath}": GitHub Apps require an RSA private key`);
  }
  return pem;
}

function validateImportedApp(roleKey: string, appId: number, app: GitHubAppInfo): { name: string; slug: string; clientId: string } {
  if (!app || typeof app !== 'object' || Array.isArray(app)) {
    throw new Error('GitHub returned an invalid app metadata response');
  }
  if (app.id !== appId) {
    throw new Error(`GitHub app id (${String(app.id)}) does not match --app-id ${appId}`);
  }
  if (typeof app.name !== 'string' || !app.name.trim()) {
    throw new Error('GitHub app metadata is missing a valid name');
  }
  checkName(app.name);
  const expectedSlug = slugFor(app.name);
  if (typeof app.slug !== 'string' || app.slug !== expectedSlug) {
    throw new Error(`GitHub app slug "${String(app.slug)}" does not match expected slug "${expectedSlug}" for "${app.name}"`);
  }
  if (typeof app.client_id !== 'string' || !app.client_id.trim()) {
    throw new Error('GitHub app metadata is missing client_id');
  }
  if (!app.permissions || typeof app.permissions !== 'object' || Array.isArray(app.permissions)) {
    throw new Error(`GitHub app "${app.name}" is missing permissions; cannot verify least-privilege bounds for ${roleKey}`);
  }
  const perms = app.permissions as Record<string, unknown>;
  const required = role(roleKey).permissions;
  const issues: string[] = [];
  for (const [perm, level] of Object.entries(required)) {
    const actual = Object.hasOwn(perms, perm) ? perms[perm] : undefined;
    if (actual !== level) {
      if (roleKey === 'code-reviewer' && perm === 'contents' && actual === 'write') {
        issues.push('contents is "write" (code-reviewer must have contents: "read" and cannot push)');
      } else {
        issues.push(`${perm} must be "${level}" (got ${typeof actual === 'string' ? `"${actual}"` : 'none'})`);
      }
    }
  }
  for (const forbidden of FORBIDDEN_PERMISSIONS) {
    const actual = Object.hasOwn(perms, forbidden) ? perms[forbidden] : undefined;
    if (actual === 'write' || actual === 'admin') {
      issues.push(`${forbidden}: "${actual}" is forbidden for BotBadge bots`);
    }
  }
  if (issues.length > 0) {
    throw new Error(`GitHub app "${app.name}" permissions do not match role ${roleKey}: ${issues.join('; ')}`);
  }
  return { name: app.name, slug: app.slug, clientId: app.client_id.trim() };
}

const USAGE = [
  'Usage: botbadge setup [--product P] [--org ORG] [--roles r1,r2] [--name "Display Name"] [--machine M]',
  '       botbadge import <role> --app-id <N> --key <file.pem> [--machine M] [--delete-key]',
  '       botbadge run <role> [--repo owner/name] [--engine NAME] [--model NAME] [--agent NAME]',
  '                    [--lane NAME] [--requested-by WHO] [--requester-kind human|team|system|agent]',
  '                    [--task REF] [--tier local|free|sub|paid] [--reviewed-by WHO]',
  '                    [--review-verdict approved|changes-requested|commented] [--require-provenance] -- <cmd...>',
  '       botbadge trailers <role> [--machine M] [provenance flags]',
  '       botbadge verify [rev] [--strict]   (checks local Git attribution and trailers; not GitHub-authenticated)',
  '       botbadge audit [--last N]',
  '       botbadge doctor [--json]',
  '       botbadge badge [role] [--style flat|for-the-badge] [--format md|html]',
  '       botbadge pause <role|all> | unpause <role|all>',
  '       botbadge log [--role R] [--last N]',
  '       botbadge report --repo owner/name [--days N]   (uses GH_TOKEN or GITHUB_TOKEN to read pull requests)',
  '       botbadge list | remove <role>',
  'Roles (setup makes all three unless --roles says otherwise):',
  ...Object.entries(ROLES).map(([key, r]) => `  ${key.padEnd(18)} "<Product> ${r.title}": ${r.does}`),
].join('\n');

export async function main(
  args: string[],
  ask: StoreClient = localStore,
  manifestFlow = runManifestFlow,
  appInfo: (jwt: string) => Promise<GitHubAppInfo> = github.app,
  unlinkKey: (filePath: string) => void = unlinkSync,
): Promise<number> {
  const [command, ...rest] = args;
  if (command === 'import') {
    if (!rest.length || rest[0].startsWith('--')) {
      throw new Error('Usage: botbadge import <role> --app-id <N> --key <file.pem> [--machine M] [--delete-key]');
    }
    const roleKey = rest[0];
    role(roleKey);
    const { values: opts, flags } = options(rest.slice(1), ['--app-id', '--key', '--machine'], ['--delete-key']);
    const rawAppId = opts['--app-id'];
    if (!rawAppId || !/^[1-9]\d*$/.test(rawAppId)) throw new Error('--app-id must be a positive integer');
    const appId = Number(rawAppId);
    if (!Number.isSafeInteger(appId) || String(appId) !== rawAppId) throw new Error('--app-id must be a positive safe integer');
    const keyPath = opts['--key'];
    if (!keyPath) throw new Error('Pass the GitHub App private key file with --key <file.pem>');
    const machine = normalize(opts['--machine'] ?? os.hostname().split('.')[0]);
    if (!machine) throw new Error('Invalid --machine value');
    const existing = new Map((await ask<{ agent: string; name: string }[]>({ type: 'roles' })).map(r => [r.agent, r.name]));
    const had = existing.get(roleKey);
    if (had !== undefined) {
      throw new Error(`${roleKey} is already set up as "${had}". Run botbadge remove ${roleKey} first.`);
    }
    const pem = readRsaPrivateKey(keyPath);
    const jwt = appJwt(appId, pem, Date.now());
    const verified = validateImportedApp(roleKey, appId, await appInfo(jwt));
    const saved = await ask<AgentInfo>({
      type: 'add',
      agent: roleKey,
      machine,
      name: verified.name,
      manifest: { appId, slug: verified.slug, clientId: verified.clientId, pem },
    });
    printAgent(saved);
    if (flags.has('--delete-key')) {
      try {
        unlinkKey(keyPath);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.error(`Warning: ${saved.name} is saved in BotBadge's vault, but "${keyPath}" could not be deleted (${detail}). Delete it manually.`);
      }
    } else {
      console.log(`Saved in BotBadge's vault. Delete the plaintext key file "${keyPath}" now that it is encrypted in BotBadge.`);
    }
    return 0;
  }
  if (command === 'setup') {
    const { values: opts } = options(rest, ['--product', '--machine', '--org', '--roles', '--name']);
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
    if (boundary < 1 || rest[0].startsWith('--')) throw new Error('Usage: botbadge run <role> [--repo owner/name] [provenance flags] -- <cmd...>');
    const { values: opts, flags } = options(rest.slice(1, boundary), ['--repo', ...PROVENANCE_OPTS], ['--require-provenance']);
    return runBot(rest[0], resolveRepo(opts['--repo']), rest.slice(boundary + 1), ask, undefined, undefined, undefined, parseProvenance(opts, flags));
  }
  if (command === 'trailers') {
    if (!rest.length || rest[0].startsWith('--')) throw new Error('Usage: botbadge trailers <role> [--machine M] [provenance flags]');
    role(rest[0]);
    const { values: opts, flags } = options(rest.slice(1), ['--machine', ...PROVENANCE_OPTS], ['--require-provenance']);
    const machine = opts['--machine'] ?? os.hostname().split('.')[0];
    console.log(formatTrailers(rest[0], machine, parseProvenance(opts, flags)).join('\n'));
    return 0;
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
  if (command === 'verify') {
    const rev = rest[0] && !rest[0].startsWith('--') ? rest[0] : 'HEAD';
    const flagArgs = rest[0] && !rest[0].startsWith('--') ? rest.slice(1) : rest;
    const { flags } = options(flagArgs, [], ['--strict']);
    const report = verifyCommit(rev, process.cwd(), flags.has('--strict'));
    console.log(JSON.stringify(report, null, 2));
    return report.ok ? 0 : 1;
  }
  if (command === 'audit') {
    const { values: opts } = options(rest, ['--last']);
    const all = readLog(path.join(locations().data, 'log.jsonl'));
    const entries = opts['--last'] ? (() => {
      const n = Number(opts['--last']);
      if (!Number.isInteger(n) || n < 1) throw new Error('--last needs a whole number');
      return all.slice(-n);
    })() : all;
    console.log(JSON.stringify(summarizeAudit(entries), null, 2));
    return 0;
  }
  if (command === 'doctor') {
    const { flags } = options(rest, [], ['--json']);
    const report = runDoctor();
    console.log(flags.has('--json') ? JSON.stringify(report, null, 2) : formatDoctorReport(report));
    return report.ok ? 0 : 1;
  }
  if (command === 'badge') {
    const roleArg = rest[0] && !rest[0].startsWith('--') ? rest[0] : undefined;
    const optArgs = roleArg ? rest.slice(1) : rest;
    const { values: opts } = options(optArgs, ['--style', '--format']);
    const badge = generateBadge(roleArg, opts['--style'], opts['--format']);
    console.log(badge.snippet);
    return 0;
  }
  if (command === 'log') {
    const { values: opts } = options(rest, ['--role', '--last']);
    const last = Number(opts['--last'] ?? 20);
    if (!Number.isInteger(last) || last < 1) throw new Error('--last needs a whole number');
    const entries = readLog(path.join(locations().data, 'log.jsonl')).filter(e => !opts['--role'] || e.role === opts['--role']).slice(-last);
    if (!entries.length) console.log('No bot activity logged yet.');
    for (const e of entries) {
      const meta = [
        e.engine ? `engine=${e.engine}` : '',
        e.model ? `model=${e.model}` : '',
        e.agent ? `agent=${e.agent}` : '',
        e.lane ? `lane=${e.lane}` : '',
        e.requestedBy ? `by=${e.requestedBy}${e.requesterKind ? `(${e.requesterKind})` : ''}` : (e.requesterKind ? `kind=${e.requesterKind}` : ''),
        e.task ? `task=${e.task}` : '',
        e.tier ? `tier=${e.tier}` : '',
      ].filter(Boolean).join(' ');
      console.log(`${new Date(e.time).toLocaleString()} | ${e.role} | ${e.repo} | ${e.result} | ${e.seconds}s${meta ? ' | ' + meta : ''} | ${e.command} | ${e.folder}`);
    }
    return 0;
  }
  if (command === 'report') {
    const { values: opts } = options(rest, ['--repo', '--days']);
    const days = Number(opts['--days'] ?? 30);
    if (!Number.isInteger(days) || days < 1) throw new Error('--days needs a whole number');
    const repo = resolveRepo(opts['--repo']);
    const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
    if (!token) throw new Error('Set GH_TOKEN or GITHUB_TOKEN to a token that can read pull requests on ' + repo);
    console.log(formatCards(await fetchReport({ repo, token, days }), days));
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
