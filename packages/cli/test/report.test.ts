import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCards, fetchReport, formatCards, type PullLite } from '../src/report.js';

const now = new Date('2026-12-20T00:00:00Z');
const d = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
const pr = (n: number, login: string, title: string, created: number, merged: boolean, state: 'open' | 'closed' = 'closed'): PullLite =>
  ({ number: n, title, user: { login }, created_at: d(created), merged_at: merged ? d(created - 1) : null, state });

const pulls = [
  pr(1, 'relay-software-engineer[bot]', 'Add login page', 5, true),
  pr(2, 'relay-software-engineer[bot]', 'Fix cache', 4, true),
  pr(3, 'omar', 'Revert "Fix cache"', 3, true),
  pr(4, 'relay-software-engineer[bot]', 'Try thing', 2, false),
  pr(5, 'relay-software-engineer[bot]', 'WIP', 1, false, 'open'),
  pr(6, 'relay-code-reviewer[bot]', 'Docs', 40, true),
  pr(7, 'dependabot[bot]', 'Bump x', 2, true),
];

test('counts merged, closed, reverted, open and changes requested per bot in the window', () => {
  const reviews = new Map([[1, [{ state: 'CHANGES_REQUESTED', user: { login: 'omar' } }, { state: 'APPROVED', user: { login: 'omar' } }]]]);
  const cards = buildCards(pulls, reviews, new Date(d(30)));
  const eng = cards.find((c) => c.bot === 'relay-software-engineer[bot]')!;
  assert.deepEqual({ ...eng }, { bot: 'relay-software-engineer[bot]', opened: 4, merged: 1, closedUnmerged: 1, stillOpen: 1, reverted: 1, changesRequested: 1, successRate: 1 / 3 });
  assert.ok(!cards.some((c) => c.bot === 'relay-code-reviewer[bot]'), 'outside the window');
  assert.ok(cards.some((c) => c.bot === 'dependabot[bot]'));
  assert.match(formatCards(cards), /Bot\s+Opened\s+Open\s+Merged\s+Closed\s+Reverted\s+Changes asked\s+Success/);
  assert.match(formatCards(cards), /relay-software-engineer\[bot\]\s+4\s+1\s+1\s+1\s+1\s+1\s+33%/);
  assert.equal(formatCards([]), 'No bot pull requests in the last 30 days.');
});

test('fetchReport pages through all pulls in the window and reads reviews of bot pulls only', async () => {
  const seen: string[] = [];
  const many = Array.from({ length: 100 }, (_, i) => pr(1000 + i, i % 2 ? 'alice' : 'relay-code-reviewer[bot]', `t${i}`, 1, true));
  const f = (async (url: string) => {
    seen.push(new URL(url).pathname + new URL(url).search);
    const u = new URL(url);
    if (u.pathname.endsWith('/pulls') && u.searchParams.get('page') === '1') return Response.json(many);
    if (u.pathname.endsWith('/pulls') && u.searchParams.get('page') === '2') return Response.json(pulls);
    return Response.json([]);
  }) as unknown as typeof fetch;
  const cards = await fetchReport({ repo: 'Project-Driver/relay', token: 't', fetch: f, now });
  assert.equal(cards.find((c) => c.bot === 'relay-code-reviewer[bot]')!.opened, 50);
  assert.equal(seen.filter((s) => s.includes('/pulls?')).length, 2);
  assert.ok(!seen.some((s) => s.includes('/pulls/1001/reviews')), 'human PR reviews not fetched');
  await assert.rejects(fetchReport({ repo: 'bad', token: 't', fetch: f }));
  await assert.rejects(fetchReport({ repo: 'owner/.', token: 't', fetch: f }));
});
