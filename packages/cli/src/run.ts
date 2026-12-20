import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SignerClient } from './client.js';
import { validateRepo, type Token } from './signer.js';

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
export function botEnvironment(agent: string, repo: string, token: Token, dir: string, inherited = process.env): NodeJS.ProcessEnv {
  const env = { ...inherited };
  for (const key of Object.keys(env)) {
    if (/^(GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|SSH_AUTH_SOCK|GIT_CONFIG.*|GIT_SSH.*|GIT_ASKPASS|SSH_ASKPASS|GIT_TERMINAL_PROMPT|GH_HOST|GH_REPO|GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_NAMESPACE|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_CEILING_DIRECTORIES|GIT_DISCOVERY_ACROSS_FILESYSTEM)$/i.test(key)) delete env[key];
  }
  const name = `${token.slug}[bot]`;
  const email = `${token.botUserId}+${name}@users.noreply.github.com`;
  const global = path.join(dir, 'gitconfig');
  const gh = path.join(dir, 'gh');
  mkdirSync(gh, { mode: 0o700 });
  const settings: [string, string][] = [
    ['user.name', name], ['user.email', email], ['credential.helper', ''], ['credential.helper', helper],
    ['url.https://github.com/.insteadOf', 'git@github.com:'], ['url.https://github.com/.insteadOf', 'ssh://git@github.com/'],
    ['core.askPass', ''], ['http.extraHeader', ''],
  ];
  writeFileSync(global, '', { mode: 0o600 });
  for (const [key, value] of settings) {
    const result = spawnSync('git', ['config', '--file', global, '--add', key, value], { env, stdio: 'ignore' });
    if (result.status !== 0) throw new Error('Could not configure isolated git credentials');
  }
  // Command-scope settings also override credential helpers and identities in repo-local config.
  settings.forEach(([key, value], index) => { env[`GIT_CONFIG_KEY_${index}`] = key; env[`GIT_CONFIG_VALUE_${index}`] = value; });
  Object.assign(env, { GIT_CONFIG_COUNT: String(settings.length), GH_TOKEN: token.token, GITHUB_TOKEN: token.token, GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1', GIT_SSH_COMMAND: 'false', GIT_TERMINAL_PROMPT: '0', GH_CONFIG_DIR: gh, GH_PROMPT_DISABLED: '1', BOTPLATE_AGENT: agent, BOTPLATE_REPO: repo, GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email });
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
export async function runBot(agent: string, repo: string, command: string[], ask: SignerClient, spawnChild = spawn, cwd = process.cwd()): Promise<number> {
  if (!command.length) throw new Error('Expected a command after --');
  assertNoRepoCredentials(cwd);
  const token = await ask<Token>({ type: 'token', agent, repo });
  const dir = mkdtempSync(path.join(os.tmpdir(), 'botplate-'));
  try {
    const env = botEnvironment(agent, repo, token, dir);
    const child = spawnChild(command[0], command.slice(1), { env, stdio: 'inherit', cwd });
    const refresh = setInterval(() => { void ask<Token>({ type: 'token', agent, repo }).catch(() => { console.error('Bot token refresh failed'); child.kill(); }); }, 50 * 60_000);
    const forward = (signal: NodeJS.Signals) => child.kill(signal);
    const onInt = () => forward('SIGINT');
    const onTerm = () => forward('SIGTERM');
    process.on('SIGINT', onInt); process.on('SIGTERM', onTerm);
    try {
      return await new Promise<number>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => resolve(code ?? (signal ? 128 + (os.constants.signals[signal] ?? 1) : 1)));
      });
    } finally { clearInterval(refresh); process.off('SIGINT', onInt); process.off('SIGTERM', onTerm); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
export async function credential(action: string, input: string, env: NodeJS.ProcessEnv, ask: SignerClient): Promise<string> {
  if (action === 'store' || action === 'erase') return '';
  if (action !== 'get') throw new Error('Unknown credential operation');
  const fields = new Map(input.split(/\r?\n/).filter(line => line.includes('=')).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  if (fields.get('protocol') !== 'https' || fields.get('host') !== 'github.com' || !env.BOTPLATE_AGENT || !env.BOTPLATE_REPO) throw new Error('Credential request refused');
  const token = await ask<Token>({ type: 'token', agent: env.BOTPLATE_AGENT, repo: env.BOTPLATE_REPO });
  return `username=x-access-token\npassword=${token.token}\n\n`;
}
