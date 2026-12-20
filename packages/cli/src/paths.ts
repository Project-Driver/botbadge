import os from 'node:os';
import path from 'node:path';

export function locations(platform = process.platform, env = process.env, home = os.homedir(), user = os.userInfo().username) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const data = p.join(home, '.botplate');
  const run = env.XDG_RUNTIME_DIR && platform !== 'win32' ? p.join(env.XDG_RUNTIME_DIR, 'botplate') : p.join(data, 'run');
  return { data, run, socket: platform === 'win32' ? `\\\\.\\pipe\\botplate-${user.replace(/[^a-zA-Z0-9_.-]/g, '_')}` : p.join(run, 'signer.sock') };
}
