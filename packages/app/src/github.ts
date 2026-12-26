// Minimal GitHub REST API client for the BotBadge Companion App (fetch-only, zero runtime deps).
import { base64ToBytes } from './crypto.js';
import type { CheckRunOutput, PullRequestFile } from './policy.js';
import type { CommitSummary, ReviewSummary } from './provenance.js';

export const CHECK_RUN_NAME = 'BotBadge Provenance';

const MANAGED_LABEL_PREFIXES = ['by: ', 'engine: ', 'model: ', 'from: '] as const;
const FORBIDDEN_LABEL_PATTERNS = [
  /^ready[-_ ]to[-_ ]merge$/i,
  /^do[-_ ]not[-_ ]merge$/i,
  /^hold$/i,
  /^merge$/i,
  /^automerge$/i,
  /^auto[-_ ]merge$/i,
];

const textDecoder = new TextDecoder();

export interface GitHubApiOptions {
  apiBase?: string;
  fetchImpl?: typeof fetch;
  /** GitHub App ID used to filter Check Runs so this app never tries to PATCH another app's check. */
  appId?: string | number;
}

export interface UpsertCheckRunParams {
  headSha: string;
  conclusion: 'success' | 'failure' | 'neutral' | 'action_required';
  output: CheckRunOutput;
  name?: string;
  detailsUrl?: string;
}

export interface PullRequestSnapshot {
  headSha: string;
  baseRef: string;
  baseSha?: string;
  commits?: number;
}

export interface GitHubApiClient {
  fetchPolicyFile(owner: string, repo: string, ref: string): Promise<string | null>;
  getPullRequest(owner: string, repo: string, pullNumber: number): Promise<PullRequestSnapshot>;
  listPullRequestFiles(owner: string, repo: string, pullNumber: number): Promise<{ files: PullRequestFile[]; complete: boolean }>;
  listPullRequestCommits(
    owner: string,
    repo: string,
    pullNumber: number,
    expectedCount?: number,
    expectedHeadSha?: string,
  ): Promise<{
    commits: CommitSummary[];
    complete: boolean;
    countComplete: boolean;
    headSha?: string;
    headMatches: boolean;
  }>;
  listPullRequestReviews(owner: string, repo: string, pullNumber: number): Promise<{ reviews: ReviewSummary[]; complete: boolean }>;
  upsertCheckRun(owner: string, repo: string, params: UpsertCheckRunParams): Promise<{ id: number }>;
  addAutoLabels(
    owner: string,
    repo: string,
    issueNumber: number,
    desiredLabels: string[],
    existingLabels?: string[],
  ): Promise<string[]>;
}

export function isManagedBotBadgeLabel(label: string): boolean {
  const trimmed = label.trim();
  if (!trimmed) return false;
  if (FORBIDDEN_LABEL_PATTERNS.some((re) => re.test(trimmed))) return false;
  return MANAGED_LABEL_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

export function createGitHubApi(
  token: string,
  options: GitHubApiOptions = {},
): GitHubApiClient {
  const apiBase = (options.apiBase ?? 'https://api.github.com').replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;
  const rawAppId = options.appId !== undefined ? String(options.appId).trim() : '';
  const appId = /^\d+$/.test(rawAppId) ? Number(rawAppId) : undefined;

  async function requestJson<T>(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    body?: unknown,
    allow404 = false,
  ): Promise<T | null> {
    const resp = await fetchImpl(`${apiBase}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'botbadge-app/0.2.0',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    if (allow404 && resp.status === 404) {
      return null;
    }
    if (!resp.ok) {
      throw new Error(`GitHub API ${method} ${path} failed (HTTP ${resp.status})`);
    }
    return (await resp.json()) as T;
  }

  return {
    async fetchPolicyFile(owner, repo, ref) {
      const data = await requestJson<{ content?: string; encoding?: string; type?: string }>(
        'GET',
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/.github/botbadge.yml?ref=${encodeURIComponent(ref)}`,
        undefined,
        true,
      );
      if (!data || data.type !== 'file' || typeof data.content !== 'string') {
        return null;
      }
      if (data.encoding === 'base64') {
        return textDecoder.decode(base64ToBytes(data.content));
      }
      return data.content;
    },

    async getPullRequest(owner, repo, pullNumber) {
      const data = await requestJson<{
        head?: { sha?: string };
        base?: { ref?: string; sha?: string };
        commits?: number;
      }>(
        'GET',
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}`,
      );
      return {
        headSha: typeof data?.head?.sha === 'string' ? data.head.sha : '',
        baseRef: typeof data?.base?.ref === 'string' ? data.base.ref : '',
        baseSha: typeof data?.base?.sha === 'string' ? data.base.sha : undefined,
        commits: typeof data?.commits === 'number' ? data.commits : undefined,
      };
    },

    // GitHub lists at most 3,000 files for a pull request: https://docs.github.com/en/rest/pulls/pulls#list-pull-requests-files
    // `complete` is false at that limit, so the policy can stop instead of trusting a partial list.
    async listPullRequestFiles(owner, repo, pullNumber) {
      const out: PullRequestFile[] = [];
      for (let page = 1; page <= 30; page++) {
        const items = await requestJson<
          Array<{ filename: string; previous_filename?: string; additions?: number; deletions?: number }>
        >(
          'GET',
          `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/files?per_page=100&page=${page}`,
        );
        if (!items || items.length === 0) return { files: out, complete: true };
        for (const item of items) {
          out.push({
            filename: item.filename,
            previousFilename: item.previous_filename,
            additions: typeof item.additions === 'number' ? item.additions : 0,
            deletions: typeof item.deletions === 'number' ? item.deletions : 0,
          });
        }
        if (items.length < 100) return { files: out, complete: true };
      }
      return { files: out, complete: false };
    },

    // GitHub lists at most 250 commits for a pull request:
    // https://docs.github.com/en/rest/pulls/pulls#list-commits-on-a-pull-request
    // `complete` is false when the 250-commit cap is hit, pagination does not exhaust cleanly,
    // the fetched count does not match `pull_request.commits`, or the tip commit SHA does not
    // match `expectedHeadSha`, so policy evaluation fails closed.
    async listPullRequestCommits(owner, repo, pullNumber, expectedCount, expectedHeadSha) {
      const MAX_PR_COMMITS = 250;
      const out: CommitSummary[] = [];
      let exhausted = false;
      for (let page = 1; page <= 3; page++) {
        const items = await requestJson<
          Array<{
            sha?: string;
            commit?: { message?: string; author?: { name?: string } };
            author?: { login?: string; type?: string } | null;
            committer?: { login?: string; type?: string } | null;
          }>
        >(
          'GET',
          `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/commits?per_page=100&page=${page}`,
        );
        if (!items || items.length === 0) {
          exhausted = true;
          break;
        }
        for (const item of items) {
          out.push({
            sha: item.sha,
            message: item.commit?.message ?? '',
            authorLogin: item.author?.login ?? null,
            authorType: item.author?.type ?? null,
            authorName: item.commit?.author?.name ?? null,
            committerLogin: item.committer?.login ?? null,
            committerType: item.committer?.type ?? null,
          });
        }
        if (items.length < 100) {
          exhausted = true;
          break;
        }
      }
      const tipSha = out.length > 0 ? out[out.length - 1]?.sha : undefined;
      const headMatches =
        expectedHeadSha === undefined ||
        (typeof tipSha === 'string' && tipSha.length > 0 && tipSha === expectedHeadSha);
      const expectedValid =
        expectedCount === undefined ||
        (typeof expectedCount === 'number' &&
          Number.isSafeInteger(expectedCount) &&
          expectedCount >= 0 &&
          out.length === expectedCount);
      const countComplete = exhausted && out.length < MAX_PR_COMMITS && expectedValid;
      const complete = countComplete && headMatches;
      return { commits: out, complete, countComplete, headSha: tipSha, headMatches };
    },

    // GitHub returns reviews oldest-first (including COMMENTED reviews), so truncating can miss later
    // CHANGES_REQUESTED, DISMISSED, or bot self-approval reviews. Read up to 30 pages (3,000 reviews)
    // and mark `complete: false` if the cap is reached so policy evaluation fails closed.
    async listPullRequestReviews(owner, repo, pullNumber) {
      const out: ReviewSummary[] = [];
      for (let page = 1; page <= 30; page++) {
        const items = await requestJson<
          Array<{
            user?: { login?: string; type?: string } | null;
            state?: string;
            submitted_at?: string;
          }>
        >(
          'GET',
          `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/reviews?per_page=100&page=${page}`,
        );
        if (!items || items.length === 0) return { reviews: out, complete: true };
        for (const item of items) {
          if (!item.user?.login || !item.state) continue;
          out.push({
            userLogin: item.user.login,
            userType: item.user.type ?? null,
            state: item.state,
            submittedAt: item.submitted_at,
          });
        }
        if (items.length < 100) return { reviews: out, complete: true };
      }
      return { reviews: out, complete: false };
    },

    async upsertCheckRun(owner, repo, params) {
      const name = params.name ?? CHECK_RUN_NAME;
      const appQuery = appId !== undefined ? `&app_id=${appId}` : '';
      const existing = await requestJson<{
        check_runs?: Array<{ id: number; name: string; app?: { id?: number } | null }>;
      }>(
        'GET',
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(params.headSha)}/check-runs?check_name=${encodeURIComponent(name)}${appQuery}`,
      );

      const payload: Record<string, unknown> = {
        name,
        head_sha: params.headSha,
        status: 'completed',
        conclusion: params.conclusion,
        completed_at: new Date().toISOString(),
        output: {
          title: params.output.title,
          summary: params.output.summary,
          text: params.output.text,
        },
      };
      if (params.detailsUrl) {
        payload.details_url = params.detailsUrl;
      }

      const match = existing?.check_runs?.find(
        (r) => r.name === name && (appId === undefined || r.app?.id === appId),
      );
      if (match) {
        const updated = await requestJson<{ id: number }>(
          'PATCH',
          `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/check-runs/${match.id}`,
          payload,
        );
        return { id: updated?.id ?? match.id };
      }

      const created = await requestJson<{ id: number }>(
        'POST',
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/check-runs`,
        payload,
      );
      return { id: created?.id ?? 0 };
    },

    async addAutoLabels(owner, repo, issueNumber, desiredLabels, existingLabels = []) {
      const existingSet = new Set(existingLabels.map((l) => l.trim().toLowerCase()));
      const safeToAdd = desiredLabels
        .filter((l) => isManagedBotBadgeLabel(l))
        .filter((l) => !existingSet.has(l.trim().toLowerCase()));

      if (safeToAdd.length === 0) return [];

      await requestJson(
        'POST',
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/labels`,
        { labels: safeToAdd },
      );
      return safeToAdd;
    },
  };
}
