import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { appJwt, github, type GitHubClient, type Permissions } from './github.js';
import { checkName, role as roleFor, slugFor } from './naming.js';
import { osKeychain, encryptionKey } from './keychain.js';
import { locations } from './paths.js';
import type { ManifestResult } from './manifest.js';

// agent = the role key (software-engineer, code-reviewer, release-engineer); permissions come from the role.
export interface AgentInfo { agent: string; machine: string; name: string; appId: number; slug: string; clientId: string; permissions: Permissions; installs: number[]; paused?: boolean }
interface Stored extends AgentInfo { encrypted: string }
export interface Token { token: string; expiresAt: number; slug: string; botUserId: number }
export type Request = { type: 'list' | 'roles' } |{ type: 'add'; agent: string; machine: string; name: string; manifest: ManifestResult } | { type: 'remove'; agent: string } | { type: 'pause'; agent: string; paused: boolean } | { type: 'token'; agent: string; repo: string };
export function validateRepo(repo: string): string {
  if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repo) || repo.split('/').some(x => x === '.' || x === '..')) throw new Error('Expected GitHub repository owner/name');
  return repo.toLowerCase();
}
function publicInfo({ agent, machine, name, appId, slug, clientId, permissions, installs, paused }: Stored): AgentInfo {
  return { agent, machine, name, appId, slug, clientId, permissions, installs, paused: paused === true };
}
/**
 * One lock for every change to ~/.botbadge (saved bots and the first-time key). Only its owner ever removes it; a
 * lock left by a crashed process is reported, never deleted automatically, so two processes can't both "clean it up".
 */
export function withLock<T>(dir: string, fn: () => T, waitMs = 10_000): T {
  const lock = path.join(dir, 'botbadge.lock');
  const mine = `${process.pid} ${randomBytes(8).toString('hex')}`;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  for (const start = Date.now(); ;) {
    try { writeFileSync(lock, mine, { flag: 'wx', mode: 0o600 }); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const holder = Number(String((() => { try { return readFileSync(lock, 'utf8'); } catch { return ''; } })()).split(' ')[0]);
      let alive = true;
      if (holder > 0) { try { process.kill(holder, 0); } catch (e) { alive = (e as NodeJS.ErrnoException).code === 'EPERM'; } }
      if (!alive) throw new Error(`A BotBadge process stopped while saving (${lock} is left over). If nothing else is running BotBadge, delete that file and try again.`);
      if (Date.now() - start > waitMs) throw new Error('BotBadge is busy saving; try again in a moment');
      Atomics.wait(sleeper, 0, 0, 50);
    }
  }
  try { return fn(); }
  finally { try { if (readFileSync(lock, 'utf8') === mine) unlinkSync(lock); } catch { /* already gone */ } }
}
/** The badge store: each bot's GitHub App key, encrypted at rest, used in-process to mint short-lived tokens. */
export class Store {
  private records: Stored[];
  private cache = new Map<string, Promise<Token>>();
  private file: string;
  // savedKey: reads the key as stored right now (never makes one); checked under the lock before saving a bot.
  constructor(data: string, private key: Buffer, private api: GitHubClient = github, private now = Date.now, private savedKey?: () => Buffer | undefined) {
    this.file = path.join(data, 'agents.json');
    this.records = this.load();
  }
  /** Always read the file fresh: several BotBadge processes (runs, git credential calls, setup) share it. */
  private load(): Stored[] {
    try { return JSON.parse(readFileSync(this.file, 'utf8')) as Stored[]; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return []; }
  }
  /** Change the stored records under a lock, starting from what is on disk now (never from an old copy). */
  private async change(update: (records: Stored[]) => Stored[]): Promise<void> {
    withLock(path.dirname(this.file), () => {
      const records = update(this.load());
      const temp = `${this.file}.${randomBytes(8).toString('hex')}`;
      writeFileSync(temp, JSON.stringify(records), { mode: 0o600, flag: 'wx' });
      renameSync(temp, this.file);
      this.records = records;
    });
  }
  private encrypt(pem: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(pem, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
  }
  private decrypt(record: Stored) {
    const value = Buffer.from(record.encrypted, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', this.key, value.subarray(0, 12));
    decipher.setAuthTag(value.subarray(12, 28));
    return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString('utf8');
  }
  async handle(request: Request): Promise<unknown> {
    this.records = this.load(); // a removed role stops working at once, even inside a long run
    switch (request.type) {
      case 'roles': return this.records.map(r => ({ agent: r.agent, name: r.name }));
      case 'list': return Promise.all(this.records.map(async record => {
        const installs = await this.api.installations(appJwt(record.appId, this.decrypt(record), this.now()));
        return { ...publicInfo(record), installs };
      }));
      case 'add': {
        const { agent, machine, name, manifest } = request;
        if (this.records.some(r => r.agent === agent)) throw new Error('Agent already exists');
        if (!agent || !machine || !name || !manifest?.pem || !Number.isSafeInteger(manifest.appId) || !/^[a-z0-9-]+$/.test(manifest.slug)) throw new Error('Invalid agent registration');
        // The naming rules hold here too, not only in the CLI, and the slug must be the one GitHub derives from the name.
        checkName(name);
        if (manifest.slug !== slugFor(name)) throw new Error('App slug does not match its name');
        // Permissions are fixed by the role here; a caller cannot ask for more.
        const permissions = { ...roleFor(agent).permissions };
        const record = { agent, machine, name, appId: manifest.appId, slug: manifest.slug, clientId: manifest.clientId, permissions, installs: [], encrypted: this.encrypt(manifest.pem) };
        await this.change(records => {
          if (records.some(r => r.agent === agent)) throw new Error('Agent already exists');
          if (this.savedKey) {
            const current = this.savedKey();
            if (!current || !current.equals(this.key)) throw new Error("BotBadge's key changed while this setup was running (another setup?). Run botbadge setup again.");
          }
          return [...records, record];
        });
        return publicInfo(record);
      }
      case 'pause': {
        // The pause switch: a paused bot gets no new access at all until unpaused (checked on every token request).
        await this.change(records => {
          if (!records.some(r => r.agent === request.agent)) throw new Error('Unknown agent');
          return records.map(r => r.agent === request.agent ? { ...r, paused: request.paused === true } : r);
        });
        this.cache.clear();
        return true;
      }
      case 'remove': {
        await this.change(records => {
          if (!records.some(r => r.agent === request.agent)) throw new Error('Unknown agent');
          return records.filter(r => r.agent !== request.agent);
        });
        for (const key of this.cache.keys()) if (key.startsWith(`${request.agent}\0`)) this.cache.delete(key);
        return true;
      }
      case 'token': return this.token(request.agent, validateRepo(request.repo));
      default: throw new Error('Unknown request');
    }
  }
  /** Check the saved state again after getting a token, so a pause or removal made meanwhile still wins. */
  private async token(agent: string, repo: string): Promise<Token> {
    const token = await this.tokenFor(agent, repo);
    const latest = this.load().find(r => r.agent === agent);
    if (!latest) throw new Error('Unknown agent');
    if (latest.paused) throw new Error(`${latest.name} is paused. Run botbadge unpause ${agent} to let it work again.`);
    return token;
  }
  private async tokenFor(agent: string, repo: string): Promise<Token> {
    const record = this.records.find(r => r.agent === agent);
    if (!record) throw new Error('Unknown agent');
    if (record.paused) throw new Error(`${record.name} is paused. Run botbadge unpause ${agent} to let it work again.`);
    // Cached tokens belong to this exact registration: a removed or re-registered role never reuses an old token.
    const key = `${agent}\0${repo}\0${record.appId}\0${record.encrypted.slice(0, 24)}`;
    const previous = this.cache.get(key);
    if (previous) {
      const token = await previous;
      if (token.expiresAt - this.now() > 600_000) return token;
      if (this.cache.get(key) !== previous) return this.tokenFor(agent, repo);
    }
    const pending = this.mint(record, repo);
    this.cache.set(key, pending);
    try { return await pending; }
    catch { if (this.cache.get(key) === pending) this.cache.delete(key); throw new Error('Could not mint bot installation token'); }
  }
  private async mint(record: Stored, repo: string): Promise<Token> {
    const jwt = appJwt(record.appId, this.decrypt(record), this.now());
    const installation = await this.api.installation(repo, jwt);
    const repositoryId = await this.api.repositoryId(repo, jwt, installation);
    if (!Number.isSafeInteger(installation) || installation <= 0 || !Number.isSafeInteger(repositoryId) || repositoryId <= 0) throw new Error('Invalid GitHub identifiers');
    const response = await this.api.token(installation, repositoryId, roleFor(record.agent).permissions, jwt);
    const botUserId = await this.api.botUserId(record.slug, response.token);
    const expiresAt = Date.parse(response.expires_at);
    if (!response.token || !Number.isSafeInteger(botUserId) || botUserId <= 0 || !Number.isFinite(expiresAt) || expiresAt <= this.now() + 600_000) throw new Error('Invalid installation token response');
    // Minting never writes the store (installs are read live by `list`), so runs and git calls cannot clobber it.
    if (!this.load().some(r => r.agent === record.agent && r.encrypted === record.encrypted)) throw new Error('Agent removed during mint');
    return { token: response.token, expiresAt, slug: record.slug, botUserId };
  }
}
/** Open this user's store: ~/.botbadge (0700), encryption key from the OS keychain (0600 file fallback). */
export function openStore(): Store {
  const { data } = locations();
  mkdirSync(data, { recursive: true, mode: 0o700 });
  chmodSync(data, 0o700);
  const keychain = osKeychain(process.platform, data);
  const key = withLock(data, () => {
    // If bots are already saved, never make a new key: a passing secure-storage hiccup must not lock them out.
    let saved = false;
    try { saved = (JSON.parse(readFileSync(path.join(data, 'agents.json'), 'utf8')) as unknown[]).length > 0; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    return encryptionKey(data, keychain, console.error, saved);
  });
  const savedKey = () => {
    try { const k = readFileSync(path.join(data, 'key')); return k.length === 32 ? k : undefined; }
    catch { return keychain.load(); }
  };
  return new Store(data, key, github, Date.now, savedKey);
}
