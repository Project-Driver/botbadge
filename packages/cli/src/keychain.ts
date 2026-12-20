import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, chmodSync } from 'node:fs';
import path from 'node:path';

export interface Keychain { load(): Buffer | undefined; save(key: Buffer): boolean }
export function osKeychain(platform = process.platform, data: string): Keychain {
  const run = (command: string, args: string[], input?: string) => {
    const result = spawnSync(command, args, { input, encoding: 'utf8', windowsHide: true });
    return result.status === 0 ? result.stdout.trim() : undefined;
  };
  const dpapiFile = path.join(data, 'key.dpapi');
  return {
    load() {
      let value: string | undefined;
      if (platform === 'darwin') value = run('security', ['find-generic-password', '-s', 'botbadge', '-a', 'encryption-key', '-w']);
      else if (platform === 'linux') value = run('secret-tool', ['lookup', 'service', 'botbadge', 'account', 'encryption-key']);
      else if (platform === 'win32') {
        let protectedKey: string;
        try { protectedKey = readFileSync(dpapiFile, 'utf8'); } catch { return undefined; }
        value = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Add-Type -AssemblyName System.Security; [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String([Console]::ReadLine()), $null, [Security.Cryptography.DataProtectionScope]::CurrentUser))'], protectedKey + '\n');
      }
      if (!value) return undefined;
      const key = Buffer.from(value, 'base64');
      if (key.length !== 32) throw new Error('Invalid BotBadge key in OS keychain');
      return key;
    },
    save(key) {
      const value = key.toString('base64');
      if (platform === 'darwin') return run('security', ['add-generic-password', '-s', 'botbadge', '-a', 'encryption-key', '-w', value, '-U']) !== undefined;
      if (platform === 'linux') return run('secret-tool', ['store', '--label=BotBadge', 'service', 'botbadge', 'account', 'encryption-key'], value) !== undefined;
      if (platform === 'win32') {
        const encrypted = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Add-Type -AssemblyName System.Security; [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Convert]::FromBase64String([Console]::ReadLine()), $null, [Security.Cryptography.DataProtectionScope]::CurrentUser))'], value + '\n');
        if (encrypted) { writeFileSync(dpapiFile, encrypted, { mode: 0o600 }); return true; }
      }
      return false;
    },
  };
}
export function encryptionKey(data: string, keychain: Keychain, warn = console.error, mustExist = false): Buffer {
  const file = path.join(data, 'key');
  try {
    const key = readFileSync(file);
    if (key.length !== 32) throw new Error('Invalid BotBadge key file');
    chmodSync(file, 0o600);
    warn('Warning: BotBadge uses a 0600 key file instead of the OS keychain');
    return key;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const existing = keychain.load();
  if (existing) return existing;
  if (mustExist) throw new Error('BotBadge cannot read its key from secure storage, and bots are already saved; refusing to make a new key. Unlock the keychain and try again.');
  const key = randomBytes(32);
  if (!keychain.save(key)) {
    writeFileSync(file, key, { mode: 0o600, flag: 'wx' }); // 'wx': a second setup racing this one fails instead of overwriting
    warn('Warning: OS keychain unavailable; BotBadge uses a 0600 key file');
  }
  // Re-read what was actually saved, so two first-time setups racing each other end up on the same key.
  return keychain.load() ?? readFileSync(file);
}
