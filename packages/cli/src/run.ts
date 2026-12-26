import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StoreClient } from './client.js';
import { validateRepo, type Token } from './store.js';
import { locations } from './paths.js';

export function repoFromRemote(remote: string): string {
  const match = remote.trim().match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+\/[^/]+?)(?:\.git)?\/?$/i);
  if (!match) throw new Error('Cannot resolve GitHub repo from origin; use --repo owner/name');
  return validateRepo(match[1]);
}
export function resolveRepo(repo?: string): string {
  if (repo) return validateRepo(repo);
  const result = spawnSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error('Cannot resolve GitHub repo from origin; use --repo owner/name');
  return repoFromRemote(result.stdout);
}
const shellQuote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
const helper = `!${shellQuote(process.execPath)} ${shellQuote(fileURLToPath(new URL('./index.js', import.meta.url)))} credential`;

// Client-side git hooks. BotBadge points git at its own hooks folder for the run; each hook first runs the repo's own
// hook of the same name (from the repo's core.hooksPath or .git/hooks), so repo hooks keep working unchanged.
const HOOKS = ['applypatch-msg', 'pre-applypatch', 'post-applypatch', 'pre-commit', 'pre-merge-commit', 'prepare-commit-msg',
  'commit-msg', 'post-commit', 'pre-rebase', 'post-checkout', 'post-merge', 'pre-push', 'post-rewrite', 'pre-auto-gc',
  'reference-transaction', 'post-index-change', 'sendemail-validate'];
// Ask git where the repo's own hooks live, with BotBadge's override switched off (no command-scope or global
// settings): git then applies the repo's core.hooksPath (local, worktree, includes, ~) or its default hooks folder,
// relative to the folder hooks run in.
const FIND_REPO_HOOKS = `orig=$(GIT_CONFIG_COUNT=0 GIT_CONFIG_GLOBAL=/dev/null git rev-parse --git-path hooks 2>/dev/null) || orig=""
`;
export type RequesterKind = 'human' | 'team' | 'system' | 'agent';
export type CostTier = 'local' | 'free' | 'sub' | 'paid';
export type ReviewVerdict = 'approved' | 'changes-requested' | 'commented';
export interface Provenance {
  engine?: string;
  model?: string;
  agent?: string;
  lane?: string;
  requestedBy?: string;
  requesterKind?: RequesterKind;
  task?: string;
  tier?: CostTier;
  reviewedBy?: string;
  reviewVerdict?: ReviewVerdict;
  requireProvenance?: boolean;
}

const REQUESTER_KINDS = new Set<RequesterKind>(['human', 'team', 'system', 'agent']);
const COST_TIERS = new Set<CostTier>(['local', 'free', 'sub', 'paid']);
const REVIEW_VERDICTS = new Set<ReviewVerdict>(['approved', 'changes-requested', 'commented']);

/** Plain one-word labels for the who-ran-it line (no newlines or shell surprises). */
const label = (value: string | undefined) => (value ?? '').replace(/[^A-Za-z0-9 ._-]/g, '').trim().slice(0, 40);
/** Clean provenance metadata allowing #, /, @, :, [ ] for task refs and bot handles (e.g. name[bot]). */
const cleanMeta = (value: string | undefined) => (value ?? '').replace(/[^A-Za-z0-9 ._@/#:\[\]-]/g, '').trim().slice(0, 64);

function asProvenance(value?: string | Provenance): Provenance {
  if (!value) return {};
  return typeof value === 'string' ? { engine: value } : value;
}

export function validateProvenance(input: Provenance): Provenance {
  const out: Provenance = {
    engine: label(input.engine) || undefined,
    model: cleanMeta(input.model) || undefined,
    agent: cleanMeta(input.agent) || undefined,
    lane: cleanMeta(input.lane) || undefined,
    requestedBy: cleanMeta(input.requestedBy) || undefined,
    task: cleanMeta(input.task) || undefined,
    reviewedBy: cleanMeta(input.reviewedBy) || undefined,
    requireProvenance: Boolean(input.requireProvenance),
  };
  const rawKind = (input.requesterKind ?? '').trim().toLowerCase();
  if (rawKind) {
    if (!REQUESTER_KINDS.has(rawKind as RequesterKind)) {
      throw new Error(`Invalid --requester-kind '${rawKind}'. Expected one of: human, team, system, agent`);
    }
    out.requesterKind = rawKind as RequesterKind;
  }
  const rawTier = (input.tier ?? '').trim().toLowerCase();
  if (rawTier) {
    if (!COST_TIERS.has(rawTier as CostTier)) {
      throw new Error(`Invalid --tier '${rawTier}'. Expected one of: local, free, sub, paid`);
    }
    out.tier = rawTier as CostTier;
  }
  const rawVerdict = (input.reviewVerdict ?? '').trim().toLowerCase();
  if (rawVerdict) {
    if (!REVIEW_VERDICTS.has(rawVerdict as ReviewVerdict)) {
      throw new Error(`Invalid --review-verdict '${rawVerdict}'. Expected one of: approved, changes-requested, commented`);
    }
    out.reviewVerdict = rawVerdict as ReviewVerdict;
  }
  if (out.requireProvenance && (!out.requestedBy || !out.requesterKind)) {
    throw new Error('Refusing to run: --require-provenance requires --requested-by and --requester-kind (human|team|system|agent)');
  }
  return out;
}

export function formatTrailers(role: string, ranOn: string, p: Provenance = {}): string[] {
  const v = validateProvenance(p);
  const lines = [
    `Bot-Role: ${label(role) || 'unknown'}`,
    `Ran-on: ${label(ranOn) || 'unknown'}`,
    `Engine: ${v.engine ?? 'not given'}`,
  ];
  if (v.model) lines.push(`Model: ${v.model}`);
  if (v.agent) lines.push(`Agent: ${v.agent}`);
  if (v.lane) lines.push(`Lane: ${v.lane}`);
  if (v.requestedBy) lines.push(`Requested-by: ${v.requestedBy}`);
  if (v.requesterKind) lines.push(`Requester-kind: ${v.requesterKind}`);
  if (v.task) lines.push(`Task: ${v.task}`);
  if (v.tier) lines.push(`Tier: ${v.tier}`);
  if (v.reviewedBy) lines.push(`Reviewed-by: ${v.reviewedBy}`);
  if (v.reviewVerdict) lines.push(`Review-verdict: ${v.reviewVerdict}`);
  return lines;
}

/**
 * The "who ran it" block: prepare-commit-msg (which still runs with --no-verify) adds
 * Bot-Role, Ran-on, Engine, and any supplied provenance trailers to every commit the bot makes.
 */
function writeHooks(dir: string): string {
  const hooks = path.join(dir, 'hooks');
  mkdirSync(hooks, { mode: 0o700 });
  for (const name of HOOKS) {
    const body = name === 'prepare-commit-msg'
      ? `${FIND_REPO_HOOKS}if [ -n "$orig" ] && [ -x "$orig/${name}" ]; then "$orig/${name}" "$@" || exit $?; fi
set -- "$1"
trailers_add() {
  git interpret-trailers --in-place --if-exists replace --if-missing add "$@" || exit $?
}
set -- --trailer "Bot-Role: \${BOTBADGE_AGENT:-unknown}" --trailer "Ran-on: \${BOTBADGE_RAN_ON:-unknown}" --trailer "Engine: \${BOTBADGE_ENGINE:-not given}"
[ -n "\${BOTBADGE_MODEL:-}" ] && set -- "$@" --trailer "Model: \${BOTBADGE_MODEL}"
[ -n "\${BOTBADGE_AGENT_NAME:-}" ] && set -- "$@" --trailer "Agent: \${BOTBADGE_AGENT_NAME}"
[ -n "\${BOTBADGE_LANE:-}" ] && set -- "$@" --trailer "Lane: \${BOTBADGE_LANE}"
[ -n "\${BOTBADGE_REQUESTED_BY:-}" ] && set -- "$@" --trailer "Requested-by: \${BOTBADGE_REQUESTED_BY}"
[ -n "\${BOTBADGE_REQUESTER_KIND:-}" ] && set -- "$@" --trailer "Requester-kind: \${BOTBADGE_REQUESTER_KIND}"
[ -n "\${BOTBADGE_TASK:-}" ] && set -- "$@" --trailer "Task: \${BOTBADGE_TASK}"
[ -n "\${BOTBADGE_TIER:-}" ] && set -- "$@" --trailer "Tier: \${BOTBADGE_TIER}"
[ -n "\${BOTBADGE_REVIEWED_BY:-}" ] && set -- "$@" --trailer "Reviewed-by: \${BOTBADGE_REVIEWED_BY}"
[ -n "\${BOTBADGE_REVIEW_VERDICT:-}" ] && set -- "$@" --trailer "Review-verdict: \${BOTBADGE_REVIEW_VERDICT}"
trailers_add "$@" "$MSG_FILE"
exit 0
`
      : `${FIND_REPO_HOOKS}if [ -n "$orig" ] && [ -x "$orig/${name}" ]; then exec "$orig/${name}" "$@"; fi
exit 0
`;
    const hookBody = name === 'prepare-commit-msg'
      ? `MSG_FILE="$1"\n${body}`
      : body;
    writeFileSync(path.join(hooks, name), `#!/bin/sh\n# BotBadge: run the repo's own ${name} hook${name === 'prepare-commit-msg' ? ', then add the who-ran-it provenance trailers' : ''}.\n${hookBody}`, { mode: 0o755 });
  }
  return hooks;
}

function provenanceFromEnv(inherited: NodeJS.ProcessEnv, explicit?: string | Provenance): Provenance {
  const p = asProvenance(explicit);
  return validateProvenance({
    engine: p.engine ?? inherited.BOTBADGE_ENGINE,
    model: p.model ?? inherited.BOTBADGE_MODEL,
    agent: p.agent ?? inherited.BOTBADGE_AGENT_NAME,
    lane: p.lane ?? inherited.BOTBADGE_LANE,
    requestedBy: p.requestedBy ?? inherited.BOTBADGE_REQUESTED_BY,
    requesterKind: (p.requesterKind ?? inherited.BOTBADGE_REQUESTER_KIND) as RequesterKind | undefined,
    task: p.task ?? inherited.BOTBADGE_TASK,
    tier: (p.tier ?? inherited.BOTBADGE_TIER) as CostTier | undefined,
    reviewedBy: p.reviewedBy ?? inherited.BOTBADGE_REVIEWED_BY,
    reviewVerdict: (p.reviewVerdict ?? inherited.BOTBADGE_REVIEW_VERDICT) as ReviewVerdict | undefined,
    requireProvenance: p.requireProvenance,
  });
}

export function botEnvironment(agent: string, repo: string, token: Token, dir: string, inherited = process.env, engineOrProvenance: string | Provenance | undefined = inherited.BOTBADGE_ENGINE): NodeJS.ProcessEnv {
  const env = { ...inherited };
  for (const key of Object.keys(env)) {
    if (/^(GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|SSH_AUTH_SOCK|GIT_CONFIG.*|GIT_SSH.*|GIT_ASKPASS|SSH_ASKPASS|GIT_TERMINAL_PROMPT|GH_HOST|GH_REPO|GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_NAMESPACE|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_CEILING_DIRECTORIES|GIT_DISCOVERY_ACROSS_FILESYSTEM)$/i.test(key)) delete env[key];
  }
  const prov = provenanceFromEnv(inherited, engineOrProvenance);
  const name = `${token.slug}[bot]`;
  const email = `${token.botUserId}+${name}@users.noreply.github.com`;
  const global = path.join(dir, 'gitconfig');
  const gh = path.join(dir, 'gh');
  mkdirSync(gh, { mode: 0o700 });
  const settings: [string, string][] = [
    ['user.name', name], ['user.email', email], ['credential.helper', ''], ['credential.helper', helper],
    ['url.https://github.com/.insteadOf', 'git@github.com:'], ['url.https://github.com/.insteadOf', 'ssh://git@github.com/'],
    ['core.askPass', ''], ['http.extraHeader', ''], ['core.hooksPath', writeHooks(dir)],
  ];
  writeFileSync(global, '', { mode: 0o600 });
  for (const [key, value] of settings) {
    const result = spawnSync('git', ['config', '--file', global, '--add', key, value], { env, stdio: 'ignore' });
    if (result.status !== 0) throw new Error('Could not configure isolated git credentials');
  }
  // Command-scope settings also override credential helpers and identities in repo-local config.
  settings.forEach(([key, value], index) => { env[`GIT_CONFIG_KEY_${index}`] = key; env[`GIT_CONFIG_VALUE_${index}`] = value; });
  Object.assign(env, { GIT_CONFIG_COUNT: String(settings.length), GH_TOKEN: token.token, GITHUB_TOKEN: token.token, GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1', GIT_SSH_COMMAND: 'false', GIT_TERMINAL_PROMPT: '0', GH_CONFIG_DIR: gh, GH_PROMPT_DISABLED: '1', BOTBADGE_AGENT: agent, BOTBADGE_REPO: repo, BOTBADGE_RAN_ON: label(os.hostname().split('.')[0]), BOTBADGE_ENGINE: prov.engine ?? '', GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email });
  const optEnv: [string, string | undefined][] = [
    ['BOTBADGE_MODEL', prov.model],
    ['BOTBADGE_AGENT_NAME', prov.agent],
    ['BOTBADGE_LANE', prov.lane],
    ['BOTBADGE_REQUESTED_BY', prov.requestedBy],
    ['BOTBADGE_REQUESTER_KIND', prov.requesterKind],
    ['BOTBADGE_TASK', prov.task],
    ['BOTBADGE_TIER', prov.tier],
    ['BOTBADGE_REVIEWED_BY', prov.reviewedBy],
    ['BOTBADGE_REVIEW_VERDICT', prov.reviewVerdict],
  ];
  for (const [k, v] of optEnv) {
    if (v) env[k] = v;
    else delete env[k];
  }
  return env;
}
/**
 * Refuse to run where the repo's own git config could still carry a human credential past the isolation:
 * URL-specific auth headers (http.<url>.extraHeader survives a plain http.extraHeader reset) or a remote URL
 * with a user/token embedded in it. Fail closed: the fix is to clean the repo config, never to run anyway.
 */
export function assertNoRepoCredentials(cwd = process.cwd()): void {
  // Read only the repo's own config (local, worktree and anything it includes): no inherited GIT_* overrides,
  // no system or global file. Any git failure other than "no match" refuses (fail closed).
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!/^GIT_/i.test(key)) env[key] = value;
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull, LC_ALL: 'C', LANGUAGE: 'C' });
  const git = (args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8', env });
  const inRepo = git(['rev-parse', '--git-dir']);
  if (inRepo.error) throw new Error('Refusing to run: could not run git to check this folder');
  if (inRepo.status !== 0) {
    if (inRepo.status === 128 && /^fatal: not a git repository\b/m.test(inRepo.stderr)) return; // confirmed not a repo: no repo config to check
    throw new Error('Refusing to run: could not check this folder\'s git repo');
  }
  const read = (pattern: string) => {
    const result = git(['config', '--includes', '--get-regexp', pattern]);
    if (result.error) throw new Error('Refusing to run: could not read this repo\'s git config');
    if (result.status === 0) return result.stdout;
    if (result.status === 1) return '';
    throw new Error('Refusing to run: could not read this repo\'s git config');
  };
  if (read('^http\\..*\\.extraheader$').trim()) throw new Error('Refusing to run: this repo sets an http.<url>.extraHeader (a credential could leak past the bot). Remove it from the repo\'s git config.');
  const urls = read('^(remote\\..*\\.(push)?url|url\\..*\\.(push)?insteadof)$');
  if (/:\/\/[^/\s]*@/.test(urls.replace(/ssh:\/\/git@/gi, ''))) throw new Error('Refusing to run: a remote URL in this repo has a user or token embedded in it. Use a plain https://github.com/owner/name URL.');
}
/** The activity log: one JSON line per run in ~/.botbadge/log.jsonl (0600). Local only, never sent anywhere. */
export interface LogEntry {
  time: string;
  role: string;
  repo: string;
  command: string;
  folder: string;
  result: string;
  seconds: number;
  engine?: string;
  model?: string;
  agent?: string;
  lane?: string;
  requestedBy?: string;
  requesterKind?: RequesterKind;
  task?: string;
  tier?: CostTier;
  reviewedBy?: string;
  reviewVerdict?: ReviewVerdict;
}

export interface VerifyResult {
  ok: boolean;
  rev: string;
  /** Local Git commit author attribution (not authenticated with GitHub). */
  author: string;
  /** Local Git commit committer attribution (not authenticated with GitHub). */
  committer: string;
  /** Clarifies that verifyCommit inspects local Git attribution rather than GitHub-authenticated identities. */
  attribution: 'local-git';
  trailers: Record<string, string>;
  allTrailers?: Record<string, string[]>;
  issues: string[];
}

/**
 * Inspect local Git commit attribution (author, committer, and trailers) for provenance
 * completeness and separation-of-duties conflicts. This reads local Git metadata only and
 * does not authenticate identities with GitHub.
 */
export function verifyCommit(rev = 'HEAD', cwd = process.cwd(), strict = false): VerifyResult {
  const result = spawnSync('git', ['log', '-1', '--format=%an%n%ae%n%cn%n%ce%n%B', rev], { cwd, encoding: 'utf8' });
  if (result.status !== 0) {
    return { ok: false, rev, author: '', committer: '', attribution: 'local-git', trailers: {}, issues: [`Cannot read commit '${rev}'`] };
  }
  const lines = result.stdout.split(/\r?\n/);
  const author = (lines[0] ?? '').trim();
  const authorEmail = (lines[1] ?? '').trim();
  const committer = (lines[2] ?? '').trim();
  const committerEmail = (lines[3] ?? '').trim();
  const body = lines.slice(4);
  const trailers: Record<string, string> = {};
  const allTrailers: Record<string, string[]> = {};
  const keys = [
    'Bot-Role',
    'Ran-on',
    'Engine',
    'Model',
    'Agent',
    'Lane',
    'Requested-by',
    'Requester-kind',
    'Task',
    'Tier',
    'Reviewed-by',
    'Review-verdict',
    'Co-authored-by',
  ];
  const keyMap = new Map(keys.map(k => [k.toLowerCase(), k]));
  for (const rawLine of body) {
    const m = rawLine.trim().match(/^([A-Za-z][A-Za-z-]+):\s*(.+)$/);
    if (!m) continue;
    const canon = keyMap.get(m[1].toLowerCase());
    if (!canon) continue;
    const value = m[2].trim();
    if (!value) continue;
    trailers[canon] = value;
    if (allTrailers[canon]) allTrailers[canon].push(value);
    else allTrailers[canon] = [value];
  }
  const issues: string[] = [];
  const normActor = (v: string) => v.trim().replace(/\[bot\]$/i, '').replace(/^@/, '').toLowerCase();
  const roleFrom = (v: string) => {
    const slug = normActor(v);
    for (const r of ['software-engineer', 'code-reviewer', 'release-engineer']) {
      if (slug === r || slug.endsWith(`-${r}`)) return r;
    }
    return '';
  };
  const extractEmailActor = (email: string): string => {
    const at = email.indexOf('@');
    if (at <= 0) return '';
    const local = email.slice(0, at).trim();
    const domain = email.slice(at + 1).trim().toLowerCase();
    if (domain === 'users.noreply.github.com') return local.replace(/^\d+\+/, '').trim();
    return local.toLowerCase().endsWith('[bot]') ? local : '';
  };
  const extractCoAuthorActors = (raw: string): string[] => {
    const out: string[] = [];
    const emailMatch = raw.match(/<([^>]+)>/);
    const namePart = (emailMatch ? raw.slice(0, emailMatch.index) : raw).trim();
    if (namePart) out.push(namePart);
    if (emailMatch) {
      const emailActor = extractEmailActor(emailMatch[1].trim());
      if (emailActor) out.push(emailActor);
    }
    return out;
  };
  const reviewedByList = allTrailers['Reviewed-by'] ?? [];
  if (reviewedByList.length > 0) {
    const actorSet = new Set<string>();
    const addActor = (v: string) => {
      const n = normActor(v);
      if (n) actorSet.add(n);
      const r = roleFrom(v);
      if (r) actorSet.add(r);
    };
    addActor(author);
    const authorEmailActor = extractEmailActor(authorEmail);
    if (authorEmailActor) addActor(authorEmailActor);
    addActor(committer);
    const committerEmailActor = extractEmailActor(committerEmail);
    if (committerEmailActor) addActor(committerEmailActor);
    for (const v of allTrailers['Bot-Role'] ?? []) addActor(v);
    for (const v of allTrailers['Agent'] ?? []) addActor(v);
    for (const rawCoAuthor of allTrailers['Co-authored-by'] ?? []) {
      for (const actor of extractCoAuthorActors(rawCoAuthor)) addActor(actor);
    }
    const seenReviewers = new Set<string>();
    for (const reviewerRaw of reviewedByList) {
      const reviewerNorm = normActor(reviewerRaw);
      const reviewerRole = roleFrom(reviewerRaw);
      if (actorSet.has(reviewerNorm) || (reviewerRole && actorSet.has(reviewerRole))) {
        const dedupKey = reviewerNorm || reviewerRaw.toLowerCase();
        if (!seenReviewers.has(dedupKey)) {
          seenReviewers.add(dedupKey);
          issues.push(
            `Separation-of-duties violation: local Git attribution (author, committer, or trailer) matches Reviewed-by (${reviewerRaw})`,
          );
        }
      }
    }
  }
  if (strict) {
    for (const req of ['Bot-Role', 'Ran-on', 'Engine', 'Requested-by', 'Requester-kind']) {
      if (!trailers[req]) issues.push(`Missing required trailer: ${req}`);
    }
  }
  return { ok: issues.length === 0, rev, author, committer, attribution: 'local-git', trailers, allTrailers, issues };
}

export interface AuditSummary {
  total: number;
  ok: number;
  refused: number;
  failed: number;
  byRole: Record<string, number>;
  byEngine: Record<string, number>;
  byModel: Record<string, number>;
  byRequesterKind: Record<string, number>;
  byTier: Record<string, number>;
}

export function summarizeAudit(entries: LogEntry[]): AuditSummary {
  const inc = (map: Record<string, number>, key?: string) => {
    const k = (key ?? '').trim() || 'unspecified';
    map[k] = (map[k] ?? 0) + 1;
  };
  const s: AuditSummary = { total: entries.length, ok: 0, refused: 0, failed: 0, byRole: {}, byEngine: {}, byModel: {}, byRequesterKind: {}, byTier: {} };
  for (const e of entries) {
    if (e.result === 'ok') s.ok += 1;
    else if (e.result.startsWith('refused')) s.refused += 1;
    else s.failed += 1;
    inc(s.byRole, e.role);
    inc(s.byEngine, e.engine);
    inc(s.byModel, e.model);
    inc(s.byRequesterKind, e.requesterKind);
    inc(s.byTier, e.tier);
  }
  return s;
}
export function writeLog(file: string, entry: LogEntry): void {
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 });
    chmodSync(file, 0o600);
  } catch { /* the log never stops a run */ }
}
export function readLog(file: string): LogEntry[] {
  try { return readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line) as LogEntry]; } catch { return []; } }); }
  catch { return []; }
}
const defaultLog = () => path.join(locations().data, 'log.jsonl');

export async function runBot(agent: string, repo: string, command: string[], ask: StoreClient, spawnChild = spawn, cwd = process.cwd(), logFile = defaultLog(), engineOrProvenance: string | Provenance | undefined = process.env.BOTBADGE_ENGINE): Promise<number> {
  if (!command.length) throw new Error('Expected a command after --');
  const started = Date.now();
  const rawProv = asProvenance(engineOrProvenance);
  const logMeta: Partial<LogEntry> = {};
  const fillMeta = (p: Provenance) => {
    if (p.engine) logMeta.engine = p.engine;
    if (p.model) logMeta.model = p.model;
    if (p.agent) logMeta.agent = p.agent;
    if (p.lane) logMeta.lane = p.lane;
    if (p.requestedBy) logMeta.requestedBy = p.requestedBy;
    if (p.requesterKind) logMeta.requesterKind = p.requesterKind;
    if (p.task) logMeta.task = p.task;
    if (p.tier) logMeta.tier = p.tier;
    if (p.reviewedBy) logMeta.reviewedBy = p.reviewedBy;
    if (p.reviewVerdict) logMeta.reviewVerdict = p.reviewVerdict;
  };
  const log = (result: string) => writeLog(logFile, { time: new Date(started).toISOString(), role: agent, repo, command: command.join(' ').slice(0, 200), folder: cwd, result, seconds: Math.round((Date.now() - started) / 1000), ...logMeta });
  let prov: Provenance;
  let token: Token;
  try {
    prov = provenanceFromEnv(process.env, rawProv);
    fillMeta(prov);
    assertNoRepoCredentials(cwd);
    token = await ask<Token>({ type: 'token', agent, repo });
  } catch (error) { log(`refused: ${(error as Error).message}`); throw error; }
  const dir = mkdtempSync(path.join(os.tmpdir(), 'botbadge-'));
  let result = 'did not start';
  try {
    const env = botEnvironment(agent, repo, token, dir, process.env, prov);
    const child = spawnChild(command[0], command.slice(1), { env, stdio: 'inherit', cwd });
    const refresh = setInterval(() => { void ask<Token>({ type: 'token', agent, repo }).catch(() => { console.error('Bot token refresh failed'); child.kill(); }); }, 50 * 60_000);
    const forward = (signal: NodeJS.Signals) => child.kill(signal);
    const onInt = () => forward('SIGINT');
    const onTerm = () => forward('SIGTERM');
    process.on('SIGINT', onInt); process.on('SIGTERM', onTerm);
    try {
      const code = await new Promise<number>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (exitCode, signal) => resolve(exitCode ?? (signal ? 128 + (os.constants.signals[signal] ?? 1) : 1)));
      });
      result = code === 0 ? 'ok' : `exit ${code}`;
      return code;
    } catch (error) { result = `failed: ${(error as Error).message}`; throw error; }
    finally { clearInterval(refresh); process.off('SIGINT', onInt); process.off('SIGTERM', onTerm); }
  } finally { rmSync(dir, { recursive: true, force: true }); log(result); }
}
export async function credential(action: string, input: string, env: NodeJS.ProcessEnv, ask: StoreClient): Promise<string> {
  if (action === 'store' || action === 'erase') return '';
  if (action !== 'get') throw new Error('Unknown credential operation');
  const fields = new Map(input.split(/\r?\n/).filter(line => line.includes('=')).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  if (fields.get('protocol') !== 'https' || fields.get('host') !== 'github.com' || !env.BOTBADGE_AGENT || !env.BOTBADGE_REPO) throw new Error('Credential request refused');
  const token = await ask<Token>({ type: 'token', agent: env.BOTBADGE_AGENT, repo: env.BOTBADGE_REPO });
  return `username=x-access-token\npassword=${token.token}\n\n`;
}
