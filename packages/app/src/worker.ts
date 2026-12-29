// Cloudflare Worker entry point for the BotBadge GitHub Marketplace Companion App.
import { getInstallationToken, verifyWebhookSignature, type AppPermissions } from './crypto.js';
import { CHECK_RUN_NAME, createGitHubApi, isValidRevisionSha } from './github.js';
import { DEFAULT_POLICY, evaluatePolicy, formatCheckRunOutput, parsePolicyYaml } from './policy.js';
import { extractProvenance } from './provenance.js';

export const APP_VERSION = '0.2.0';
export const HOMEPAGE_URL = 'https://project-driver.com/botbadge/';
export const REPOSITORY_URL = 'https://github.com/Project-Driver/botbadge';
export const PRIVACY_URL = `${REPOSITORY_URL}/blob/main/PRIVACY.md`;
export const SUPPORT_URL = `${REPOSITORY_URL}/blob/main/SUPPORT.md`;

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
      'Shows which bot made each pull request, and holds bot changes to rules you set. Free and open source.',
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
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>BotBadge for GitHub</title>
  <style>
    :root { color-scheme: dark; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: linear-gradient(120deg, #0a1524, #16325c); color: #fff; font: 18px/1.6 system-ui, sans-serif; }
    main { max-width: 620px; padding: 48px 24px; }
    h1 { font-size: 38px; line-height: 1.15; margin: 0 0 12px; }
    p { color: #dbe7fb; margin: 0 0 24px; }
    nav { display: flex; flex-wrap: wrap; gap: 20px; }
    a { color: #9cc4ff; }
  </style>
</head>
<body>
  <main>
    <h1>Know which bot changed your code</h1>
    <p>BotBadge adds one check to each pull request. It shows which bot made the change, and holds it to the rules you set. It cannot change your code.</p>
    <nav><a href="${HOMEPAGE_URL}">About BotBadge</a> <a href="${REPOSITORY_URL}">Source code</a> <a href="${PRIVACY_URL}">Privacy</a> <a href="${SUPPORT_URL}">Support</a></nav>
  </main>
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
    commits?: number;
    user?: { login?: string; type?: string };
    head?: { sha?: string };
    base?: { ref?: string; sha?: string };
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
  // A withdrawn approval matters as much as a given one.
  if (event === 'pull_request_review' && action !== 'submitted' && action !== 'dismissed') {
    return jsonResponse({ ok: true, ignored: true, event, action });
  }

  const installationId = payload.installation?.id;
  const repoId = payload.repository?.id;
  const owner = payload.repository?.owner?.login;
  const repoName = payload.repository?.name;
  const pr = payload.pull_request;
  const pullNumber = pr?.number;
  const headSha = pr?.head?.sha;
  const baseRef = pr?.base?.ref;
  const payloadBaseSha = pr?.base?.sha;
  const authorLogin = pr?.user?.login;

  const validIds =
    typeof installationId === 'number' &&
    Number.isSafeInteger(installationId) &&
    installationId > 0 &&
    typeof repoId === 'number' &&
    Number.isSafeInteger(repoId) &&
    repoId > 0 &&
    typeof pullNumber === 'number' &&
    Number.isSafeInteger(pullNumber) &&
    pullNumber > 0;

  if (!validIds || !owner || !repoName || !headSha || !baseRef || !authorLogin) {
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

  const gh = createGitHubApi(token, { apiBase, fetchImpl, appId: env.GITHUB_APP_ID });

  // Verify PR head and base consistency before and after fetching PR inputs, and bind both
  // policy and changed files directly to exact commit SHAs (`baseSha` and `baseSha...headSha`)
  // so an intervening push cannot pair another revision's inputs with a Check Run on headSha.
  const prBefore = await gh.getPullRequest(owner, repoName, pullNumber);
  const baseSha = prBefore.baseSha;
  const beforeMatches =
    isValidRevisionSha(headSha) &&
    isValidRevisionSha(baseSha) &&
    prBefore.headSha === headSha &&
    prBefore.baseRef === baseRef &&
    (payloadBaseSha === undefined || baseSha === payloadBaseSha) &&
    (pr?.commits === undefined ||
      prBefore.commits === undefined ||
      prBefore.commits === pr.commits);

  let policy = DEFAULT_POLICY;
  let evaluation;

  if (!beforeMatches || !isValidRevisionSha(baseSha)) {
    const provenance = extractProvenance({
      authorLogin,
      authorType: pr?.user?.type,
      prBody: pr?.body,
    });
    evaluation = evaluatePolicy({
      policy,
      provenance,
      files: [],
      revisionConsistent: false,
    });
  } else {
    const expectedCommitCount = prBefore.commits ?? pr?.commits;

    // The rules come from the immutable base commit SHA this PR merges into, and the file diff comes
    // from comparing that exact baseSha to headSha. Reading from the PR head or by mutable branch ref
    // could let a bot loosen rules or slip an intervening revision into the evaluation.
    const [policyYaml, compared, commitList, reviewList] = await Promise.all([
      gh.fetchPolicyFile(owner, repoName, baseSha),
      gh.compareCommits(owner, repoName, baseSha, headSha),
      gh.listPullRequestCommits(owner, repoName, pullNumber, expectedCommitCount, headSha),
      gh.listPullRequestReviews(owner, repoName, pullNumber),
    ]);

    const prAfter = await gh.getPullRequest(owner, repoName, pullNumber);
    const afterMatches =
      prAfter.headSha === headSha &&
      prAfter.baseRef === baseRef &&
      prAfter.baseSha === baseSha &&
      (prBefore.commits === undefined ||
        prAfter.commits === undefined ||
        prAfter.commits === prBefore.commits);

    const commitsTruncated = !commitList.countComplete || compared.commitsTruncated;
    const compareConsistent =
      compared.revisionMatches ||
      (commitsTruncated && compared.baseSha === baseSha);
    const revisionConsistent =
      afterMatches &&
      compareConsistent &&
      (commitList.headMatches || !commitList.countComplete);

    policy = parsePolicyYaml(policyYaml);
    if (!revisionConsistent) {
      const provenance = extractProvenance({
        authorLogin,
        authorType: pr?.user?.type,
        prBody: pr?.body,
      });
      evaluation = evaluatePolicy({
        policy,
        provenance,
        files: [],
        revisionConsistent: false,
      });
    } else {
      const commitsComplete = commitList.complete && !compared.commitsTruncated;
      const provenance = extractProvenance({
        authorLogin,
        authorType: pr?.user?.type,
        prBody: pr?.body,
        commits: commitList.commits,
        commitsComplete,
        reviews: reviewList.reviews,
      });

      evaluation = evaluatePolicy({
        policy,
        provenance,
        files: compared.files,
        filesComplete: compared.complete,
        commitsComplete,
        reviewsComplete: reviewList.complete,
        revisionConsistent: true,
      });
    }
  }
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

  let labelsAdded: string[] = [];
  if (evaluation.labels.length > 0) {
    try {
      labelsAdded = await gh.addAutoLabels(owner, repoName, pullNumber, evaluation.labels, existingLabels);
    } catch (err) {
      const status = err instanceof Error ? /HTTP (\d{3})/.exec(err.message)?.[1] : undefined;
      console.error(`botbadge: labels not updated, ${status ? `GitHub answered ${status}` : 'no answer from GitHub'}`);
    }
  }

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
      try {
        return await processPullRequestEvent(
          event,
          payload as unknown as PullRequestPayload,
          env,
          fetchImpl,
        );
      } catch (err) {
        // No check is posted, so a required check keeps waiting. GitHub shows this delivery as failed and can send it again.
        // Our privacy page says errors are logged without names, so only the status is kept.
        const status = err instanceof Error ? /HTTP (\d{3})/.exec(err.message)?.[1] : undefined;
        console.error(`botbadge: event not handled, ${status ? `GitHub answered ${status}` : 'no answer from GitHub'}`);
        return jsonResponse({ ok: false, error: 'GitHub could not be reached. Send this delivery again.' }, 502);
      }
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
