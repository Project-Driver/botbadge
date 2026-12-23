import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { osKeychain } from './keychain.js';
import { ROLES } from './naming.js';
import { locations } from './paths.js';
import { assertNoRepoCredentials } from './run.js';

export type CheckStatus = 'pass' | 'warn' | 'fail';

export interface DoctorCheck {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
  fix?: string;
}

export interface DoctorRoleSummary {
  role: string;
  name: string;
  slug: string;
  appId: number;
  machine: string;
  paused: boolean;
  hasEncryptedKey: boolean;
}

export interface DoctorReport {
  ok: boolean;
  summary: { pass: number; warn: number; fail: number };
  dataDir: string;
  checks: DoctorCheck[];
  roles: DoctorRoleSummary[];
}

export interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export interface DoctorOptions {
  cwd?: string;
  dataDir?: string;
  nodeVersion?: string;
  platform?: NodeJS.Platform;
  runCommand?: (command: string, args: string[], cwd?: string, env?: NodeJS.ProcessEnv) => CommandResult;
  checkKeychain?: (hasSavedRoles: boolean) => 'present' | 'missing' | 'unavailable' | 'invalid';
}

interface RawAgentRecord {
  agent?: unknown;
  name?: unknown;
  slug?: unknown;
  appId?: unknown;
  machine?: unknown;
  paused?: unknown;
  encrypted?: unknown;
}

function defaultRunCommand(command: string, args: string[], cwd?: string, env?: NodeJS.ProcessEnv): CommandResult {
  const res = spawnSync(command, args, { cwd, env, encoding: 'utf8', windowsHide: true });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', error: res.error };
}

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^GIT_/i.test(key)) env[key] = value;
  }
  return { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_COUNT: '0', LC_ALL: 'C', LANGUAGE: 'C' };
}

function defaultCheckKeychain(platform: NodeJS.Platform, dataDir: string, run: NonNullable<DoctorOptions['runCommand']>, hasSavedRoles: boolean): 'present' | 'missing' | 'unavailable' | 'invalid' {
  const toolAvailable = (() => {
    if (platform === 'darwin') return run('security', ['help']).error === undefined;
    if (platform === 'linux') return run('secret-tool', ['--help']).error === undefined;
    if (platform === 'win32') return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'exit 0']).status === 0;
    return false;
  })();
  if (!toolAvailable) return 'unavailable';
  if (!hasSavedRoles) {
    // Avoid prompting a locked keychain when nothing is stored yet; report backend ready.
    if (platform === 'win32') return existsSync(path.join(dataDir, 'key.dpapi')) ? 'present' : 'missing';
    return 'missing';
  }
  try {
    const key = osKeychain(platform, dataDir).load();
    return key ? 'present' : 'missing';
  } catch {
    return 'invalid';
  }
}

export function runDoctor(opts: DoctorOptions = {}): DoctorReport {
  const cwd = opts.cwd ?? process.cwd();
  const dataDir = opts.dataDir ?? locations().data;
  const nodeVersion = opts.nodeVersion ?? process.versions.node;
  const platform = opts.platform ?? process.platform;
  const run = opts.runCommand ?? defaultRunCommand;
  const checks: DoctorCheck[] = [];
  const roles: DoctorRoleSummary[] = [];

  // 1. Node.js >= 20
  const major = Number(nodeVersion.replace(/^v/i, '').split('.')[0]);
  if (Number.isInteger(major) && major >= 20) {
    checks.push({
      id: 'node',
      label: 'Node.js version',
      status: 'pass',
      detail: `v${nodeVersion.replace(/^v/i, '')} (>= 20 required)`,
    });
  } else {
    checks.push({
      id: 'node',
      label: 'Node.js version',
      status: 'fail',
      detail: `Found v${nodeVersion.replace(/^v/i, '')}; BotBadge requires Node.js >= 20.`,
      fix: 'Upgrade Node.js to version 20 LTS or newer (https://nodejs.org/).',
    });
  }

  // 2. Git availability
  const gitVer = run('git', ['--version'], cwd);
  const gitAvailable = !gitVer.error && gitVer.status === 0;
  if (gitAvailable) {
    checks.push({
      id: 'git',
      label: 'Git availability',
      status: 'pass',
      detail: gitVer.stdout.trim() || 'git is available',
    });
  } else {
    checks.push({
      id: 'git',
      label: 'Git availability',
      status: 'fail',
      detail: 'git executable not found on PATH.',
      fix: 'Install git and ensure it is available on your PATH.',
    });
  }

  // 3. Repository & prepare-commit-msg hook status (+ fail-closed repo credential check)
  if (gitAvailable) {
    const gitEnv = cleanGitEnv();
    const inRepo = run('git', ['rev-parse', '--git-dir'], cwd, gitEnv);
    if (!inRepo.error && inRepo.status === 0) {
      const hooksRes = run('git', ['rev-parse', '--git-path', 'hooks'], cwd, gitEnv);
      const hooksDirRaw = hooksRes.status === 0 ? hooksRes.stdout.trim() : '';
      const hooksDir = hooksDirRaw ? path.resolve(cwd, hooksDirRaw) : '';
      const hookFile = hooksDir ? path.join(hooksDir, 'prepare-commit-msg') : '';
      if (hookFile && existsSync(hookFile)) {
        if (platform !== 'win32') {
          const mode = statSync(hookFile).mode & 0o777;
          if ((mode & 0o111) !== 0) {
            checks.push({
              id: 'repo-hooks',
              label: 'Repo prepare-commit-msg hook',
              status: 'pass',
              detail: `Executable hook found at ${hookFile}; BotBadge chains it before stamping provenance trailers.`,
            });
          } else {
            checks.push({
              id: 'repo-hooks',
              label: 'Repo prepare-commit-msg hook',
              status: 'warn',
              detail: `Hook found at ${hookFile} is not executable (mode 0${mode.toString(8)}).`,
              fix: `Run chmod +x "${hookFile}" if you want the repository hook to execute alongside BotBadge trailers.`,
            });
          }
        } else {
          checks.push({
            id: 'repo-hooks',
            label: 'Repo prepare-commit-msg hook',
            status: 'pass',
            detail: `Existing hook found at ${hookFile}; BotBadge chains it before stamping provenance trailers.`,
          });
        }
      } else {
        checks.push({
          id: 'repo-hooks',
          label: 'Repo prepare-commit-msg hook',
          status: 'pass',
          detail: `Git repo ready; BotBadge injects its prepare-commit-msg provenance hook automatically during botbadge run.`,
        });
      }

      try {
        assertNoRepoCredentials(cwd);
        checks.push({
          id: 'repo-credentials',
          label: 'Repo credential isolation',
          status: 'pass',
          detail: 'No embedded remote credentials or http.<url>.extraHeader leaks found in repo git config.',
        });
      } catch (error) {
        checks.push({
          id: 'repo-credentials',
          label: 'Repo credential isolation',
          status: 'fail',
          detail: (error as Error).message,
          fix: 'Remove http.<url>.extraHeader and any embedded user/token from remote URLs in this repository git config.',
        });
      }
    } else {
      checks.push({
        id: 'repo-hooks',
        label: 'Repo prepare-commit-msg hook',
        status: 'warn',
        detail: 'Current directory is not a git repository.',
        fix: 'Run botbadge doctor inside a git repository to check repo hooks and git config isolation.',
      });
    }
  } else {
    checks.push({
      id: 'repo-hooks',
      label: 'Repo prepare-commit-msg hook',
      status: 'warn',
      detail: 'Skipped because git is not available.',
      fix: 'Install git first, then re-run botbadge doctor.',
    });
  }

  // 4. ~/.botbadge/ directory & 0600 file permissions
  const dataExists = existsSync(dataDir);
  if (!dataExists) {
    checks.push({
      id: 'home-permissions',
      label: 'Data directory permissions',
      status: 'warn',
      detail: `${dataDir} does not exist yet.`,
      fix: 'Run botbadge setup --product <Product> --org <Org> to initialize ~/.botbadge/ with 0700/0600 permissions.',
    });
  } else if (platform === 'win32') {
    checks.push({
      id: 'home-permissions',
      label: 'Data directory permissions',
      status: 'pass',
      detail: `${dataDir} exists (Windows ACLs apply instead of POSIX 0600/0700 modes).`,
    });
  } else {
    const dirMode = statSync(dataDir).mode & 0o777;
    const critical: string[] = [];
    const warnings: string[] = [];
    const checkedFiles: string[] = [];

    if ((dirMode & 0o077) !== 0) {
      critical.push(`${dataDir} has mode 0${dirMode.toString(8)} (expected 0700)`);
    } else if (dirMode !== 0o700) {
      warnings.push(`${dataDir} has mode 0${dirMode.toString(8)} (expected 0700)`);
    }

    const sensitiveFiles = ['agents.json', 'key', 'log.jsonl'];
    for (const name of sensitiveFiles) {
      const full = path.join(dataDir, name);
      if (!existsSync(full)) continue;
      checkedFiles.push(name);
      const mode = statSync(full).mode & 0o777;
      if ((mode & 0o077) !== 0) {
        critical.push(`${name} has mode 0${mode.toString(8)} (expected 0600)`);
      } else if (mode !== 0o600) {
        warnings.push(`${name} has mode 0${mode.toString(8)} (expected 0600)`);
      }
    }

    const lockFile = path.join(dataDir, 'botbadge.lock');
    if (existsSync(lockFile)) {
      const holder = Number(String((() => { try { return readFileSync(lockFile, 'utf8'); } catch { return ''; } })()).split(' ')[0]);
      let alive = false;
      if (holder > 0) {
        try { process.kill(holder, 0); alive = true; }
        catch (e) { alive = (e as NodeJS.ErrnoException).code === 'EPERM'; }
      }
      if (!alive) {
        warnings.push(`stale lock file found at ${lockFile}`);
      }
    }

    const chmodTargets = checkedFiles.map(f => `"${path.join(dataDir, f)}"`).join(' ');
    const chmodFix = chmodTargets
      ? `Run chmod 700 "${dataDir}" && chmod 600 ${chmodTargets}`
      : `Run chmod 700 "${dataDir}"`;

    if (critical.length > 0) {
      checks.push({
        id: 'home-permissions',
        label: 'Data directory permissions',
        status: 'fail',
        detail: `Insecure permissions detected: ${critical.join('; ')}.`,
        fix: chmodFix,
      });
    } else if (warnings.length > 0) {
      checks.push({
        id: 'home-permissions',
        label: 'Data directory permissions',
        status: 'warn',
        detail: `Attention needed in ${dataDir}: ${warnings.join('; ')}.`,
        fix: warnings.some(w => w.includes('lock'))
          ? `If no BotBadge process is running, delete "${lockFile}". Also ensure 0700/0600 permissions (${chmodFix}).`
          : chmodFix,
      });
    } else {
      checks.push({
        id: 'home-permissions',
        label: 'Data directory permissions',
        status: 'pass',
        detail: `${dataDir} is 0700; ${checkedFiles.length ? `files (${checkedFiles.join(', ')}) are 0600` : 'no sensitive files created yet'}.`,
      });
    }
  }

  // 5. Configured roles & pause states (read metadata only; never decrypt or return key material)
  const agentsFile = path.join(dataDir, 'agents.json');
  let agentsParsed = false;
  let agentsError: string | undefined;
  if (existsSync(agentsFile)) {
    try {
      const parsed = JSON.parse(readFileSync(agentsFile, 'utf8')) as unknown;
      if (!Array.isArray(parsed)) {
        agentsError = `${agentsFile} is not a valid JSON array.`;
      } else {
        agentsParsed = true;
        for (const item of parsed as RawAgentRecord[]) {
          roles.push({
            role: typeof item.agent === 'string' ? item.agent : 'unknown',
            name: typeof item.name === 'string' ? item.name : 'unknown',
            slug: typeof item.slug === 'string' ? item.slug : 'unknown',
            appId: typeof item.appId === 'number' ? item.appId : 0,
            machine: typeof item.machine === 'string' ? item.machine : 'unknown',
            paused: item.paused === true,
            hasEncryptedKey: typeof item.encrypted === 'string' && item.encrypted.length > 0,
          });
        }
      }
    } catch {
      agentsError = `${agentsFile} could not be parsed as JSON.`;
    }
  }

  // 6. Encryption key storage (never reads or exposes key bytes)
  const keyFile = path.join(dataDir, 'key');
  const hasSavedRoles = roles.length > 0;
  if (existsSync(keyFile)) {
    const size = statSync(keyFile).size;
    if (size === 32) {
      checks.push({
        id: 'key-storage',
        label: 'Encryption key storage',
        status: 'warn',
        detail: `Using 0600 fallback key file at ${keyFile} (32 bytes; key material not displayed).`,
        fix: 'For stronger at-rest storage, use your OS keychain (macOS Keychain, Windows DPAPI, or Linux secret-tool).',
      });
    } else {
      checks.push({
        id: 'key-storage',
        label: 'Encryption key storage',
        status: 'fail',
        detail: `Fallback key file at ${keyFile} has invalid size (${size} bytes; expected 32 bytes).`,
        fix: 'Restore your valid 32-byte key file from backup or re-initialize ~/.botbadge/ with botbadge setup.',
      });
    }
  } else {
    const kcState = opts.checkKeychain
      ? opts.checkKeychain(hasSavedRoles)
      : defaultCheckKeychain(platform, dataDir, run, hasSavedRoles);
    if (kcState === 'present') {
      checks.push({
        id: 'key-storage',
        label: 'Encryption key storage',
        status: 'pass',
        detail: 'Encryption key is stored in OS secure storage (no plaintext fallback key file).',
      });
    } else if (kcState === 'invalid') {
      checks.push({
        id: 'key-storage',
        label: 'Encryption key storage',
        status: 'fail',
        detail: 'OS keychain contains an invalid BotBadge encryption key.',
        fix: 'Repair or replace the botbadge encryption-key entry in your OS keychain.',
      });
    } else if (kcState === 'missing') {
      if (hasSavedRoles) {
        checks.push({
          id: 'key-storage',
          label: 'Encryption key storage',
          status: 'fail',
          detail: 'Configured roles exist in agents.json, but no encryption key was found in OS keychain or fallback file.',
          fix: 'Unlock your OS keychain or restore ~/.botbadge/key before running botbadge run.',
        });
      } else {
        checks.push({
          id: 'key-storage',
          label: 'Encryption key storage',
          status: 'pass',
          detail: 'OS keychain backend detected; encryption key will be created on first botbadge setup.',
        });
      }
    } else {
      if (hasSavedRoles) {
        checks.push({
          id: 'key-storage',
          label: 'Encryption key storage',
          status: 'fail',
          detail: 'Configured roles exist in agents.json, but neither OS keychain nor a fallback key file is available.',
          fix: 'Install/unlock your OS keychain (e.g. secret-tool on Linux) or restore ~/.botbadge/key.',
        });
      } else {
        checks.push({
          id: 'key-storage',
          label: 'Encryption key storage',
          status: 'warn',
          detail: 'OS keychain CLI not detected; botbadge setup will fall back to a 0600 key file.',
          fix: 'Install libsecret-tools (secret-tool) on Linux for OS keychain support, or accept the 0600 key file.',
        });
      }
    }
  }

  // Finalize roles check
  if (agentsError) {
    checks.push({
      id: 'roles',
      label: 'Configured roles & pause states',
      status: 'fail',
      detail: agentsError,
      fix: 'Inspect or restore ~/.botbadge/agents.json, or remove it and re-run botbadge setup.',
    });
  } else if (!agentsParsed || roles.length === 0) {
    checks.push({
      id: 'roles',
      label: 'Configured roles & pause states',
      status: 'warn',
      detail: `0 of ${Object.keys(ROLES).length} bot roles configured.`,
      fix: 'Run botbadge setup --product <Product> --org <Org> to create software-engineer, code-reviewer, and release-engineer bots.',
    });
  } else {
    const broken = roles.filter(r => !Object.hasOwn(ROLES, r.role) || !r.hasEncryptedKey);
    const paused = roles.filter(r => r.paused);
    const active = roles.length - paused.length;
    if (broken.length > 0) {
      checks.push({
        id: 'roles',
        label: 'Configured roles & pause states',
        status: 'fail',
        detail: `${broken.length} role record(s) have missing encrypted keys or unknown role keys (${broken.map(b => b.role).join(', ')}).`,
        fix: 'Remove broken roles with botbadge remove <role> and re-run botbadge setup.',
      });
    } else if (paused.length > 0) {
      checks.push({
        id: 'roles',
        label: 'Configured roles & pause states',
        status: 'warn',
        detail: `${roles.length} role(s) configured (${active} active, ${paused.length} paused: ${paused.map(r => r.role).join(', ')}).`,
        fix: 'Run botbadge unpause <role|all> when ready to resume paused bots.',
      });
    } else {
      checks.push({
        id: 'roles',
        label: 'Configured roles & pause states',
        status: 'pass',
        detail: `${roles.length} role(s) configured and active (${roles.map(r => r.role).join(', ')}); all have encrypted keys stored.`,
      });
    }
  }

  const summary = {
    pass: checks.filter(c => c.status === 'pass').length,
    warn: checks.filter(c => c.status === 'warn').length,
    fail: checks.filter(c => c.status === 'fail').length,
  };

  return { ok: summary.fail === 0, summary, dataDir, checks, roles };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [`BotBadge Doctor (data dir: ${report.dataDir})`, ''];
  for (const check of report.checks) {
    const tag = check.status === 'pass' ? '[PASS]' : check.status === 'warn' ? '[WARN]' : '[FAIL]';
    lines.push(`${tag} ${check.label}: ${check.detail}`);
    if (check.fix) lines.push(`       Fix: ${check.fix}`);
  }
  if (report.roles.length > 0) {
    lines.push('', 'Configured roles:');
    for (const r of report.roles) {
      const state = r.paused ? 'PAUSED' : 'active';
      const keyState = r.hasEncryptedKey ? 'encrypted' : 'MISSING';
      lines.push(`  - ${r.role} | ${r.name} (app id=${r.appId}, machine=${r.machine}) | ${state} | key=${keyState}`);
    }
  }
  lines.push('', `Summary: ${report.summary.pass} passed, ${report.summary.warn} warning(s), ${report.summary.fail} failed`);
  return lines.join('\n');
}
