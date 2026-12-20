import os from 'node:os';
import path from 'node:path';

/** BotBadge's folder: ~/.botbadge, or BOTBADGE_HOME when set (tests, or a separate locked-down account). */
export function locations(platform = process.platform, home = os.homedir(), env = process.env) {
  if (env.BOTBADGE_HOME) return { data: env.BOTBADGE_HOME };
  const p = platform === 'win32' ? path.win32 : path.posix;
  return { data: p.join(home, '.botbadge') };
}
