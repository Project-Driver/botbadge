import { sign } from 'node:crypto';

export type Permissions = Record<string, 'read' | 'write'>;
export interface GitHubAppInfo {
  id: number;
  slug: string;
  name: string;
  client_id: string;
  permissions?: Record<string, string>;
}
export interface InstallationToken { token: string; expires_at: string }
export interface GitHubClient {
  app(jwt: string): Promise<GitHubAppInfo>;
  installations(jwt: string): Promise<number[]>;
  installation(repo: string, jwt: string): Promise<number>;
  repositoryId(repo: string, jwt: string, installation: number): Promise<number>;
  botUserId(slug: string, token: string): Promise<number>;
  token(installation: number, repositoryId: number, permissions: Permissions, jwt: string): Promise<InstallationToken>;
}
export function appJwt(appId: number, pem: string, now: number): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const seconds = Math.floor(now / 1000);
  const body = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: seconds - 60, exp: seconds + 540, iss: appId })}`;
  return `${body}.${sign('RSA-SHA256', Buffer.from(body), pem).toString('base64url')}`;
}
async function request<T>(endpoint: string, token: string, body?: object): Promise<T> {
  const response = await fetch(`https://api.github.com${endpoint}`, {
    method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined, redirect: 'error', signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`GitHub request failed (${response.status})`);
  return await response.json() as T;
}
export const github: GitHubClient = {
  async app(jwt) { return request<GitHubAppInfo>('/app', jwt); },
  async installations(jwt) {
    const ids: number[] = [];
    for (let page = 1; ; page++) {
      const installations = await request<{id: number}[]>(`/app/installations?per_page=100&page=${page}`, jwt);
      ids.push(...installations.map(installation => installation.id));
      if (installations.length < 100) return ids;
    }
  },
  async installation(repo, jwt) { return (await request<{id: number}>(`/repos/${repo}/installation`, jwt)).id; },
  async repositoryId(repo, jwt, installation) {
    // A private repository requires an installation credential for metadata lookup.
    // Limit this bootstrap credential to the named repository and metadata only.
    const bootstrap = await request<InstallationToken>(`/app/installations/${installation}/access_tokens`, jwt, { repositories: [repo.split('/')[1]], permissions: { metadata: 'read' } });
    return (await request<{id: number}>(`/repos/${repo}`, bootstrap.token)).id;
  },
  async botUserId(slug, token) { return (await request<{id: number}>(`/users/${encodeURIComponent(`${slug}[bot]`)}`, token)).id; },
  async token(installation, repositoryId, permissions, jwt) {
    return request(`/app/installations/${installation}/access_tokens`, jwt, { repository_ids: [repositoryId], permissions });
  },
};
