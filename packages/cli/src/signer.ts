import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync, lstatSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { appJwt, github, type GitHubClient, type Permissions } from './github.js';
import { checkName, role as roleFor, slugFor } from './naming.js';
import { osKeychain, signerKey } from './keychain.js';
import { locations } from './paths.js';
import type { ManifestResult } from './manifest.js';
import { serveWindowsPipe } from './windows-pipe.js';

// agent = the role key (software-engineer, code-reviewer, release-engineer); permissions come from the role.
export interface AgentInfo { agent: string; machine: string; name: string; appId: number; slug: string; clientId: string; permissions: Permissions; installs: number[] }
interface Stored extends AgentInfo { encrypted: string }
export interface Token { token: string; expiresAt: number; slug: string; botUserId: number }
export type Request = { type: 'ping' | 'list' } | { type: 'add'; agent: string; machine: string; name: string; manifest: ManifestResult } | { type: 'remove'; agent: string } | { type: 'token'; agent: string; repo: string };
export function validateRepo(repo: string): string {
  if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repo) || repo.split('/').some(x => x === '.' || x === '..')) throw new Error('Expected GitHub repository owner/name');
  return repo.toLowerCase();
}
function publicInfo({ agent, machine, name, appId, slug, clientId, permissions, installs }: Stored): AgentInfo {
  return { agent, machine, name, appId, slug, clientId, permissions, installs };
}
export class Signer {
  private records: Stored[];
  private cache = new Map<string, Promise<Token>>();
  private file: string;
  constructor(data: string, private key: Buffer, private api: GitHubClient = github, private now = Date.now) {
    this.file = path.join(data, 'agents.json');
    try { this.records = JSON.parse(readFileSync(this.file, 'utf8')) as Stored[]; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; this.records = []; }
  }
  private save(records: Stored[]) {
    const temp = `${this.file}.${randomBytes(8).toString('hex')}`;
    writeFileSync(temp, JSON.stringify(records), { mode: 0o600, flag: 'wx' });
    renameSync(temp, this.file);
    this.records = records;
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
    switch (request.type) {
      case 'ping': return true;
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
        // Permissions are fixed by the role here, in the signer; a caller cannot ask for more.
        const permissions = { ...roleFor(agent).permissions };
        const record = { agent, machine, name, appId: manifest.appId, slug: manifest.slug, clientId: manifest.clientId, permissions, installs: [], encrypted: this.encrypt(manifest.pem) };
        this.save([...this.records, record]);
        return publicInfo(record);
      }
      case 'remove': {
        if (!this.records.some(r => r.agent === request.agent)) throw new Error('Unknown agent');
        this.save(this.records.filter(r => r.agent !== request.agent));
        for (const key of this.cache.keys()) if (key.startsWith(`${request.agent}\0`)) this.cache.delete(key);
        return true;
      }
      case 'token': return this.token(request.agent, validateRepo(request.repo));
      default: throw new Error('Unknown signer request');
    }
  }
  private async token(agent: string, repo: string): Promise<Token> {
    const record = this.records.find(r => r.agent === agent);
    if (!record) throw new Error('Unknown agent');
    const key = `${agent}\0${repo}`;
    const previous = this.cache.get(key);
    if (previous) {
      const token = await previous;
      if (token.expiresAt - this.now() > 600_000) return token;
      if (this.cache.get(key) !== previous) return this.token(agent, repo);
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
    const current = this.records.find(r => r.agent === record.agent && r.encrypted === record.encrypted);
    if (!current) throw new Error('Agent removed during mint');
    if (!current.installs.includes(installation)) this.save(this.records.map(r => r === current ? { ...r, installs: [...r.installs, installation] } : r));
    return { token: response.token, expiresAt, slug: record.slug, botUserId };
  }
}
async function responseLine(signer: Signer, line: string): Promise<string> {
  try { return JSON.stringify({ ok: true, result: await signer.handle(JSON.parse(line)) }); }
  catch { return JSON.stringify({ ok: false, error: 'Signer request failed (check agent registration and installation access)' }); }
}
export async function serve(signer: Signer, socket: string, windows = process.platform === 'win32'): Promise<net.Server> {
  const server = net.createServer(connection => {
    connection.setEncoding('utf8');
    connection.on('error', () => connection.destroy());
    let input = '';
    connection.on('data', async chunk => {
      input += chunk;
      if (input.length > 1024 * 1024) { connection.destroy(); return; }
      const newline = input.indexOf('\n');
      if (newline < 0) return;
      connection.pause();
      connection.end(await responseLine(signer, input.slice(0, newline)) + '\n');
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
  if (!windows) chmodSync(socket, 0o600);
  return server;
}
export async function startSigner() {
  const { data, run, socket } = locations();
  for (const dir of [data, run]) { mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700); }
  if (process.platform !== 'win32') {
    // Recover the socket left behind by an unclean signer shutdown. Never
    // replace a live listener or an unrelated filesystem entry.
    try {
      const previous = lstatSync(socket);
      if (!previous.isSocket() || previous.uid !== process.getuid?.()) throw new Error('Invalid signer socket');
      const listening = await new Promise<boolean>((resolve, reject) => {
        const probe = net.createConnection(socket);
        probe.once('connect', () => { probe.destroy(); resolve(true); });
        probe.once('error', error => {
          if (['ECONNREFUSED', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) resolve(false);
          else reject(error);
        });
      });
      if (listening) return;
      if (lstatSync(socket).ino === previous.ino) unlinkSync(socket);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  const key = signerKey(data, osKeychain(process.platform, data));
  const signer = new Signer(data, key);
  if (process.platform === 'win32') return serveWindowsPipe(socket, line => responseLine(signer, line));
  return serve(signer, socket);
}
