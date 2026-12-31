// SPDX-License-Identifier: Apache-2.0
// Bot report card: plain counts from GitHub's own records. No AI, no cost.

export interface PullLite {
  number: number;
  title: string;
  user: { login: string } | null;
  created_at: string;
  merged_at: string | null;
  state: 'open' | 'closed';
}

export interface ReviewLite { state: string; user: { login: string; type?: string } | null }

export interface BotCard {
  bot: string;
  opened: number;
  merged: number;
  closedUnmerged: number;
  stillOpen: number;
  reverted: number;
  changesRequested: number;
  /** merged / (merged + closedUnmerged + reverted); null when nothing has finished yet. */
  successRate: number | null;
}

const REVERT_RE = /^Revert "(.+)"$/;

/** Builds one card per bot from pulls (any author) and the reviews on each bot pull. */
export function buildCards(pulls: PullLite[], reviews: Map<number, ReviewLite[]>, since: Date): BotCard[] {
  const inWindow = pulls.filter((p) => new Date(p.created_at) >= since);
  const revertedTitles = new Set(
    pulls.filter((p) => p.merged_at).map((p) => REVERT_RE.exec(p.title)?.[1]).filter((t): t is string => !!t),
  );
  const cards = new Map<string, BotCard>();
  for (const p of inWindow) {
    const login = p.user?.login ?? '';
    if (!login.endsWith('[bot]')) continue;
    const c = cards.get(login) ?? { bot: login, opened: 0, merged: 0, closedUnmerged: 0, stillOpen: 0, reverted: 0, changesRequested: 0, successRate: null };
    c.opened++;
    const wasReverted = !!p.merged_at && revertedTitles.has(p.title);
    if (wasReverted) c.reverted++;
    else if (p.merged_at) c.merged++;
    else if (p.state === 'closed') c.closedUnmerged++;
    else c.stillOpen++;
    c.changesRequested += (reviews.get(p.number) ?? []).filter((r) => r.state === 'CHANGES_REQUESTED').length;
    cards.set(login, c);
  }
  for (const c of cards.values()) {
    const done = c.merged + c.closedUnmerged + c.reverted;
    c.successRate = done ? c.merged / done : null;
  }
  return [...cards.values()].sort((a, b) => a.bot.localeCompare(b.bot));
}

const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;

/** Reads every pull created since the date (no row caps), then reviews on bot pulls. */
export async function fetchReport(opts: { repo: string; token: string; days?: number; fetch?: typeof fetch; apiBase?: string; now?: Date }): Promise<BotCard[]> {
  if (!REPO_RE.test(opts.repo) || opts.repo.includes('..') || opts.repo.split('/').some((x) => x === '.')) throw new Error(`"${opts.repo}" is not an owner/repo name.`);
  const f = opts.fetch ?? fetch;
  const api = opts.apiBase ?? 'https://api.github.com';
  const since = new Date((opts.now ?? new Date()).getTime() - (opts.days ?? 30) * 86_400_000);
  const headers = { accept: 'application/vnd.github+json', authorization: `Bearer ${opts.token}`, 'x-github-api-version': '2022-11-28', 'user-agent': 'botbadge' };
  const get = async <T>(path: string): Promise<T> => {
    const res = await f(`${api}${path}`, { headers });
    if (!res.ok) throw new Error(`GitHub refused ${path} (HTTP ${res.status}).`);
    return (await res.json()) as T;
  };
  const pulls: PullLite[] = [];
  // Newest first; stop once a whole page is older than the window. Reverts may land later, so keep reading to the end of the window only.
  for (let page = 1; ; page++) {
    const batch = await get<PullLite[]>(`/repos/${opts.repo}/pulls?state=all&sort=created&direction=desc&per_page=100&page=${page}`);
    pulls.push(...batch);
    if (batch.length < 100 || new Date(batch[batch.length - 1].created_at) < since) break;
  }
  const reviews = new Map<number, ReviewLite[]>();
  for (const p of pulls) {
    if (!p.user?.login.endsWith('[bot]') || new Date(p.created_at) < since) continue;
    const all: ReviewLite[] = [];
    for (let page = 1; ; page++) {
      const batch = await get<ReviewLite[]>(`/repos/${opts.repo}/pulls/${p.number}/reviews?per_page=100&page=${page}`);
      all.push(...batch);
      if (batch.length < 100) break;
    }
    reviews.set(p.number, all);
  }
  return buildCards(pulls, reviews, since);
}

/** Plain-text table for the terminal. */
export function formatCards(cards: BotCard[], days = 30): string {
  if (!cards.length) return `No bot pull requests in the last ${days} days.`;
  const rows = cards.map((c) => [c.bot, c.opened, c.stillOpen, c.merged, c.closedUnmerged, c.reverted, c.changesRequested, c.successRate === null ? '-' : `${Math.round(c.successRate * 100)}%`].map(String));
  const head = ['Bot', 'Opened', 'Open', 'Merged', 'Closed', 'Reverted', 'Changes asked', 'Success'];
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (r: string[]) => r.map((v, i) => (i === 0 ? v.padEnd(w[i]) : v.padStart(w[i]))).join('  ');
  return [`Last ${days} days`, line(head), ...rows.map(line)].join('\n');
}
