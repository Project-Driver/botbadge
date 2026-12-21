import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

export type Permissions = Record<string, 'read' | 'write'>;

export interface ManifestInput {
  owner: string;
  org?: string;
  name: string;
  description: string;
  permissions: Permissions;
}

export interface ManifestResult {
  appId: number;
  slug: string;
  pem: string;
  clientId: string;
}

export interface OnboardOptions {
  githubWebBase?: string;
  githubApiBase?: string;
  timeoutMs?: number;
  openUrl?: (url: string) => void;
  log?: (line: string) => void;
  fetchImpl?: typeof fetch;
}

const DEFAULT_WEB_BASE = 'https://github.com';
const DEFAULT_API_BASE = 'https://api.github.com';
const DEFAULT_TIMEOUT_MS = 300_000;

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeEqual(a: string | null, b: string): boolean {
  if (typeof a !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function validateInput(input: ManifestInput): void {
  if (!input.name || !input.name.trim()) throw new Error('Manifest input requires a non-empty app name.');
  if (!input.owner || !input.owner.trim()) throw new Error('Manifest input requires a non-empty owner.');
  const entries = Object.entries(input.permissions ?? {});
  if (entries.length === 0) throw new Error('Manifest input requires at least one permission.');
  for (const [k, v] of entries) {
    if (!k || (v !== 'read' && v !== 'write')) {
      throw new Error(`Invalid permission entry: ${k}=${String(v)}`);
    }
  }
}

export function buildManifest(
  input: ManifestInput,
  redirectUrl: string,
  githubWebBase: string = DEFAULT_WEB_BASE,
): Record<string, unknown> {
  const webBase = trimTrailingSlash(githubWebBase);
  const target = (input.org && input.org.trim()) || input.owner.trim();
  return {
    name: input.name,
    description: input.description,
    url: `${webBase}/${encodeURIComponent(target)}`,
    redirect_url: redirectUrl,
    public: false,
    default_permissions: { ...input.permissions },
    default_events: [],
  };
}

export function manifestActionUrl(
  input: ManifestInput,
  state: string,
  githubWebBase: string = DEFAULT_WEB_BASE,
): string {
  const webBase = trimTrailingSlash(githubWebBase);
  const org = input.org?.trim();
  const basePath = org
    ? `${webBase}/organizations/${encodeURIComponent(org)}/settings/apps/new`
    : `${webBase}/settings/apps/new`;
  return `${basePath}?state=${encodeURIComponent(state)}`;
}

function isWsl(): boolean {
  if (process.platform !== 'linux') return false;
  if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) return true;
  try {
    return fs.readFileSync('/proc/version', 'utf8').toLowerCase().includes('microsoft');
  } catch {
    return false;
  }
}

export function openBrowser(url: string): void {
  const candidates: Array<[string, string[]]> =
    process.platform === 'darwin'
      ? [['open', [url]]]
      : process.platform === 'win32'
        ? [['cmd.exe', ['/c', 'start', '', url]]]
        : isWsl()
          ? [['wslview', [url]], ['cmd.exe', ['/c', 'start', '', url]], ['xdg-open', [url]]]
          : [['xdg-open', [url]]];

  const tryNext = (idx: number): void => {
    if (idx >= candidates.length) return;
    const [cmd, args] = candidates[idx];
    try {
      const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
      child.once('error', () => tryNext(idx + 1));
      child.unref();
    } catch {
      tryNext(idx + 1);
    }
  };
  tryNext(0);
}

function renderStartPage(input: ManifestInput, actionUrl: string, manifestJson: string): string {
  const target = (input.org && input.org.trim()) || input.owner.trim();
  const permsRows = Object.entries(input.permissions)
    .map(([k, v]) => `<li><code>${escapeHtml(k)}</code>: <strong>${escapeHtml(v)}</strong></li>`)
    .join('');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>BotBadge: Create ${escapeHtml(input.name)}</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 560px; margin: 48px auto; padding: 0 20px; color: #111; }
    .card { border: 1px solid #ddd; border-radius: 10px; padding: 24px; }
    button { background: #111; color: #fff; border: 0; border-radius: 6px; padding: 10px 18px; font-size: 15px; cursor: pointer; }
    ul { padding-left: 20px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Create GitHub App: ${escapeHtml(input.name)}</h1>
    <p>Target account: <strong>${escapeHtml(target)}</strong> (private app)</p>
    <p>Exact permissions requested:</p>
    <ul>${permsRows}</ul>
    <form id="manifest-form" method="post" action="${escapeHtml(actionUrl)}">
      <input type="hidden" name="manifest" value="${escapeHtml(manifestJson)}" />
      <button type="submit">Continue to GitHub</button>
    </form>
  </div>
  <script>document.getElementById('manifest-form').submit();</script>
</body>
</html>`;
}

function renderDonePage(name: string, slug: string, installUrl: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>BotBadge: ${escapeHtml(name)} created</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 560px; margin: 48px auto; padding: 0 20px; color: #111; }
    .card { border: 1px solid #ddd; border-radius: 10px; padding: 24px; }
    a.btn { display: inline-block; background: #111; color: #fff; text-decoration: none; border-radius: 6px; padding: 10px 18px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(name)} created</h1>
    <p>App slug: <code>${escapeHtml(slug)}</code>. Its private key was saved straight to BotBadge's encrypted local store and is never shown here.</p>
    <p><a class="btn" href="${escapeHtml(installUrl)}">Install on repository</a></p>
    <p>Or copy this link: <code>${escapeHtml(installUrl)}</code></p>
  </div>
</body>
</html>`;
}

function renderErrorPage(message: string): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>BotBadge setup error</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 560px; margin: 48px auto; padding: 0 20px;">
  <h1>BotBadge setup could not complete</h1>
  <p>${escapeHtml(message)}</p>
</body>
</html>`;
}

function validateConversion(raw: unknown): ManifestResult {
  if (!raw || typeof raw !== 'object') throw new Error('GitHub manifest conversion returned an invalid payload.');
  const data = raw as Record<string, unknown>;
  const appId = data.id;
  const slug = data.slug;
  const pem = data.pem;
  const clientId = data.client_id;
  if (typeof appId !== 'number' || !Number.isSafeInteger(appId) || appId <= 0) {
    throw new Error('GitHub manifest conversion response is missing a valid numeric app id.');
  }
  if (typeof slug !== 'string' || !/^[a-z0-9-]+$/.test(slug)) {
    throw new Error('GitHub manifest conversion response is missing a valid app slug.');
  }
  if (typeof pem !== 'string' || !pem.trim()) {
    throw new Error('GitHub manifest conversion response is missing a private key.');
  }
  if (typeof clientId !== 'string' || !clientId.trim()) {
    throw new Error('GitHub manifest conversion response is missing a client id.');
  }
  return { appId, slug, pem, clientId };
}

export async function runManifestFlow(
  input: ManifestInput,
  options: OnboardOptions = {},
): Promise<ManifestResult> {
  validateInput(input);

  const webBase = trimTrailingSlash(options.githubWebBase ?? DEFAULT_WEB_BASE);
  const apiBase = trimTrailingSlash(options.githubApiBase ?? DEFAULT_API_BASE);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const openUrl = options.openUrl ?? openBrowser;
  const log = options.log ?? ((line: string) => console.log(line));
  const fetchImpl = options.fetchImpl ?? fetch;

  const state = randomBytes(24).toString('hex');
  const sockets = new Set<Socket>();

  return await new Promise<ManifestResult>((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let server: http.Server;

    const closeServer = (done: () => void): void => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      for (const sock of sockets) {
        sock.destroy();
      }
      sockets.clear();
      if (!server.listening) {
        done();
        return;
      }
      server.close(() => done());
    };

    const finishOk = (result: ManifestResult): void => {
      if (settled) return;
      settled = true;
      closeServer(() => resolve(result));
    };

    const finishErr = (err: Error): void => {
      if (settled) return;
      settled = true;
      closeServer(() => reject(err));
    };

    server = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const address = server.address() as AddressInfo | null;
        if (!address) {
          res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Server not ready');
          return;
        }
        const localBase = `http://127.0.0.1:${address.port}`;

        if (req.method === 'GET' && reqUrl.pathname === '/start') {
          if (!safeEqual(reqUrl.searchParams.get('token'), state)) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(renderErrorPage('Invalid or missing start token.'));
            return;
          }
          const redirectUrl = `${localBase}/callback`;
          const manifestJson = JSON.stringify(buildManifest(input, redirectUrl, webBase));
          const actionUrl = manifestActionUrl(input, state, webBase);
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(renderStartPage(input, actionUrl, manifestJson));
          return;
        }

        if (req.method === 'GET' && reqUrl.pathname === '/callback') {
          const gotState = reqUrl.searchParams.get('state');
          const code = reqUrl.searchParams.get('code')?.trim() ?? '';
          if (!safeEqual(gotState, state)) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(renderErrorPage('Invalid or missing CSRF state parameter.'));
            return;
          }
          if (!code) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(renderErrorPage('Missing manifest conversion code from GitHub.'));
            return;
          }

          const convUrl = `${apiBase}/app-manifests/${encodeURIComponent(code)}/conversions`;
          const resp = await fetchImpl(convUrl, {
            method: 'POST',
            headers: {
              Accept: 'application/vnd.github+json',
              'X-GitHub-Api-Version': '2022-11-28',
              'User-Agent': 'botbadge',
            },
            redirect: 'error',
            signal: AbortSignal.timeout(30_000),
          });
          if (!resp.ok) {
            const msg = `GitHub manifest conversion failed (HTTP ${resp.status}).`;
            res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(renderErrorPage(msg));
            finishErr(new Error(msg));
            return;
          }

          let result: ManifestResult;
          try {
            result = validateConversion(await resp.json());
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'Invalid GitHub manifest conversion response.';
            res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(renderErrorPage(msg));
            finishErr(new Error(msg));
            return;
          }

          const installUrl = `${webBase}/apps/${encodeURIComponent(result.slug)}/installations/new`;
          log(`Created GitHub App "${input.name}" (${result.slug}, id ${result.appId}).`);
          log(`Install it on your repo: ${installUrl}`);

          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(renderDonePage(input.name, result.slug, installUrl));
          res.on('finish', () => finishOk(result));
          return;
        }

        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unexpected manifest onboarding error.';
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderErrorPage(msg));
        }
        finishErr(new Error(msg));
      }
    });

    server.on('connection', (sock: Socket) => {
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
    });

    server.on('error', (err) => finishErr(err));

    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      const startUrl = `http://127.0.0.1:${address.port}/start?token=${encodeURIComponent(state)}`;
      log(`Creating GitHub App "${input.name}". Open this URL if your browser does not launch: ${startUrl}`);
      try {
        openUrl(startUrl);
      } catch {
        // Fallback already printed via log()
      }
      timer = setTimeout(() => {
        finishErr(new Error(`BotBadge onboarding timed out after ${timeoutMs}ms waiting for GitHub callback.`));
      }, timeoutMs);
      timer.unref();
    });
  });
}
