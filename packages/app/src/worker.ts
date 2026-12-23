// Cloudflare Worker entry point for the BotBadge GitHub Marketplace Companion App.
import { getInstallationToken, verifyWebhookSignature, type AppPermissions } from './crypto.js';
import { CHECK_RUN_NAME, createGitHubApi } from './github.js';
import { evaluatePolicy, formatCheckRunOutput, parsePolicyYaml } from './policy.js';
import { extractProvenance } from './provenance.js';

export const APP_VERSION = '0.1.0';
export const HOMEPAGE_URL = 'https://project-driver.com/botbadge/';
export const REPOSITORY_URL = 'https://github.com/Project-Driver/botbadge';

// Minimal companion app permissions: read-only code/PRs + checks/labels write. NEVER contents: write.
export const COMPANION_PERMISSIONS: AppPermissions = {
  metadata: 'read',
  pull_requests: 'read',
  contents: 'read',
  checks: 'write',
  issues: 'write',
};

const INSTALLATION_TOKEN_PERMISSIONS: AppPermissions = {
  pull_requests: 'read',
  contents: 'read',
  checks: 'write',
  issues: 'write',
};

const HANDLED_PR_ACTIONS = new Set([
  'opened',
  'synchronize',
  'reopened',
  'edited',
  'ready_for_review',
]);

export interface WorkerEnv {
  GITHUB_APP_ID?: string;
  GITHUB_PRIVATE_KEY_PEM?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  GITHUB_API_BASE?: string;
  APP_BASE_URL?: string;
}

export interface WorkerDeps {
  fetchImpl?: typeof fetch;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function htmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
    },
  });
}

export function buildAppManifest(baseUrl = 'https://botbadge-app.project-driver.com'): Record<string, unknown> {
  const origin = baseUrl.replace(/\/+$/, '');
  return {
    name: 'BotBadge',
    description:
      'Free, open-source AI agent provenance checks, separation-of-duties verification, and auto-labeling for GitHub pull requests.',
    url: HOMEPAGE_URL,
    hook_attributes: {
      url: `${origin}/webhook/github`,
      active: true,
    },
    redirect_url: HOMEPAGE_URL,
    setup_url: HOMEPAGE_URL,
    public: true,
    default_permissions: { ...COMPANION_PERMISSIONS },
    default_events: ['pull_request', 'pull_request_review'],
  };
}

function renderLandingHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>BotBadge GitHub App</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 640px; margin: 56px auto; padding: 0 20px; color: #111; line-height: 1.5; }
    .card { border: 1px solid #e5e7eb; border-radius: 12px; padding: 28px; }
    a { color: #0f62fe; text-decoration: none; }
    a:hover { text-decoration: underline; }
    code { background: #f3f4f6; padding: 2px 6px; border-radius: 4px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>BotBadge Companion App</h1>
    <p>Free, MIT-licensed AI agent provenance checks, separation-of-duties enforcement, and PR auto-labeling for GitHub. Zero keys stored for your bots; read-only repository contents.</p>
    <ul>
      <li>Website &amp; docs: <a href="${HOMEPAGE_URL}">${HOMEPAGE_URL}</a></li>
      <li>Source code (MIT): <a href="${REPOSITORY_URL}">${REPOSITORY_URL}</a></li>
      <li>Health: <code>GET /health</code></li>
      <li>App Manifest: <code>GET /manifest</code></li>
    </ul>
  </div>
</body>
</html>`;
}

interface PullRequestPayload {
  action?: string;
  installation?: { id?: number };
  repository?: {
    id?: number;
    name?: string;
    full_name?: string;
    owner?: { login?: string };
  };
  pull_request?: {
    number?: number;
    body?: string | null;
    user?: { login?: string; type?: string };
    head?: { sha?: string };
    labels?: Array<{ name?: string }>;
  };
}

async function processPullRequestEvent(
  event: 'pull_request' | 'pull_request_review',
  payload: PullRequestPayload,
  env: WorkerEnv,
  fetchImpl: typeof fetch,
): Promise<Response> {
  const action = payload.action ?? '';
  if (event === 'pull_request' && !HANDLED_PR_ACTIONS.has(action)) {
    return jsonResponse({ ok: true, ignored: true, event, action });
  }
  if (event === 'pull_request_review' && action !== 'submitted') {
    return jsonResponse({ ok: true, ignored: true, event, action });
  }

  const installationId = payload.installation?.id;
  const repoId = payload.repository?.id;
  const owner = payload.repository?.owner?.login;
  const repoName = payload.repository?.name;
  const pr = payload.pull_request;
  const pullNumber = pr?.number;
  const headSha = pr?.head?.sha;
  const authorLogin = pr?.user?.login;

  if (!installationId || !repoId || !owner || !repoName || !pullNumber || !headSha || !authorLogin) {
    return jsonResponse({ ok: false, error: 'Webhook payload missing required pull request fields' }, 400);
  }

  if (!env.GITHUB_APP_ID || !env.GITHUB_PRIVATE_KEY_PEM) {
    return jsonResponse({ ok: false, error: 'Worker missing GITHUB_APP_ID or GITHUB_PRIVATE_KEY_PEM' }, 500);
  }

  const apiBase = env.GITHUB_API_BASE ?? 'https://api.github.com';
  const { token } = await getInstallationToken(
    env.GITHUB_APP_ID,
    env.GITHUB_PRIVATE_KEY_PEM,
    installationId,
    [repoId],
    INSTALLATION_TOKEN_PERMISSIONS,
    fetchImpl,
    apiBase,
  );

  const gh = createGitHubApi(token, { apiBase, fetchImpl });

  const [policyYaml, files, commits, reviews] = await Promise.all([
    gh.fetchPolicyFile(owner, repoName, headSha),
    gh.listPullRequestFiles(owner, repoName, pullNumber),
    gh.listPullRequestCommits(owner, repoName, pullNumber),
    gh.listPullRequestReviews(owner, repoName, pullNumber),
  ]);

  const policy = parsePolicyYaml(policyYaml);
  const provenance = extractProvenance({
    authorLogin,
    authorType: pr?.user?.type,
    prBody: pr?.body,
    commits,
    reviews,
  });

  const evaluation = evaluatePolicy({ policy, provenance, files });
  const output = formatCheckRunOutput(evaluation, policy);

  const checkRun = await gh.upsertCheckRun(owner, repoName, {
    name: CHECK_RUN_NAME,
    headSha,
    conclusion: evaluation.conclusion,
    output,
    detailsUrl: HOMEPAGE_URL,
  });

  const existingLabels = (pr?.labels ?? [])
    .map((l) => l.name ?? '')
    .filter(Boolean);

  const labelsAdded =
    evaluation.labels.length > 0
      ? await gh.addAutoLabels(owner, repoName, pullNumber, evaluation.labels, existingLabels)
      : [];

  return jsonResponse({
    ok: true,
    event,
    action,
    repo: `${owner}/${repoName}`,
    pullNumber,
    headSha,
    conclusion: evaluation.conclusion,
    checkRunId: checkRun.id,
    labelsAdded,
    violations: evaluation.violations,
  });
}

export async function handleRequest(
  request: Request,
  env: WorkerEnv,
  deps: WorkerDeps = {},
): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const fetchImpl = deps.fetchImpl ?? fetch;

  if (method === 'GET' && url.pathname === '/') {
    const accept = request.headers.get('accept') ?? '';
    if (accept.includes('text/html') && !accept.includes('application/json')) {
      return htmlResponse(renderLandingHtml());
    }
    return jsonResponse({
      app: 'botbadge',
      version: APP_VERSION,
      license: 'MIT',
      homepage: HOMEPAGE_URL,
      repository: REPOSITORY_URL,
      endpoints: {
        health: '/health',
        manifest: '/manifest',
        webhook: '/webhook/github',
      },
    });
  }

  if (method === 'GET' && url.pathname === '/health') {
    return jsonResponse({ ok: true, app: 'botbadge', version: APP_VERSION });
  }

  if (method === 'GET' && url.pathname === '/manifest') {
    const baseUrl = env.APP_BASE_URL || url.origin;
    return jsonResponse(buildAppManifest(baseUrl));
  }

  if (url.pathname === '/webhook/github') {
    if (method !== 'POST') {
      return jsonResponse({ ok: false, error: 'Method not allowed' }, 405);
    }

    const secret = env.GITHUB_WEBHOOK_SECRET ?? '';
    if (!secret) {
      return jsonResponse({ ok: false, error: 'Webhook secret not configured' }, 500);
    }

    const rawBody = await request.text();
    const signature = request.headers.get('x-hub-signature-256');
    const valid = await verifyWebhookSignature(rawBody, signature, secret);
    if (!valid) {
      return jsonResponse({ ok: false, error: 'Invalid webhook signature' }, 401);
    }

    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(rawBody);
      if (!parsed || typeof parsed !== 'object') {
        return jsonResponse({ ok: false, error: 'Webhook body must be a JSON object' }, 400);
      }
      payload = parsed as Record<string, unknown>;
    } catch {
      return jsonResponse({ ok: false, error: 'Invalid JSON payload' }, 400);
    }

    const event = (request.headers.get('x-github-event') ?? '').trim().toLowerCase();
    const action = typeof payload.action === 'string' ? payload.action : '';

    if (event === 'ping') {
      return jsonResponse({
        ok: true,
        event: 'ping',
        zen: typeof payload.zen === 'string' ? payload.zen : null,
      });
    }

    if (event === 'marketplace_purchase') {
      const purchase = payload.marketplace_purchase as
        | { plan?: { name?: string }; account?: { login?: string } }
        | undefined;
      return jsonResponse({
        ok: true,
        event: 'marketplace_purchase',
        action: action || 'unknown',
        plan: purchase?.plan?.name ?? 'free',
        account: purchase?.account?.login ?? null,
        acknowledged: true,
      });
    }

    if (event === 'installation' || event === 'installation_repositories') {
      return jsonResponse({
        ok: true,
        event,
        action: action || 'unknown',
        acknowledged: true,
      });
    }

    if (event === 'pull_request' || event === 'pull_request_review') {
      return processPullRequestEvent(
        event,
        payload as unknown as PullRequestPayload,
        env,
        fetchImpl,
      );
    }

    return jsonResponse({ ok: true, ignored: true, event: event || 'unknown' });
  }

  return jsonResponse({ ok: false, error: 'Not found' }, 404);
}

const worker = {
  fetch(request: Request, env: WorkerEnv): Promise<Response> {
    return handleRequest(request, env);
  },
};

export default worker;
