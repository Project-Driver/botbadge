import os from 'node:os';
import path from 'node:path';

export function locations(platform = process.platform, home = os.homedir()) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  return { data: p.join(home, '.botbadge') };
}
