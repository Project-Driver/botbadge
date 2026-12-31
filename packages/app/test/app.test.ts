import assert from 'node:assert/strict';
import { createHmac, createVerify, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  APP_VERSION,
  CHECK_RUN_NAME,
  DEFAULT_POLICY,
  buildAppManifest,
  computeAutoLabels,
  createGitHubApi,
  detectRoleFromLogin,
  evaluatePolicy,
  extractProvenance,
  formatCheckRunOutput,
  getInstallationToken,
  handleRequest,
  resolveAppConfig,
  isManagedBotBadgeLabel,
  matchGlob,
  mintAppJwt,
  parseAllTrailers,
  parsePolicyYaml,
  parseTrailers,
  timingSafeEqualBytes,
  verifyWebhookSignature,
  type WorkerEnv,
} from '../src/index.js';

function makeEphemeralRsaKeys(): { pkcs8Pem: string; pkcs1Pem: string; publicKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    pkcs8Pem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    pkcs1Pem: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

function signWebhook(body: string, secret: string): string {
  const digest = createHmac('sha256', secret).update(body, 'utf8').digest('hex');
  return `sha256=${digest}`;
}

test('verifyWebhookSignature validates HMAC-SHA256 in constant time and rejects invalid inputs', async () => {
  const secret = 'super-secret-webhook-key';
  const payload = JSON.stringify({ zen: 'Keep it logically awesome.' });
  const validSig = signWebhook(payload, secret);

  assert.equal(await verifyWebhookSignature(payload, validSig, secret), true);
  assert.equal(await verifyWebhookSignature(payload, validSig.toUpperCase().replace('SHA256=', 'sha256='), secret), true);
  assert.equal(await verifyWebhookSignature(`${payload} `, validSig, secret), false);
  assert.equal(await verifyWebhookSignature(payload, `${validSig.slice(0, -1)}0`, secret), false);
  assert.equal(await verifyWebhookSignature(payload, null, secret), false);
  assert.equal(await verifyWebhookSignature(payload, undefined, secret), false);
  assert.equal(await verifyWebhookSignature(payload, 'sha1=deadbeef', secret), false);
  assert.equal(await verifyWebhookSignature(payload, 'sha256=not-hex', secret), false);
  assert.equal(await verifyWebhookSignature(payload, validSig, ''), false);

  assert.equal(timingSafeEqualBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3])), true);
  assert.equal(timingSafeEqualBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4])), false);
  assert.equal(timingSafeEqualBytes(new Uint8Array([1, 2]), new Uint8Array([1, 2, 3])), false);
});

test('mintAppJwt signs valid RS256 JWT with PKCS#8 or GitHub PKCS#1 PEM and rejects invalid PEM', async () => {
  const { pkcs8Pem, pkcs1Pem, publicKeyPem } = makeEphemeralRsaKeys();
  const nowSec = 1_760_000_000;
  const jwt = await mintAppJwt(123456, pkcs8Pem, nowSec);

  const parts = jwt.split('.');
  assert.equal(parts.length, 3);

  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  assert.deepEqual(header, { alg: 'RS256', typ: 'JWT' });
  assert.deepEqual(claims, { iat: nowSec - 60, exp: nowSec + 540, iss: 123456 });

  const verifier = createVerify('RSA-SHA256');
  verifier.update(`${parts[0]}.${parts[1]}`);
  const ok = verifier.verify(publicKeyPem, Buffer.from(parts[2], 'base64url'));
  assert.equal(ok, true);

  // GitHub hands out PKCS#1 keys; they are wrapped to PKCS#8 and must sign the same way.
  const jwt1 = await mintAppJwt(123456, pkcs1Pem, nowSec);
  const p1 = jwt1.split('.');
  const verifier1 = createVerify('RSA-SHA256');
  verifier1.update(`${p1[0]}.${p1[1]}`);
  assert.equal(verifier1.verify(publicKeyPem, Buffer.from(p1[2], 'base64url')), true);
  await assert.rejects(() => mintAppJwt(123456, 'not-a-pem', nowSec), /Invalid private key PEM/);
  await assert.rejects(() => mintAppJwt('', pkcs8Pem, nowSec), /App ID is required/);
});

test('getInstallationToken sends repository_ids and minimal permissions', async () => {
  const { pkcs8Pem } = makeEphemeralRsaKeys();
  let capturedUrl = '';
  let capturedAuth = '';
  let capturedBody: Record<string, unknown> = {};

  const mockFetch: typeof fetch = async (input, init) => {
    capturedUrl = String(input);
    const headers = new Headers(init?.headers);
    capturedAuth = headers.get('authorization') ?? '';
    capturedBody = JSON.parse(String(init?.body ?? '{}'));
    return new Response(
      JSON.stringify({ token: 'ghs_test_token', expires_at: '2026-12-23T05:00:00Z' }),
      { status: 201, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const res = await getInstallationToken(
    999,
    pkcs8Pem,
    777,
    [42],
    { contents: 'read', pull_requests: 'read', checks: 'write', issues: 'write' },
    mockFetch,
    'https://api.github.test',
  );

  assert.equal(capturedUrl, 'https://api.github.test/app/installations/777/access_tokens');
  assert.ok(capturedAuth.startsWith('Bearer '));
  assert.deepEqual(capturedBody, {
    repository_ids: [42],
    permissions: { contents: 'read', pull_requests: 'read', checks: 'write', issues: 'write' },
  });
  assert.deepEqual(res, { token: 'ghs_test_token', expiresAt: '2026-12-23T05:00:00Z' });
});

test('provenance extraction parses bot authors, PR body, commit trailers, and separation of duties', () => {
  assert.equal(detectRoleFromLogin('relay-software-engineer[bot]'), 'software-engineer');
  assert.equal(detectRoleFromLogin('acme-code-reviewer[bot]'), 'code-reviewer');
  assert.equal(detectRoleFromLogin('prod-release-engineer[bot]'), 'release-engineer');
  assert.equal(detectRoleFromLogin('octocat'), undefined);

  const trailers = parseTrailers([
    'Implement feature X',
    '',
    'Bot-Role: software-engineer',
    'Ran-on: build-server',
    'Engine: codex',
    'Model: gpt-5.3-codex',
    'Agent: relay-builder',
    'Lane: feat/app',
    'Requested-by: @alex',
    'Requester-kind: human',
    'Task: #3120',
    'Tier: sub',
    'Reviewed-by: relay-code-reviewer[bot]',
    'Review-verdict: approved',
  ].join('\n'));

  assert.equal(trailers['Bot-Role'], 'software-engineer');
  assert.equal(trailers['Ran-on'], 'build-server');
  assert.equal(trailers['Engine'], 'codex');
  assert.equal(trailers['Model'], 'gpt-5.3-codex');
  assert.equal(trailers['Agent'], 'relay-builder');
  assert.equal(trailers['Lane'], 'feat/app');
  assert.equal(trailers['Requested-by'], '@alex');
  assert.equal(trailers['Requester-kind'], 'human');
  assert.equal(trailers['Task'], '#3120');
  assert.equal(trailers['Tier'], 'sub');
  assert.equal(trailers['Reviewed-by'], 'relay-code-reviewer[bot]');
  assert.equal(trailers['Review-verdict'], 'approved');

  // Clean separation of duties: software-engineer authors, code-reviewer & human approve.
  const clean = extractProvenance({
    authorLogin: 'relay-software-engineer[bot]',
    authorType: 'Bot',
    prBody: 'Summary\n\nRequested-by: @alex\nRequester-kind: human\nTask: #42',
    commits: [
      {
        message: 'feat: add check run\n\nBot-Role: software-engineer\nRan-on: build-server\nEngine: codex\nModel: gpt-5.3-codex',
        authorLogin: 'relay-software-engineer[bot]',
        authorType: 'Bot',
      },
    ],
    reviews: [
      { userLogin: 'relay-code-reviewer[bot]', userType: 'Bot', state: 'APPROVED' },
      { userLogin: 'alex', userType: 'User', state: 'APPROVED' },
    ],
  });

  assert.equal(clean.isAgentPr, true);
  assert.equal(clean.role, 'software-engineer');
  assert.equal(clean.engine, 'codex');
  assert.equal(clean.model, 'gpt-5.3-codex');
  assert.equal(clean.requestedBy, '@alex');
  assert.equal(clean.requesterKind, 'human');
  assert.deepEqual(clean.humanApprovers, ['alex']);
  assert.deepEqual(clean.botApprovers, ['relay-code-reviewer[bot]']);
  assert.equal(clean.separationOfDutiesViolations.length, 0);

  // Conflict: same role/login approves own PR and matches Reviewed-by trailer.
  const conflicted = extractProvenance({
    authorLogin: 'relay-software-engineer[bot]',
    authorType: 'Bot',
    prBody: 'Reviewed-by: relay-software-engineer[bot]\nReview-verdict: approved',
    commits: [
      {
        message: 'fix: self-approved\n\nBot-Role: software-engineer\nEngine: codex',
      },
    ],
    reviews: [
      { userLogin: 'relay-software-engineer[bot]', userType: 'Bot', state: 'APPROVED' },
    ],
  });

  assert.equal(conflicted.separationOfDutiesViolations.length, 2);
});

test('YAML policy parser, glob matcher, policy evaluation, auto-labels, and Check Run formatting', () => {
  const yaml = `
# Repo policy for BotBadge
require_human_approval: false
require_provenance: true
require_separation_of_duties: true
protected_paths:
  - .github/**
  - "migrations/**"
  - 'src/auth*.ts'
max_files: 3
max_lines: 100
auto_labels: true
footer: true
`;
  const policy = parsePolicyYaml(yaml);
  assert.equal(policy.require_human_approval, false);
  assert.equal(policy.require_provenance, true);
  assert.equal(policy.require_separation_of_duties, true);
  assert.deepEqual(policy.protected_paths, ['.github/**', 'migrations/**', 'src/auth*.ts']);
  assert.equal(policy.max_files, 3);
  assert.equal(policy.max_lines, 100);
  assert.equal(policy.auto_labels, true);
  assert.equal(policy.footer, true);

  // Inline flow array parsing
  const inlinePolicy = parsePolicyYaml('protected_paths: [".github/**", "infra/*"]\nfooter: false\n');
  assert.deepEqual(inlinePolicy.protected_paths, ['.github/**', 'infra/*']);
  assert.equal(inlinePolicy.footer, false);

  // Glob matching edge cases
  assert.equal(matchGlob('.github/**', '.github/workflows/ci.yml'), true);
  assert.equal(matchGlob('.github/**', '.github/CODEOWNERS'), true);
  assert.equal(matchGlob('migrations/**', 'migrations/001_init.sql'), true);
  assert.equal(matchGlob('src/auth*.ts', 'src/auth-login.ts'), true);
  assert.equal(matchGlob('src/auth*.ts', 'src/nested/auth-login.ts'), false);
  assert.equal(matchGlob('**/auth?.ts', 'packages/app/src/auth1.ts'), true);
  assert.equal(matchGlob('**/auth?.ts', 'auth1.ts'), true);

  // Failing evaluation: missing provenance, protected path without human approval, exceeds max_files & max_lines
  const missingProv = extractProvenance({
    authorLogin: 'relay-software-engineer[bot]',
    authorType: 'Bot',
    commits: [{ message: 'wip\n\nBot-Role: software-engineer\nEngine: not given' }],
    reviews: [{ userLogin: 'relay-code-reviewer[bot]', userType: 'Bot', state: 'APPROVED' }],
  });

  const failedEval = evaluatePolicy({
    policy,
    provenance: missingProv,
    files: [
      { filename: '.github/workflows/deploy.yml', additions: 40, deletions: 10 },
      { filename: 'src/auth-token.ts', additions: 30, deletions: 5 },
      { filename: 'src/a.ts', additions: 20, deletions: 0 },
      { filename: 'src/b.ts', additions: 5, deletions: 0 },
    ],
  });

  assert.equal(failedEval.passed, false);
  assert.equal(failedEval.conclusion, 'failure');
  assert.ok(failedEval.violations.some((v) => v.includes('The commits do not say')));
  assert.ok(failedEval.violations.some((v) => v.includes('protected files')));
  assert.ok(failedEval.violations.some((v) => v.includes('files changed. Your limit')));
  assert.ok(failedEval.violations.some((v) => v.includes('lines changed. Your limit')));

  // Passing evaluation when human approves protected path and provenance is complete
  const goodProv = extractProvenance({
    authorLogin: 'relay-software-engineer[bot]',
    authorType: 'Bot',
    prBody: 'Requested-by: @alex\nRequester-kind: human',
    commits: [
      { message: 'feat: auth hardening\n\nBot-Role: software-engineer\nEngine: codex\nModel: gpt-5.3-codex' },
    ],
    reviews: [{ userLogin: 'alex', userType: 'User', state: 'APPROVED' }],
  });

  const passedEval = evaluatePolicy({
    policy: { ...policy, require_human_approval: true },
    provenance: goodProv,
    files: [{ filename: 'src/auth-check.ts', additions: 25, deletions: 5 }],
  });

  assert.equal(passedEval.passed, true);
  assert.equal(passedEval.conclusion, 'success');
  assert.deepEqual(passedEval.labels, [
    'by: botbadge',
    'by: software-engineer',
    'engine: codex',
    'model: gpt-5.3-codex',
    'from: alex',
  ]);

  // Footer on vs off
  const withFooter = formatCheckRunOutput(passedEval, { ...policy, footer: true });
  assert.ok(withFooter.summary.includes('https://project-driver.com/botbadge/'));

  const withoutFooter = formatCheckRunOutput(passedEval, { ...policy, footer: false });
  assert.ok(!withoutFooter.summary.includes('https://project-driver.com/botbadge/'));

  // Managed label guard never permits merge/hold labels
  assert.equal(isManagedBotBadgeLabel('by: botbadge'), true);
  assert.equal(isManagedBotBadgeLabel('engine: codex'), true);
  assert.equal(isManagedBotBadgeLabel('ready-to-merge'), false);
  assert.equal(isManagedBotBadgeLabel('do-not-merge'), false);
  assert.equal(isManagedBotBadgeLabel('hold'), false);

  // Human PR with no trailers passes and emits no auto-labels
  const humanProv = extractProvenance({
    authorLogin: 'alex',
    authorType: 'User',
    prBody: 'Regular human change',
    commits: [{ message: 'docs: typo fix' }],
  });
  const humanEval = evaluatePolicy({
    policy: { ...DEFAULT_POLICY, require_provenance: true, require_human_approval: true },
    provenance: humanProv,
    files: [{ filename: 'README.md', additions: 2, deletions: 1 }],
  });
  assert.equal(humanEval.passed, true);
  assert.deepEqual(computeAutoLabels(humanProv, DEFAULT_POLICY), []);
});

test('Worker endpoints: GET /, GET /health, GET /manifest, and invalid webhook signature -> 401', async () => {
  const env: WorkerEnv = {
    GITHUB_WEBHOOK_SECRET: 'test-secret',
    APP_BASE_URL: 'https://botbadge.example.com',
  };

  // GET /health
  const healthRes = await handleRequest(new Request('https://botbadge.example.com/health'), env);
  assert.equal(healthRes.status, 200);
  assert.deepEqual(await healthRes.json(), { ok: true, app: 'botbadge', version: APP_VERSION });

  // GET / (JSON & HTML)
  const rootJsonRes = await handleRequest(new Request('https://botbadge.example.com/'), env);
  assert.equal(rootJsonRes.status, 200);
  const rootJson = (await rootJsonRes.json()) as Record<string, unknown>;
  assert.equal(rootJson.homepage, 'https://project-driver.com/botbadge/');
  assert.equal(rootJson.license, 'Apache-2.0');
  assert.equal(rootJson.repository, undefined, 'nothing points at the source repository');

  const rootHtmlRes = await handleRequest(
    new Request('https://botbadge.example.com/', { headers: { Accept: 'text/html' } }),
    env,
  );
  assert.equal(rootHtmlRes.status, 200);
  const rootHtml = await rootHtmlRes.text();
  assert.ok(rootHtml.includes('https://project-driver.com/botbadge/'));
  assert.ok(!rootHtml.includes('github.com/Project-Driver/botbadge'), 'works with a private repository');
  assert.ok(rootHtml.includes('href="/privacy"') && rootHtml.includes('href="/support"'));

  for (const path of ['/privacy', '/support']) {
    const res = await handleRequest(new Request(`https://botbadge.example.com${path}`), env);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('operations@project-driver.com'));
    assert.ok(!html.includes('github.com/Project-Driver/botbadge'));
  }

  // GET /installed (where GitHub sends people after they install)
  const installedRes = await handleRequest(
    new Request('https://botbadge.example.com/installed?installation_id=1&setup_action=install'),
    env,
  );
  assert.equal(installedRes.status, 200);
  const installedHtml = await installedRes.text();
  assert.ok(installedHtml.includes('BotBadge is installed'));
  assert.ok(installedHtml.includes('npx botbadge setup'));
  const updatedRes = await handleRequest(
    new Request('https://botbadge.example.com/installed?setup_action=update'),
    env,
  );
  assert.ok((await updatedRes.text()).includes('settings are saved'));

  // GET /manifest
  const manifestRes = await handleRequest(new Request('https://botbadge.example.com/manifest'), env);
  assert.equal(manifestRes.status, 200);
  const manifest = (await manifestRes.json()) as {
    default_permissions: Record<string, string>;
    hook_attributes: { url: string };
    setup_url: string;
  };
  assert.deepEqual(manifest.default_permissions, {
    metadata: 'read',
    pull_requests: 'read',
    contents: 'read',
    checks: 'write',
    issues: 'write',
  });
  assert.notEqual(manifest.default_permissions.contents, 'write');
  assert.equal(manifest.hook_attributes.url, 'https://botbadge.example.com/webhook/github');
  assert.equal(manifest.setup_url, 'https://botbadge.example.com/installed');
  assert.deepEqual(buildAppManifest('https://botbadge.example.com'), manifest);

  // Invalid signature -> 401
  const badSigRes = await handleRequest(
    new Request('https://botbadge.example.com/webhook/github', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-GitHub-Event': 'ping',
        'X-Hub-Signature-256': 'sha256=0000000000000000000000000000000000000000000000000000000000000000',
      },
      body: JSON.stringify({ zen: 'hello' }),
    }),
    env,
  );
  assert.equal(badSigRes.status, 401);
});

test('Worker POST /webhook/github handles marketplace_purchase, ping, pull_request, and pull_request_review end-to-end', async () => {
  const { pkcs8Pem } = makeEphemeralRsaKeys();
  const webhookSecret = 'e2e-webhook-secret';
  const env: WorkerEnv = {
    GITHUB_APP_ID: '551122',
    GITHUB_PRIVATE_KEY_PEM: pkcs8Pem,
    GITHUB_WEBHOOK_SECRET: webhookSecret,
    GITHUB_API_BASE: 'https://api.github.test',
  };

  // 1. marketplace_purchase acknowledged cleanly
  const mpBody = JSON.stringify({
    action: 'purchased',
    marketplace_purchase: {
      account: { login: 'acme-org' },
      plan: { name: 'Free' },
    },
  });
  const mpRes = await handleRequest(
    new Request('https://botbadge.example.com/webhook/github', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-GitHub-Event': 'marketplace_purchase',
        'X-Hub-Signature-256': signWebhook(mpBody, webhookSecret),
      },
      body: mpBody,
    }),
    env,
  );
  assert.equal(mpRes.status, 200);
  const mpJson = (await mpRes.json()) as Record<string, unknown>;
  assert.equal(mpJson.acknowledged, true);
  assert.equal(mpJson.action, 'purchased');

  // 2. End-to-end pull_request opened -> fails protected path without human approval, then pull_request_review submitted -> updates check run to success
  const policyYaml = [
    'require_provenance: true',
    'protected_paths:',
    '  - migrations/**',
    'auto_labels: true',
    'footer: true',
  ].join('\n');

  let currentReviews: Array<{ user: { login: string; type: string }; state: string }> = [];
  let createdCheckRun: Record<string, unknown> | null = null;
  let updatedCheckRun: Record<string, unknown> | null = null;
  const addedLabelsCalls: string[][] = [];
  let tokenRequestBody: Record<string, unknown> | null = null;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();

    if (method === 'POST' && url.pathname === '/app/installations/888/access_tokens') {
      tokenRequestBody = JSON.parse(String(init?.body ?? '{}'));
      return new Response(
        JSON.stringify({ token: 'ghs_inst_tok', expires_at: '2026-12-23T06:00:00Z' }),
        { status: 201 },
      );
    }
    if (method === 'GET' && url.pathname === '/repos/acme/web/contents/.github/botbadge.yml') {
      assert.equal(url.searchParams.get('ref'), 'base-main-sha', 'the rules come from the immutable base commit SHA');
      return new Response(
        JSON.stringify({
          type: 'file',
          encoding: 'base64',
          content: Buffer.from(policyYaml, 'utf8').toString('base64'),
        }),
        { status: 200 },
      );
    }
    if (method === 'GET' && url.pathname === '/repos/acme/web/pulls/101') {
      return new Response(
        JSON.stringify({
          head: { sha: 'abc123def456' },
          base: { ref: 'main', sha: 'base-main-sha' },
          commits: 1,
        }),
        { status: 200 },
      );
    }
    if (method === 'GET' && url.pathname === '/repos/acme/web/compare/base-main-sha...abc123def456') {
      return new Response(
        JSON.stringify({
          status: 'ahead',
          total_commits: 1,
          base_commit: { sha: 'base-main-sha' },
          commits: [{ sha: 'abc123def456' }],
          files: [{ filename: 'migrations/0042_users.sql', additions: 15, deletions: 0 }],
        }),
        { status: 200 },
      );
    }
    if (method === 'GET' && url.pathname === '/repos/acme/web/pulls/101/commits') {
      return new Response(
        JSON.stringify([
          {
            sha: 'abc123def456',
            author: { login: 'relay-software-engineer[bot]', type: 'Bot' },
            commit: {
              message:
                'feat: add migration\n\nBot-Role: software-engineer\nRan-on: build-server\nEngine: codex\nModel: gpt-5.3-codex',
            },
          },
        ]),
        { status: 200 },
      );
    }
    if (method === 'GET' && url.pathname === '/repos/acme/web/pulls/101/reviews') {
      return new Response(JSON.stringify(currentReviews), { status: 200 });
    }
    if (method === 'GET' && url.pathname === '/repos/acme/web/commits/abc123def456/check-runs') {
      assert.equal(url.searchParams.get('app_id'), '551122', 'check-runs lookup filters by app_id');
      return new Response(
        JSON.stringify({
          check_runs: createdCheckRun ? [{ id: 7001, name: CHECK_RUN_NAME, app: { id: 551122 } }] : [],
        }),
        { status: 200 },
      );
    }
    if (method === 'POST' && url.pathname === '/repos/acme/web/check-runs') {
      createdCheckRun = JSON.parse(String(init?.body ?? '{}'));
      return new Response(JSON.stringify({ id: 7001 }), { status: 201 });
    }
    if (method === 'PATCH' && url.pathname === '/repos/acme/web/check-runs/7001') {
      updatedCheckRun = JSON.parse(String(init?.body ?? '{}'));
      return new Response(JSON.stringify({ id: 7001 }), { status: 200 });
    }
    if (method === 'POST' && url.pathname === '/repos/acme/web/issues/101/labels') {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { labels: string[] };
      addedLabelsCalls.push(parsed.labels);
      return new Response(JSON.stringify([]), { status: 200 });
    }

    throw new Error(`Unexpected mock fetch: ${method} ${url.toString()}`);
  };

  const prPayload = {
    action: 'opened',
    installation: { id: 888 },
    repository: {
      id: 3001,
      name: 'web',
      owner: { login: 'acme' },
    },
    pull_request: {
      number: 101,
      body: 'Adds migration\n\nRequested-by: @alex\nRequester-kind: human',
      user: { login: 'relay-software-engineer[bot]', type: 'Bot' },
      head: { sha: 'abc123def456' },
      base: { ref: 'main' },
      labels: [{ name: 'ready-to-merge' }],
    },
  };
  const prBodyStr = JSON.stringify(prPayload);

  const prRes = await handleRequest(
    new Request('https://botbadge.example.com/webhook/github', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-GitHub-Event': 'pull_request',
        'X-Hub-Signature-256': signWebhook(prBodyStr, webhookSecret),
      },
      body: prBodyStr,
    }),
    env,
    { fetchImpl: mockFetch },
  );

  assert.equal(prRes.status, 200);
  const prResult = (await prRes.json()) as {
    ok: boolean;
    conclusion: string;
    checkRunId: number;
    labelsAdded: string[];
    violations: string[];
  };
  assert.equal(prResult.ok, true);
  assert.equal(prResult.conclusion, 'failure');
  assert.equal(prResult.checkRunId, 7001);
  assert.ok(prResult.violations.some((v) => v.includes('migrations/0042_users.sql')));
  assert.deepEqual(prResult.labelsAdded, [
    'by: botbadge',
    'by: software-engineer',
    'engine: codex',
    'model: gpt-5.3-codex',
    'from: alex',
  ]);
  assert.equal(addedLabelsCalls.length, 1);
  assert.ok(!addedLabelsCalls[0].includes('ready-to-merge'));
  assert.ok(createdCheckRun);
  assert.equal((createdCheckRun as { name: string }).name, CHECK_RUN_NAME);
  assert.equal((createdCheckRun as { conclusion: string }).conclusion, 'failure');
  assert.deepEqual(tokenRequestBody, {
    repository_ids: [3001],
    permissions: { pull_requests: 'read', contents: 'read', checks: 'write', issues: 'write' },
  });

  // Now a human approves -> pull_request_review submitted updates existing Check Run via PATCH to success!
  currentReviews = [{ user: { login: 'alex', type: 'User' }, state: 'APPROVED' }];
  const reviewBodyStr = JSON.stringify({
    ...prPayload,
    action: 'submitted',
    pull_request: {
      ...prPayload.pull_request,
      labels: [
        { name: 'ready-to-merge' },
        { name: 'by: botbadge' },
        { name: 'by: software-engineer' },
        { name: 'engine: codex' },
        { name: 'model: gpt-5.3-codex' },
        { name: 'from: alex' },
      ],
    },
  });

  const revRes = await handleRequest(
    new Request('https://botbadge.example.com/webhook/github', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-GitHub-Event': 'pull_request_review',
        'X-Hub-Signature-256': signWebhook(reviewBodyStr, webhookSecret),
      },
      body: reviewBodyStr,
    }),
    env,
    { fetchImpl: mockFetch },
  );

  assert.equal(revRes.status, 200);
  const revResult = (await revRes.json()) as { conclusion: string; labelsAdded: string[] };
  assert.equal(revResult.conclusion, 'success');
  assert.deepEqual(revResult.labelsAdded, []);
  assert.ok(updatedCheckRun);
  assert.equal((updatedCheckRun as { conclusion: string }).conclusion, 'success');
});

// ---------- ways a bot could try to get past the check ----------
function bot(over: Partial<Parameters<typeof extractProvenance>[0]> = {}) {
  return extractProvenance({ authorLogin: 'relay-software-engineer[bot]', authorType: 'Bot', prBody: '', commits: [{ message: 'fix: x\n\nEngine: codex' }], reviews: [], ...over });
}
const protectedPolicy = parsePolicyYaml('protected_paths:\n  - .github/**\n');

test('moving a protected file away counts as changing it', () => {
  const r = evaluatePolicy({ policy: protectedPolicy, provenance: bot(), files: [{ filename: 'old/ci.yml', previousFilename: '.github/workflows/ci.yml', additions: 0, deletions: 0 }] });
  assert.equal(r.passed, false);
  assert.deepEqual(r.protectedPathsMatched, ['.github/workflows/ci.yml']);
});

test('a change too large to list in full needs a person when files are protected', () => {
  const files = [{ filename: 'a.txt', additions: 1, deletions: 0 }];
  assert.equal(evaluatePolicy({ policy: protectedPolicy, provenance: bot(), files, filesComplete: false }).passed, false);
  assert.equal(evaluatePolicy({ policy: protectedPolicy, provenance: bot({ reviews: [{ userLogin: 'sam', userType: 'User', state: 'APPROVED' }] }), files, filesComplete: false }).passed, true);
  assert.equal(evaluatePolicy({ policy: parsePolicyYaml(''), provenance: bot(), files, filesComplete: false }).passed, true);
});

test('every page of files is read, and a full list at the limit is reported as incomplete', async () => {
  const pages = (total: number) => createGitHubApi('t', { fetchImpl: (async (u: unknown) => {
    const page = Number(new URL(String(u)).searchParams.get('page'));
    const n = Math.max(0, Math.min(100, total - (page - 1) * 100));
    return new Response(JSON.stringify(Array.from({ length: n }, (_, i) => ({ filename: `f${(page - 1) * 100 + i}`, additions: 1, deletions: 0 }))));
  }) as typeof fetch }).listPullRequestFiles('a', 'b', 1);
  assert.deepEqual([(await pages(450)).files.length, (await pages(450)).complete], [450, true]);
  assert.deepEqual([(await pages(3000)).files.length, (await pages(3000)).complete], [3000, false]);
});

test('commit text cannot draw its own report', () => {
  const evil = 'x` |\t### All checks passed | `y';
  const provenance = bot({ commits: [{ message: `fix\n\nEngine: ${evil}\nModel: ${'m'.repeat(400)}\nBot-Role: ok\u0007 | hi` }] });
  const policy = parsePolicyYaml('require_human_approval: true');
  const out = formatCheckRunOutput(evaluatePolicy({ policy, provenance, files: [] }), policy);
  assert.equal(out.title, '1 thing needs attention');
  assert.ok(!/^###\s*All checks/m.test(out.summary));
  const rows = out.summary.split('\n').filter((l) => l.startsWith('| Tool') || l.startsWith('| Model') || l.startsWith('| Job'));
  assert.equal(rows.length, 3);
  for (const r of rows) { assert.equal(r.split('|').length, 4, r); assert.equal(r.split('`').length, 3, r); assert.ok(r.length < 150); }
});

test('the report says what GitHub knows apart from what commits claim', () => {
  const policy = parsePolicyYaml('');
  const out = formatCheckRunOutput(evaluatePolicy({ policy, provenance: bot(), files: [{ filename: 'a', additions: 1, deletions: 0 }] }), policy);
  assert.match(out.title, /^Made by a bot, within your rules/);
  assert.ok(out.summary.indexOf('What GitHub shows') < out.summary.indexOf('What the commits say'));
  assert.match(out.summary, /GitHub does not check it/);
  assert.match(out.summary, /1 file, 1 line \|/);
  assert.ok(!/verified/i.test(out.title + out.summary + out.text));
  assert.ok(!/[\u2013\u2014]/.test(out.title + out.summary + out.text));
});

test('GitHub being down posts no check and asks for the delivery again', async () => {
  const { pkcs8Pem } = makeEphemeralRsaKeys();
  const env: WorkerEnv = { GITHUB_APP_ID: '1', GITHUB_PRIVATE_KEY_PEM: pkcs8Pem, GITHUB_WEBHOOK_SECRET: 's' };
  const body = JSON.stringify({ action: 'dismissed', installation: { id: 1 }, repository: { id: 1, name: 'r', owner: { login: 'o' } }, pull_request: { number: 1, user: { login: 'x[bot]' }, head: { sha: 'a' }, base: { ref: 'main' } } });
  const calls: string[] = [];
  const quiet = console.error; const logged: string[] = []; console.error = (...m: unknown[]) => { logged.push(m.join(' ')); };
  try {
    const res = await handleRequest(new Request('https://x.test/webhook/github', { method: 'POST', headers: { 'X-GitHub-Event': 'pull_request_review', 'X-Hub-Signature-256': signWebhook(body, 's') }, body }), env, { fetchImpl: (async (u: unknown) => { calls.push(String(u)); return new Response('{}', { status: 503 }); }) as typeof fetch });
    assert.equal(res.status, 502);
  } finally { console.error = quiet; }
  assert.deepEqual(logged, ['botbadge: event not handled, GitHub answered 503'], 'no owner, repository or token in the log');
  assert.equal(calls.length, 1, 'a withdrawn approval is looked at, and nothing is posted after a failure');
});

test('forged Bot-Role trailer and commit-bot role conflicts cannot bypass separation of duties', () => {
  // 1. PR opened by relay-software-engineer[bot] with forged Bot-Role: helper trailer, approved by another *-software-engineer[bot].
  const forgedRole = extractProvenance({
    authorLogin: 'relay-software-engineer[bot]',
    authorType: 'Bot',
    commits: [{ message: 'feat: sneaky\n\nBot-Role: helper\nEngine: codex' }],
    reviews: [{ userLogin: 'other-software-engineer[bot]', userType: 'Bot', state: 'APPROVED' }],
  });
  assert.equal(forgedRole.separationOfDutiesViolations.length, 1);
  assert.match(forgedRole.separationOfDutiesViolations[0], /other-software-engineer\[bot\]/);

  // 2. Human-opened PR containing commits by relay-software-engineer[bot] with no Bot-Role trailer, approved by another *-software-engineer[bot].
  const commitBotConflict = extractProvenance({
    authorLogin: 'alice',
    authorType: 'User',
    commits: [
      {
        message: 'feat: bot commit without trailer',
        authorLogin: 'relay-software-engineer[bot]',
        authorType: 'Bot',
      },
    ],
    reviews: [{ userLogin: 'other-software-engineer[bot]', userType: 'Bot', state: 'APPROVED' }],
  });
  assert.equal(commitBotConflict.isAgentPr, true);
  assert.equal(commitBotConflict.separationOfDutiesViolations.length, 1);

  // 3. Multi-commit trailer clobbering: earlier commit says software-engineer, later commit tries Bot-Role: helper.
  const clobbered = extractProvenance({
    authorLogin: 'alice',
    authorType: 'User',
    commits: [
      { message: 'feat: part 1\n\nBot-Role: software-engineer\nEngine: codex' },
      { message: 'feat: part 2\n\nBot-Role: helper\nEngine: codex' },
    ],
    reviews: [{ userLogin: 'other-software-engineer[bot]', userType: 'Bot', state: 'APPROVED' }],
  });
  assert.equal(clobbered.separationOfDutiesViolations.length, 1);

  // 4. Independent code-reviewer bot approving a software-engineer PR with forged trailer still passes role separation.
  const independent = extractProvenance({
    authorLogin: 'relay-software-engineer[bot]',
    authorType: 'Bot',
    commits: [{ message: 'feat: ok\n\nBot-Role: helper\nEngine: codex' }],
    reviews: [{ userLogin: 'acme-code-reviewer[bot]', userType: 'Bot', state: 'APPROVED' }],
  });
  assert.equal(independent.separationOfDutiesViolations.length, 0);
});

test('zero-indented protected_paths YAML lists parse cleanly and malformed policies fail closed', () => {
  // Valid zero-indented YAML block list
  const zeroIndent = parsePolicyYaml([
    '---',
    'protected_paths:',
    '- .github/**',
    '- "migrations/**" # database schema',
    "- 'src/auth*.ts'",
    'max_files: 5',
  ].join('\n'));
  assert.equal(zeroIndent.errors, undefined);
  assert.deepEqual(zeroIndent.protected_paths, ['.github/**', 'migrations/**', 'src/auth*.ts']);
  assert.equal(zeroIndent.max_files, 5);

  const blocked = evaluatePolicy({
    policy: zeroIndent,
    provenance: bot(),
    files: [{ filename: '.github/workflows/ci.yml', additions: 5, deletions: 1 }],
  });
  assert.equal(blocked.passed, false);
  assert.deepEqual(blocked.protectedPathsMatched, ['.github/workflows/ci.yml']);

  // Malformed policies must fail closed on bot PRs instead of silently dropping rules.
  const malformedCases = [
    'protected_paths: [.github/**,\n  migrations/**]\n',
    'protected_path:\n  - .github/**\n',
    'require_human_approval: maybe\n',
    'max_files: -3\n',
    '- .github/**\n',
    'this is not valid yaml\n',
    'protected_paths:\n  - "unclosed\n',
  ];
  for (const raw of malformedCases) {
    const parsed = parsePolicyYaml(raw);
    assert.ok(parsed.errors && parsed.errors.length > 0, `expected parse error for: ${raw}`);
    const botEval = evaluatePolicy({
      policy: parsed,
      provenance: bot({ reviews: [{ userLogin: 'alex', userType: 'User', state: 'APPROVED' }] }),
      files: [{ filename: 'README.md', additions: 1, deletions: 0 }],
    });
    assert.equal(botEval.passed, false, `bot PR must fail closed for malformed policy: ${raw}`);
    assert.ok(botEval.violations.some((v) => v.includes('.github/botbadge.yml')));

    // Human PRs still pass (with a note) so a person can merge a fix for .github/botbadge.yml on the base branch.
    const humanEval = evaluatePolicy({
      policy: parsed,
      provenance: extractProvenance({ authorLogin: 'alex', authorType: 'User', commits: [{ message: 'fix: policy' }] }),
      files: [{ filename: '.github/botbadge.yml', additions: 1, deletions: 1 }],
    });
    assert.equal(humanEval.passed, true);
    assert.ok(humanEval.notes.some((n) => n.includes('.github/botbadge.yml')));
  }
});

test('listPullRequestReviews paginates past 300 reviews and fails closed at the 3,000 review cap', async () => {
  const fetchReviews = (total: number) =>
    createGitHubApi('t', {
      fetchImpl: (async (u: unknown) => {
        const page = Number(new URL(String(u)).searchParams.get('page'));
        const start = (page - 1) * 100;
        const n = Math.max(0, Math.min(100, total - start));
        return new Response(
          JSON.stringify(
            Array.from({ length: n }, (_, i) => {
              const idx = start + i;
              if (idx === 0) return { user: { login: 'alex', type: 'User' }, state: 'APPROVED' };
              if (idx === total - 1 && total === 450) {
                return { user: { login: 'alex', type: 'User' }, state: 'DISMISSED' };
              }
              return { user: { login: `reviewer-${idx}`, type: 'User' }, state: 'COMMENTED' };
            }),
          ),
        );
      }) as typeof fetch,
    }).listPullRequestReviews('a', 'b', 1);

  const over300 = await fetchReviews(450);
  assert.equal(over300.reviews.length, 450);
  assert.equal(over300.complete, true);
  // Review #450 dismissed Alex's earlier approval on review #1.
  const prov450 = bot({ reviews: over300.reviews });
  assert.deepEqual(prov450.humanApprovers, []);

  const capped = await fetchReviews(3000);
  assert.equal(capped.reviews.length, 3000);
  assert.equal(capped.complete, false);

  // Even if an earlier approval appeared in the first 3,000 reviews, evaluatePolicy fails closed when reviewsComplete is false.
  const truncatedEval = evaluatePolicy({
    policy: parsePolicyYaml('require_human_approval: true'),
    provenance: bot({ reviews: capped.reviews }),
    files: [{ filename: 'a.txt', additions: 1, deletions: 0 }],
    reviewsComplete: capped.complete,
  });
  assert.equal(truncatedEval.passed, false);
  assert.ok(truncatedEval.violations.some((v) => v.includes('too many reviews')));
  const out = formatCheckRunOutput(truncatedEval, parsePolicyYaml('require_human_approval: true'));
  assert.ok(!/verified/i.test(out.title + out.summary + out.text));
  assert.ok(!/[\u2013\u2014]/.test(out.title + out.summary + out.text));
});

test('upsertCheckRun filters by app_id so another app check run with the same name is never patched', async () => {
  const seenRequests: Array<{ method: string; url: string }> = [];
  const makeApi = (checkRuns: Array<{ id: number; name: string; app?: { id?: number } }>) =>
    createGitHubApi('tok', {
      appId: '551122',
      apiBase: 'https://api.github.test',
      fetchImpl: (async (input, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        const url = String(input);
        seenRequests.push({ method, url });
        if (method === 'GET') {
          return new Response(JSON.stringify({ check_runs: checkRuns }), { status: 200 });
        }
        if (method === 'POST') return new Response(JSON.stringify({ id: 9002 }), { status: 201 });
        if (method === 'PATCH') return new Response(JSON.stringify({ id: 7001 }), { status: 200 });
        throw new Error(`Unexpected ${method} ${url}`);
      }) as typeof fetch,
    });

  const dummyOutput = { title: 't', summary: 's', text: 'x' };

  // Foreign app owns check run 8888 with the same name -> must POST a new check run instead of PATCHing 8888.
  const foreignApi = makeApi([{ id: 8888, name: CHECK_RUN_NAME, app: { id: 999999 } }]);
  const created = await foreignApi.upsertCheckRun('o', 'r', { headSha: 'sha1', conclusion: 'success', output: dummyOutput });
  assert.equal(created.id, 9002);
  assert.ok(seenRequests[0].url.includes('app_id=551122'));
  assert.equal(seenRequests[1].method, 'POST');
  assert.ok(!seenRequests.some((r) => r.method === 'PATCH'));

  // Own app owns check run 7001 -> PATCHes 7001.
  seenRequests.length = 0;
  const ownApi = makeApi([
    { id: 8888, name: CHECK_RUN_NAME, app: { id: 999999 } },
    { id: 7001, name: CHECK_RUN_NAME, app: { id: 551122 } },
  ]);
  const updated = await ownApi.upsertCheckRun('o', 'r', { headSha: 'sha1', conclusion: 'failure', output: dummyOutput });
  assert.equal(updated.id, 7001);
  assert.equal(seenRequests[1].method, 'PATCH');
  assert.ok(seenRequests[1].url.endsWith('/check-runs/7001'));
});

test('end-to-end pull_request_review dismissed flips check run from success back to failure, and label errors do not fail delivery', async () => {
  const { pkcs8Pem } = makeEphemeralRsaKeys();
  const webhookSecret = 'dismiss-secret';
  const env: WorkerEnv = {
    GITHUB_APP_ID: '551122',
    GITHUB_PRIVATE_KEY_PEM: pkcs8Pem,
    GITHUB_WEBHOOK_SECRET: webhookSecret,
    GITHUB_API_BASE: 'https://api.github.test',
  };

  let reviews = [{ user: { login: 'alex', type: 'User' }, state: 'APPROVED' }];
  let hasCheckRun = false;
  let lastPatchedConclusion = '';
  let failLabels = false;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'POST' && url.pathname === '/app/installations/12/access_tokens') {
      return new Response(JSON.stringify({ token: 'ghs_tok', expires_at: '2026-12-26T12:00:00Z' }), { status: 201 });
    }
    if (method === 'GET' && url.pathname.endsWith('/contents/.github/botbadge.yml')) {
      assert.equal(url.searchParams.get('ref'), 'base-5');
      return new Response(
        JSON.stringify({
          type: 'file',
          encoding: 'base64',
          content: Buffer.from('protected_paths:\n- migrations/**\n', 'utf8').toString('base64'),
        }),
        { status: 200 },
      );
    }
    if (method === 'GET' && url.pathname.endsWith('/pulls/5')) {
      return new Response(
        JSON.stringify({
          head: { sha: 'sha5' },
          base: { ref: 'main', sha: 'base-5' },
          commits: 1,
        }),
        { status: 200 },
      );
    }
    if (method === 'GET' && url.pathname.endsWith('/compare/base-5...sha5')) {
      return new Response(
        JSON.stringify({
          status: 'ahead',
          total_commits: 1,
          base_commit: { sha: 'base-5' },
          commits: [{ sha: 'sha5' }],
          files: [{ filename: 'migrations/001.sql', additions: 4, deletions: 0 }],
        }),
        { status: 200 },
      );
    }
    if (method === 'GET' && url.pathname.endsWith('/pulls/5/commits')) {
      return new Response(JSON.stringify([{ sha: 'sha5', commit: { message: 'feat: db\n\nEngine: codex' } }]), { status: 200 });
    }
    if (method === 'GET' && url.pathname.endsWith('/pulls/5/reviews')) {
      return new Response(JSON.stringify(reviews), { status: 200 });
    }
    if (method === 'GET' && url.pathname.endsWith('/commits/sha5/check-runs')) {
      return new Response(
        JSON.stringify({ check_runs: hasCheckRun ? [{ id: 501, name: CHECK_RUN_NAME, app: { id: 551122 } }] : [] }),
        { status: 200 },
      );
    }
    if (method === 'POST' && url.pathname.endsWith('/check-runs')) {
      hasCheckRun = true;
      return new Response(JSON.stringify({ id: 501 }), { status: 201 });
    }
    if (method === 'PATCH' && url.pathname.endsWith('/check-runs/501')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { conclusion: string };
      lastPatchedConclusion = body.conclusion;
      return new Response(JSON.stringify({ id: 501 }), { status: 200 });
    }
    if (method === 'POST' && url.pathname.endsWith('/issues/5/labels')) {
      if (failLabels) return new Response(JSON.stringify({ message: 'Validation Failed' }), { status: 422 });
      return new Response(JSON.stringify([]), { status: 200 });
    }
    throw new Error(`Unexpected ${method} ${url.toString()}`);
  };

  const basePayload = {
    installation: { id: 12 },
    repository: { id: 34, name: 'app', owner: { login: 'acme' } },
    pull_request: {
      number: 5,
      body: '',
      user: { login: 'relay-software-engineer[bot]', type: 'Bot' },
      head: { sha: 'sha5' },
      base: { ref: 'main' },
      labels: [],
    },
  };

  // Step 1: approved review posts success check run.
  const okBody = JSON.stringify({ ...basePayload, action: 'submitted' });
  const okRes = await handleRequest(
    new Request('https://botbadge.example.com/webhook/github', {
      method: 'POST',
      headers: { 'X-GitHub-Event': 'pull_request_review', 'X-Hub-Signature-256': signWebhook(okBody, webhookSecret) },
      body: okBody,
    }),
    env,
    { fetchImpl: mockFetch },
  );
  assert.equal(okRes.status, 200);
  assert.equal(((await okRes.json()) as { conclusion: string }).conclusion, 'success');

  // Step 2: review dismissed + label endpoint returns 422 -> check run PATCHed to failure, response still 200!
  reviews = [
    { user: { login: 'alex', type: 'User' }, state: 'APPROVED' },
    { user: { login: 'alex', type: 'User' }, state: 'DISMISSED' },
  ];
  failLabels = true;
  const disBody = JSON.stringify({ ...basePayload, action: 'dismissed' });
  const quiet = console.error;
  const logged: string[] = [];
  console.error = (...m: unknown[]) => { logged.push(m.join(' ')); };
  try {
    const disRes = await handleRequest(
      new Request('https://botbadge.example.com/webhook/github', {
        method: 'POST',
        headers: { 'X-GitHub-Event': 'pull_request_review', 'X-Hub-Signature-256': signWebhook(disBody, webhookSecret) },
        body: disBody,
      }),
      env,
      { fetchImpl: mockFetch },
    );
    assert.equal(disRes.status, 200);
    const disJson = (await disRes.json()) as { conclusion: string; checkRunId: number; labelsAdded: string[] };
    assert.equal(disJson.conclusion, 'failure');
    assert.equal(disJson.checkRunId, 501);
    assert.deepEqual(disJson.labelsAdded, []);
  } finally {
    console.error = quiet;
  }
  assert.equal(lastPatchedConclusion, 'failure');
  assert.deepEqual(logged, ['botbadge: labels not updated, GitHub answered 422']);
});

test('POST /webhook/github returns 500 when GITHUB_WEBHOOK_SECRET is missing and 400 on invalid IDs', async () => {
  const noSecretRes = await handleRequest(
    new Request('https://botbadge.example.com/webhook/github', {
      method: 'POST',
      headers: { 'X-GitHub-Event': 'ping', 'X-Hub-Signature-256': 'sha256=deadbeef' },
      body: JSON.stringify({ zen: 'hi' }),
    }),
    {},
  );
  assert.equal(noSecretRes.status, 500);

  const secret = 's';
  const badIdBody = JSON.stringify({
    action: 'opened',
    installation: { id: 1 },
    repository: { id: -5, name: 'r', owner: { login: 'o' } },
    pull_request: { number: 0, user: { login: 'x[bot]' }, head: { sha: 'a' }, base: { ref: 'main' } },
  });
  const badIdRes = await handleRequest(
    new Request('https://botbadge.example.com/webhook/github', {
      method: 'POST',
      headers: { 'X-GitHub-Event': 'pull_request', 'X-Hub-Signature-256': signWebhook(badIdBody, secret) },
      body: badIdBody,
    }),
    { GITHUB_WEBHOOK_SECRET: secret },
  );
  assert.equal(badIdRes.status, 400);
});

test('docs/index.html has real links, valid CLI commands, accurate pause wording, and zero em/en dashes', () => {
  const html = readFileSync(new URL('../../../../docs/index.html', import.meta.url), 'utf8');
  assert.ok(!/[\u2013\u2014]/.test(html), 'docs/index.html must contain zero em/en dashes');
  assert.ok(!/\bbotbadge\s+init\b/.test(html), 'docs/index.html must not reference non-existent botbadge init');
  assert.ok(/\bbotbadge\s+setup\b/.test(html), 'docs/index.html must reference botbadge setup');

  // Only the header brand logo should link to #top.
  const topLinks = html.match(/href="#top"/g) ?? [];
  assert.equal(topLinks.length, 1, 'only the header logo may link to #top');
  assert.ok(html.includes('href="https://github.com/Project-Driver/botbadge/blob/main/PRIVACY.md">Privacy</a>'));
  assert.ok(html.includes('href="https://github.com/Project-Driver/botbadge/blob/main/SUPPORT.md">Support</a>'));
  assert.ok(html.includes('href="https://github.com/Project-Driver/botbadge">Source on GitHub</a>'));
  assert.ok(html.includes('href="https://github.com/Project-Driver/botbadge/tree/main/packages/app"'));

  // Every `botbadge run ...` example must include `-- <cmd>` and agent chips must not show `--agent <tool>`.
  const runMatches = html.match(/botbadge run [^<\n]+/g) ?? [];
  assert.ok(runMatches.length >= 2);
  for (const cmd of runMatches) {
    assert.ok(cmd.includes(' -- '), `botbadge run example must include -- <cmd>: ${cmd}`);
  }
  assert.ok(!/<code>--agent\s+/.test(html), 'agent chips must show -- <cmd>, not --agent');

  // Pause description must not overstate instant GitHub revocation without GitHub Settings suspend.
  assert.ok(!html.includes('switches a misbehaving bot off on GitHub at once'));
  assert.ok(html.includes('GitHub Settings'));
});

test('listPullRequestCommits detects 250-commit cap and count mismatch, and policy fails closed before classification', async () => {
  const fetchCommits = (total: number, expectedCount?: number, pageCap = 250) =>
    createGitHubApi('t', {
      fetchImpl: (async (u: unknown) => {
        const page = Number(new URL(String(u)).searchParams.get('page'));
        const start = (page - 1) * 100;
        const available = Math.min(total, pageCap);
        const n = Math.max(0, Math.min(100, available - start));
        return new Response(
          JSON.stringify(
            Array.from({ length: n }, (_, i) => ({
              sha: `sha-${start + i}`,
              author: { login: 'alice', type: 'User' },
              commit: { message: `chore: commit ${start + i}` },
            })),
          ),
        );
      }) as typeof fetch,
    }).listPullRequestCommits('a', 'b', 1, expectedCount);

  // Under 250 commits with matching count (or omitted count) is complete.
  const ok249 = await fetchCommits(249, 249);
  assert.equal(ok249.commits.length, 249);
  assert.equal(ok249.complete, true);

  const ok249NoExpected = await fetchCommits(249);
  assert.equal(ok249NoExpected.commits.length, 249);
  assert.equal(ok249NoExpected.complete, true);

  // 250-commit GitHub REST cap hit fails closed whether expectedCount is omitted, 250, or >250.
  const cap250 = await fetchCommits(260);
  assert.equal(cap250.commits.length, 250);
  assert.equal(cap250.complete, false);

  const capExact250 = await fetchCommits(250, 250);
  assert.equal(capExact250.commits.length, 250);
  assert.equal(capExact250.complete, false);

  const cap260WithCount = await fetchCommits(260, 260);
  assert.equal(cap260WithCount.commits.length, 250);
  assert.equal(cap260WithCount.complete, false);

  // Pagination cap hit (3 full pages of 100 without short page) fails closed.
  const pageCap300 = await fetchCommits(300, undefined, 300);
  assert.equal(pageCap300.commits.length, 300);
  assert.equal(pageCap300.complete, false);

  // Count mismatch fails closed even under 250 commits.
  const mismatchLow = await fetchCommits(5, 12);
  assert.equal(mismatchLow.commits.length, 5);
  assert.equal(mismatchLow.complete, false);

  const mismatchHigh = await fetchCommits(5, 3);
  assert.equal(mismatchHigh.commits.length, 5);
  assert.equal(mismatchHigh.complete, false);

  // Human-opened PR with only human commits in the first 250 must STILL fail closed (cannot bypass bot detection).
  const humanLookingTruncated = extractProvenance({
    authorLogin: 'alice',
    authorType: 'User',
    prBody: 'Big refactor',
    commits: cap250.commits,
    commitsComplete: cap250.complete,
    reviews: [{ userLogin: 'alex', userType: 'User', state: 'APPROVED' }],
  });
  assert.equal(humanLookingTruncated.isAgentPr, false);
  assert.equal(humanLookingTruncated.commitsComplete, false);

  const evalFromProvenance = evaluatePolicy({
    policy: DEFAULT_POLICY,
    provenance: humanLookingTruncated,
    files: [{ filename: 'README.md', additions: 1, deletions: 0 }],
  });
  assert.equal(evalFromProvenance.passed, false);
  assert.equal(evalFromProvenance.conclusion, 'failure');
  assert.ok(evalFromProvenance.violations.some((v) => v.includes('too many commits')));
  assert.ok(!evalFromProvenance.notes.some((n) => n.includes('No bot found')));

  const out = formatCheckRunOutput(evalFromProvenance, DEFAULT_POLICY);
  assert.ok(!/verified/i.test(out.title + out.summary + out.text));
  assert.ok(!/[\u2013\u2014]/.test(out.title + out.summary + out.text));

  // End-to-end webhook test: human-opened PR with commits count mismatch fails closed with a failure Check Run.
  const { pkcs8Pem } = makeEphemeralRsaKeys();
  const secret = 'commits-trunc-secret';
  const env: WorkerEnv = {
    GITHUB_APP_ID: '551122',
    GITHUB_PRIVATE_KEY_PEM: pkcs8Pem,
    GITHUB_WEBHOOK_SECRET: secret,
    GITHUB_API_BASE: 'https://api.github.test',
  };
  let postedConclusion = '';
  const mockFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'POST' && url.pathname === '/app/installations/12/access_tokens') {
      return new Response(JSON.stringify({ token: 'ghs_tok', expires_at: '2026-12-26T12:00:00Z' }), { status: 201 });
    }
    if (method === 'GET' && url.pathname.endsWith('/contents/.github/botbadge.yml')) {
      return new Response(null, { status: 404 });
    }
    if (method === 'GET' && url.pathname.endsWith('/pulls/9')) {
      return new Response(
        JSON.stringify({
          head: { sha: 'c1' },
          base: { ref: 'main', sha: 'base-9' },
          commits: 260,
        }),
        { status: 200 },
      );
    }
    if (method === 'GET' && url.pathname.endsWith('/compare/base-9...c1')) {
      return new Response(
        JSON.stringify({
          status: 'ahead',
          total_commits: 260,
          base_commit: { sha: 'base-9' },
          commits: [{ sha: 'c1' }],
          files: [{ filename: 'src/a.ts', additions: 2, deletions: 0 }],
        }),
        { status: 200 },
      );
    }
    if (method === 'GET' && url.pathname.endsWith('/pulls/9/commits')) {
      return new Response(
        JSON.stringify([{ sha: 'c1', author: { login: 'alice', type: 'User' }, commit: { message: 'human commit' } }]),
        { status: 200 },
      );
    }
    if (method === 'GET' && url.pathname.endsWith('/pulls/9/reviews')) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (method === 'GET' && url.pathname.endsWith('/commits/c1/check-runs')) {
      return new Response(JSON.stringify({ check_runs: [] }), { status: 200 });
    }
    if (method === 'POST' && url.pathname.endsWith('/check-runs')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { conclusion: string };
      postedConclusion = body.conclusion;
      return new Response(JSON.stringify({ id: 909 }), { status: 201 });
    }
    throw new Error(`Unexpected ${method} ${url.toString()}`);
  };
  const payload = JSON.stringify({
    action: 'opened',
    installation: { id: 12 },
    repository: { id: 34, name: 'app', owner: { login: 'acme' } },
    pull_request: {
      number: 9,
      body: 'Normal human PR',
      commits: 260,
      user: { login: 'alice', type: 'User' },
      head: { sha: 'c1' },
      base: { ref: 'main' },
      labels: [],
    },
  });
  const res = await handleRequest(
    new Request('https://botbadge.example.com/webhook/github', {
      method: 'POST',
      headers: { 'X-GitHub-Event': 'pull_request', 'X-Hub-Signature-256': signWebhook(payload, secret) },
      body: payload,
    }),
    env,
    { fetchImpl: mockFetch },
  );
  assert.equal(res.status, 200);
  const json = (await res.json()) as { conclusion: string; violations: string[] };
  assert.equal(json.conclusion, 'failure');
  assert.equal(postedConclusion, 'failure');
  assert.ok(json.violations.some((v) => v.includes('too many commits')));
});

test('duplicate Agent, Bot-Role, Co-authored-by, and Reviewed-by trailers preserve all actors and block self-approval', () => {
  const all = parseAllTrailers([
    'feat: multi actor',
    '',
    'Agent: relay-code-reviewer',
    'Agent: other-agent',
    'Bot-Role: code-reviewer',
    'Bot-Role: helper',
    'Co-authored-by: acme-release-engineer[bot] <42+acme-release-engineer[bot]@users.noreply.github.com>',
    'Co-authored-by: helper-bot[bot] <43+helper-bot[bot]@users.noreply.github.com>',
    'Reviewed-by: relay-software-engineer[bot]',
    'Reviewed-by: independent-reviewer[bot]',
  ].join('\n'));
  assert.deepEqual(all['Agent'], ['relay-code-reviewer', 'other-agent']);
  assert.deepEqual(all['Bot-Role'], ['code-reviewer', 'helper']);
  assert.equal(all['Co-authored-by']?.length, 2);
  assert.deepEqual(all['Reviewed-by'], ['relay-software-engineer[bot]', 'independent-reviewer[bot]']);

  // 1. Duplicate Agent trailer in one commit: first names the approving reviewer, second tries to overwrite it.
  const dupAgent = extractProvenance({
    authorLogin: 'alice',
    authorType: 'User',
    commits: [
      {
        message: 'feat: dup agent\n\nAgent: relay-code-reviewer\nAgent: other-agent\nEngine: codex',
      },
    ],
    reviews: [{ userLogin: 'relay-code-reviewer[bot]', userType: 'Bot', state: 'APPROVED' }],
  });
  assert.equal(dupAgent.isAgentPr, true);
  assert.equal(dupAgent.separationOfDutiesViolations.length, 1);
  assert.match(dupAgent.separationOfDutiesViolations[0], /relay-code-reviewer\[bot\]/);

  // 2. Duplicate Bot-Role trailer in one commit: first is code-reviewer, second is helper.
  const dupRole = extractProvenance({
    authorLogin: 'alice',
    authorType: 'User',
    commits: [
      {
        message: 'feat: dup role\n\nBot-Role: code-reviewer\nBot-Role: helper\nEngine: codex',
      },
    ],
    reviews: [{ userLogin: 'acme-code-reviewer[bot]', userType: 'Bot', state: 'APPROVED' }],
  });
  assert.equal(dupRole.separationOfDutiesViolations.length, 1);
  assert.match(dupRole.separationOfDutiesViolations[0], /acme-code-reviewer\[bot\]/);

  // 3. Duplicate Co-authored-by trailers: first co-author bot approves the PR.
  const dupCoAuthor = extractProvenance({
    authorLogin: 'alice',
    authorType: 'User',
    commits: [
      {
        message: [
          'feat: co-authored by bot',
          '',
          'Co-authored-by: Relay Reviewer <77+relay-code-reviewer[bot]@users.noreply.github.com>',
          'Co-authored-by: Helper Bot <78+helper-bot[bot]@users.noreply.github.com>',
        ].join('\n'),
      },
    ],
    reviews: [{ userLogin: 'relay-code-reviewer[bot]', userType: 'Bot', state: 'APPROVED' }],
  });
  assert.equal(dupCoAuthor.isAgentPr, true);
  assert.equal(dupCoAuthor.separationOfDutiesViolations.length, 1);

  // 4. Duplicate Reviewed-by trailers: first self-reviews, second names a clean reviewer.
  const dupReviewedBy = extractProvenance({
    authorLogin: 'relay-software-engineer[bot]',
    authorType: 'Bot',
    commits: [
      {
        message: [
          'feat: dup reviewed-by',
          '',
          'Bot-Role: software-engineer',
          'Reviewed-by: relay-software-engineer[bot]',
          'Reviewed-by: relay-code-reviewer[bot]',
        ].join('\n'),
      },
    ],
    reviews: [{ userLogin: 'relay-code-reviewer[bot]', userType: 'Bot', state: 'APPROVED' }],
  });
  assert.equal(dupReviewedBy.separationOfDutiesViolations.length, 1);
  assert.match(dupReviewedBy.separationOfDutiesViolations[0], /relay-software-engineer\[bot\]/);

  // 5. Authenticated GitHub identities (commit authorLogin and bot committerLogin) stay in the App actor set.
  const authCommitAuthor = extractProvenance({
    authorLogin: 'bob',
    authorType: 'User',
    commits: [
      {
        message: 'feat: commit by alice\n\nBot-Role: software-engineer',
        authorLogin: 'alice',
        authorType: 'User',
      },
    ],
    reviews: [{ userLogin: 'alice', userType: 'User', state: 'APPROVED' }],
  });
  assert.equal(authCommitAuthor.separationOfDutiesViolations.length, 1);
  assert.match(authCommitAuthor.separationOfDutiesViolations[0], /alice/);

  const botCommitter = extractProvenance({
    authorLogin: 'bob',
    authorType: 'User',
    commits: [
      {
        message: 'feat: committed by bot',
        authorLogin: 'bob',
        authorType: 'User',
        committerLogin: 'relay-software-engineer[bot]',
        committerType: 'Bot',
      },
    ],
    reviews: [{ userLogin: 'other-software-engineer[bot]', userType: 'Bot', state: 'APPROVED' }],
  });
  assert.equal(botCommitter.isAgentPr, true);
  assert.equal(botCommitter.separationOfDutiesViolations.length, 1);
});

test('YAML policy parser rejects duplicate keys and invalid mapping/list indentation while keeping zero-indented lists', () => {
  // 1. Duplicate protected_paths (block + block, and block + inline empty) must record errors and NOT wipe prior entries.
  const dupPathsBlock = parsePolicyYaml([
    'protected_paths:',
    '  - .github/**',
    'protected_paths:',
    '  - docs/**',
  ].join('\n'));
  assert.ok(dupPathsBlock.errors?.some((e) => e.includes("duplicate rule 'protected_paths'")));
  assert.deepEqual(dupPathsBlock.protected_paths, ['.github/**']);

  const dupPathsReset = parsePolicyYaml([
    'protected_paths:',
    '  - .github/**',
    'protected_paths: []',
  ].join('\n'));
  assert.ok(dupPathsReset.errors?.some((e) => e.includes("duplicate rule 'protected_paths'")));
  assert.deepEqual(dupPathsReset.protected_paths, ['.github/**']);

  // 2. Duplicate scalar keys (exact and hyphen/underscore alias) record errors and do not silently overwrite.
  const dupScalar = parsePolicyYaml([
    'require_human_approval: true',
    'require_human_approval: false',
  ].join('\n'));
  assert.ok(dupScalar.errors?.some((e) => e.includes("duplicate rule 'require_human_approval'")));
  assert.equal(dupScalar.require_human_approval, true);

  const dupAlias = parsePolicyYaml([
    'max-files: 5',
    'max_files: 500',
  ].join('\n'));
  assert.ok(dupAlias.errors?.some((e) => e.includes("duplicate rule 'max_files'")));
  assert.equal(dupAlias.max_files, 5);

  // 3. Invalid indentation structures fail closed on agent PRs.
  const invalidIndentCases = [
    'require_human_approval: true\n  max_files: 5\n',
    '  require_human_approval: true\n',
    'protected_paths:\n  max_files: 5\n',
    'protected_paths:\n  - .github/**\n    - migrations/**\n',
    'protected_paths:\n- .github/**\n  - migrations/**\n',
    'protected_paths:\n\t- .github/**\n',
    'protected_paths:\n  - .github/**\n---\nprotected_paths: []\n',
    'protected_paths:\n  - path: .github/**\n',
    'max_files:5\n',
  ];
  for (const raw of invalidIndentCases) {
    const parsed = parsePolicyYaml(raw);
    assert.ok(parsed.errors && parsed.errors.length > 0, `expected parse error for invalid structure:\n${raw}`);
    const evalRes = evaluatePolicy({
      policy: parsed,
      provenance: bot({ reviews: [{ userLogin: 'alex', userType: 'User', state: 'APPROVED' }] }),
      files: [{ filename: 'README.md', additions: 1, deletions: 0 }],
    });
    assert.equal(evalRes.passed, false, `bot PR must fail closed for invalid structure:\n${raw}`);
  }

  // 4. Valid zero-indented list and valid indented list with trailing document end marker still pass cleanly.
  const validZero = parsePolicyYaml([
    '---',
    'protected_paths:',
    '- .github/**',
    '- migrations/**',
    'max_files: 10',
    '...',
  ].join('\n'));
  assert.equal(validZero.errors, undefined);
  assert.deepEqual(validZero.protected_paths, ['.github/**', 'migrations/**']);
  assert.equal(validZero.max_files, 10);
});

test('concurrent PR push with the same commit count fails closed and never issues a passing Check Run on stale headSha', async () => {
  // Unit check: listPullRequestCommits fails closed when commit count matches (1 === 1) but tip SHA differs.
  const tipMismatch = await createGitHubApi('t', {
    fetchImpl: (async () =>
      new Response(
        JSON.stringify([
          { sha: 'sha-v2', author: { login: 'alice', type: 'User' }, commit: { message: 'docs: harmless' } },
        ]),
        { status: 200 },
      )) as typeof fetch,
  }).listPullRequestCommits('acme', 'app', 12, 1, 'sha-v1');
  assert.equal(tipMismatch.commits.length, 1);
  assert.equal(tipMismatch.countComplete, true);
  assert.equal(tipMismatch.headMatches, false);
  assert.equal(tipMismatch.complete, false);

  const tipMatch = await createGitHubApi('t', {
    fetchImpl: (async () =>
      new Response(
        JSON.stringify([
          { sha: 'sha-v1', author: { login: 'alice', type: 'User' }, commit: { message: 'docs: harmless' } },
        ]),
        { status: 200 },
      )) as typeof fetch,
  }).listPullRequestCommits('acme', 'app', 12, 1, 'sha-v1');
  assert.equal(tipMatch.headMatches, true);
  assert.equal(tipMatch.complete, true);

  // End-to-end webhook checks for pre-fetch, mid-fetch, and commit-tip concurrent updates with the same commit count (1).
  const { pkcs8Pem } = makeEphemeralRsaKeys();
  const secret = 'race-secret';
  const env: WorkerEnv = {
    GITHUB_APP_ID: '551122',
    GITHUB_PRIVATE_KEY_PEM: pkcs8Pem,
    GITHUB_WEBHOOK_SECRET: secret,
    GITHUB_API_BASE: 'https://api.github.test',
  };

  for (const mode of ['before-fetch', 'mid-fetch', 'tip-mismatch'] as const) {
    let prFetchCalls = 0;
    let postedCheckRun: Record<string, unknown> | null = null;
    let labelCalls = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.pathname === '/app/installations/12/access_tokens') {
        return new Response(JSON.stringify({ token: 'ghs_tok', expires_at: '2026-12-26T12:00:00Z' }), { status: 201 });
      }
      if (method === 'GET' && url.pathname === '/repos/acme/app/pulls/12') {
        prFetchCalls += 1;
        const sha =
          mode === 'before-fetch'
            ? 'sha-v2'
            : mode === 'mid-fetch' && prFetchCalls >= 2
              ? 'sha-v2'
              : 'sha-v1';
        return new Response(
          JSON.stringify({ head: { sha }, base: { ref: 'main', sha: 'base-1' }, commits: 1 }),
          { status: 200 },
        );
      }
      if (method === 'GET' && url.pathname.endsWith('/contents/.github/botbadge.yml')) {
        return new Response(
          JSON.stringify({
            type: 'file',
            encoding: 'base64',
            content: Buffer.from('protected_paths:\n  - .github/**\n', 'utf8').toString('base64'),
          }),
          { status: 200 },
        );
      }
      if (method === 'GET' && url.pathname.endsWith('/compare/base-1...sha-v1')) {
        // Concurrent revision only touches README.md (would pass if accepted for sha-v1!).
        return new Response(
          JSON.stringify({
            status: 'ahead',
            total_commits: 1,
            base_commit: { sha: 'base-1' },
            commits: [{ sha: 'sha-v1' }],
            files: [{ filename: 'README.md', additions: 1, deletions: 0 }],
          }),
          { status: 200 },
        );
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/12/commits')) {
        const commitSha = mode === 'mid-fetch' ? 'sha-v1' : 'sha-v2';
        return new Response(
          JSON.stringify([
            {
              sha: commitSha,
              author: { login: 'relay-software-engineer[bot]', type: 'Bot' },
              commit: { message: 'docs: readme\n\nBot-Role: software-engineer\nEngine: codex' },
            },
          ]),
          { status: 200 },
        );
      }
      if (method === 'GET' && url.pathname.endsWith('/pulls/12/reviews')) {
        return new Response(JSON.stringify([{ user: { login: 'alex', type: 'User' }, state: 'APPROVED' }]), { status: 200 });
      }
      if (method === 'GET' && url.pathname.endsWith('/commits/sha-v1/check-runs')) {
        return new Response(JSON.stringify({ check_runs: [] }), { status: 200 });
      }
      if (method === 'POST' && url.pathname.endsWith('/check-runs')) {
        postedCheckRun = JSON.parse(String(init?.body ?? '{}'));
        return new Response(JSON.stringify({ id: 912 }), { status: 201 });
      }
      if (method === 'POST' && url.pathname.endsWith('/issues/12/labels')) {
        labelCalls += 1;
        return new Response(JSON.stringify([]), { status: 200 });
      }
      throw new Error(`Unexpected ${method} ${url.toString()} in mode=${mode}`);
    };

    const payload = JSON.stringify({
      action: 'synchronize',
      installation: { id: 12 },
      repository: { id: 34, name: 'app', owner: { login: 'acme' } },
      pull_request: {
        number: 12,
        body: 'Requested-by: @alex\nRequester-kind: human',
        commits: 1,
        user: { login: 'relay-software-engineer[bot]', type: 'Bot' },
        head: { sha: 'sha-v1' },
        base: { ref: 'main' },
        labels: [],
      },
    });

    const res = await handleRequest(
      new Request('https://botbadge.example.com/webhook/github', {
        method: 'POST',
        headers: { 'X-GitHub-Event': 'pull_request', 'X-Hub-Signature-256': signWebhook(payload, secret) },
        body: payload,
      }),
      env,
      { fetchImpl: mockFetch },
    );

    assert.equal(res.status, 200, `mode=${mode}`);
    const json = (await res.json()) as { conclusion: string; labelsAdded: string[]; violations: string[] };
    assert.equal(json.conclusion, 'failure', `mode=${mode} must never issue a passing Check Run`);
    assert.deepEqual(json.labelsAdded, [], `mode=${mode} must not apply labels from a mismatched revision`);
    assert.equal(labelCalls, 0, `mode=${mode} must skip label POST`);
    assert.ok(json.violations.some((v) => v.includes('changed while BotBadge was reading it')), `mode=${mode}`);
    assert.ok(postedCheckRun, `mode=${mode}`);
    assert.equal((postedCheckRun as { head_sha: string }).head_sha, 'sha-v1');
    assert.equal((postedCheckRun as { conclusion: string }).conclusion, 'failure');
    const output = (postedCheckRun as { output: { title: string; summary: string; text: string } }).output;
    assert.ok(!/verified/i.test(output.title + output.summary + output.text));
    assert.ok(!/[\u2013\u2014]/.test(output.title + output.summary + output.text));
  }
});

test('human committer who differs from author on an agent PR is blocked from self-approving', () => {
  // Agent PR authored by bot, committed by human alice, who then attempts to approve.
  const humanCommitterSelfApprove = extractProvenance({
    authorLogin: 'relay-software-engineer[bot]',
    authorType: 'Bot',
    prBody: 'Requested-by: @alex\nRequester-kind: human',
    commits: [
      {
        message: 'feat: migration\n\nBot-Role: software-engineer\nEngine: codex',
        authorLogin: 'relay-software-engineer[bot]',
        authorType: 'Bot',
        committerLogin: 'alice',
        committerType: 'User',
      },
    ],
    reviews: [{ userLogin: 'alice', userType: 'User', state: 'APPROVED' }],
  });

  assert.equal(humanCommitterSelfApprove.isAgentPr, true);
  assert.equal(humanCommitterSelfApprove.separationOfDutiesViolations.length, 1);
  assert.match(humanCommitterSelfApprove.separationOfDutiesViolations[0], /alice/);

  const policy = parsePolicyYaml('require_human_approval: true\nprotected_paths:\n  - migrations/**\n');
  const blockedEval = evaluatePolicy({
    policy,
    provenance: humanCommitterSelfApprove,
    files: [{ filename: 'migrations/001.sql', additions: 5, deletions: 0 }],
  });
  assert.equal(blockedEval.passed, false);
  assert.equal(blockedEval.conclusion, 'failure');
  assert.ok(blockedEval.violations.some((v) => v.includes('alice')));

  const out = formatCheckRunOutput(blockedEval, policy);
  assert.ok(!/verified/i.test(out.title + out.summary + out.text));
  assert.ok(!/[\u2013\u2014]/.test(out.title + out.summary + out.text));

  // Independent human reviewer (alex) can still approve when alice committed.
  const independentApprove = extractProvenance({
    authorLogin: 'relay-software-engineer[bot]',
    authorType: 'Bot',
    commits: [
      {
        message: 'feat: migration\n\nBot-Role: software-engineer\nEngine: codex',
        authorLogin: 'relay-software-engineer[bot]',
        authorType: 'Bot',
        committerLogin: 'alice',
        committerType: 'User',
      },
    ],
    reviews: [{ userLogin: 'alex', userType: 'User', state: 'APPROVED' }],
  });
  assert.equal(independentApprove.separationOfDutiesViolations.length, 0);
  assert.equal(
    evaluatePolicy({
      policy,
      provenance: independentApprove,
      files: [{ filename: 'migrations/001.sql', additions: 5, deletions: 0 }],
    }).passed,
    true,
  );

  // Purely human PR with a different human committer stays non-agent when approved by an independent reviewer.
  const humanOnly = extractProvenance({
    authorLogin: 'bob',
    authorType: 'User',
    commits: [
      {
        message: 'docs: tweak readme',
        authorLogin: 'bob',
        authorType: 'User',
        committerLogin: 'alice',
        committerType: 'User',
      },
    ],
    reviews: [{ userLogin: 'alex', userType: 'User', state: 'APPROVED' }],
  });
  assert.equal(humanOnly.isAgentPr, false);
  assert.equal(humanOnly.separationOfDutiesViolations.length, 0);
});

test('YAML policy parser rejects flow collections inside block entries and nested or malformed inline lists', () => {
  const rejectedCases = [
    // Unquoted flow collections inside block entries
    'protected_paths:\n  - [.github/**, migrations/**]\n',
    'protected_paths:\n  - {path: .github/**}\n',
    'protected_paths:\n  - [.github/**\n',
    'protected_paths:\n  - .github/**]\n',
    'protected_paths:\n  - ".github/**", "migrations/**"\n',
    'protected_paths:\n  - ".github/**" extra\n',
    'protected_paths:\n  - ""\n',
    'protected_paths:\n  - .github: true\n',
    'protected_paths:\n  - |\n',
    'protected_paths:\n  - &anchor .github/**\n',
    'protected_paths:\n  - foo"bar\n',
    // Nested collections and malformed items inside inline flow lists
    'protected_paths: [[.github/**], migrations/**]\n',
    'protected_paths: [[.github/**, migrations/**]]\n',
    'protected_paths: [{path: .github/**}]\n',
    'protected_paths: [.github/**], [migrations/**]\n',
    'protected_paths: [".github/**" "migrations/**"]\n',
    'protected_paths: [.github/**, , migrations/**]\n',
    'protected_paths: [, .github/**]\n',
    'protected_paths: [path: .github/**]\n',
    'protected_paths: [""]\n',
    'protected_paths: { path: .github/** }\n',
  ];

  for (const raw of rejectedCases) {
    const parsed = parsePolicyYaml(raw);
    assert.ok(parsed.errors && parsed.errors.length > 0, `expected policy error for:\n${raw}`);
    const evalRes = evaluatePolicy({
      policy: parsed,
      provenance: bot({ reviews: [{ userLogin: 'alex', userType: 'User', state: 'APPROVED' }] }),
      files: [{ filename: 'README.md', additions: 1, deletions: 0 }],
    });
    assert.equal(evalRes.passed, false, `bot PR must fail closed for:\n${raw}`);
  }

  // Valid quoted scalars containing brackets/braces and zero-indented lists still parse cleanly.
  const quotedBlock = parsePolicyYaml([
    'protected_paths:',
    '- "app/[id]/page.tsx"',
    "- 'src/{a,b}.ts'",
    '- .github/**',
  ].join('\n'));
  assert.equal(quotedBlock.errors, undefined);
  assert.deepEqual(quotedBlock.protected_paths, ['app/[id]/page.tsx', 'src/{a,b}.ts', '.github/**']);

  const quotedInline = parsePolicyYaml(
    'protected_paths: [".github/**", "app/[id]/page.tsx", \'src/{a,b}.ts\']\n',
  );
  assert.equal(quotedInline.errors, undefined);
  assert.deepEqual(quotedInline.protected_paths, ['.github/**', 'app/[id]/page.tsx', 'src/{a,b}.ts']);

  const emptyInline = parsePolicyYaml('protected_paths: []\n');
  assert.equal(emptyInline.errors, undefined);
  assert.deepEqual(emptyInline.protected_paths, []);
});

test('revision-bound policy and compare file inputs enforce exact baseSha/headSha and fail closed on mismatch or 300-file truncation', async () => {
  // 1. Unit tests for compareCommits exact URL, revision checks, and 300-file truncation cap.
  const seenCompareUrls: string[] = [];
  const runCompare = (
    baseSha: string,
    headSha: string,
    responseBody: Record<string, unknown>,
  ) =>
    createGitHubApi('tok', {
      apiBase: 'https://api.github.test',
      fetchImpl: (async (input) => {
        seenCompareUrls.push(String(input));
        return new Response(JSON.stringify(responseBody), { status: 200 });
      }) as typeof fetch,
    }).compareCommits('acme', 'app', baseSha, headSha);

  // 299 files with matching base_commit.sha and tip commit SHA -> complete and bound.
  const ok299 = await runCompare('base-sha-1', 'head-sha-1', {
    status: 'ahead',
    total_commits: 1,
    base_commit: { sha: 'base-sha-1' },
    commits: [{ sha: 'head-sha-1' }],
    files: Array.from({ length: 299 }, (_, i) => ({
      filename: `src/f${i}.ts`,
      additions: 1,
      deletions: 0,
    })),
  });
  assert.equal(
    seenCompareUrls[seenCompareUrls.length - 1],
    'https://api.github.test/repos/acme/app/compare/base-sha-1...head-sha-1',
  );
  assert.equal(ok299.files.length, 299);
  assert.equal(ok299.complete, true);
  assert.equal(ok299.revisionMatches, true);

  // 300 files hits GitHub compare cap -> complete: false.
  const cap300 = await runCompare('base-sha-1', 'head-sha-1', {
    status: 'ahead',
    total_commits: 1,
    base_commit: { sha: 'base-sha-1' },
    commits: [{ sha: 'head-sha-1' }],
    files: Array.from({ length: 300 }, (_, i) => ({
      filename: `src/f${i}.ts`,
      additions: 1,
      deletions: 0,
    })),
  });
  assert.equal(cap300.files.length, 300);
  assert.equal(cap300.complete, false);
  assert.equal(cap300.revisionMatches, true);

  // Missing `files` array -> complete: false.
  const missingFiles = await runCompare('base-sha-1', 'head-sha-1', {
    status: 'ahead',
    total_commits: 1,
    base_commit: { sha: 'base-sha-1' },
    commits: [{ sha: 'head-sha-1' }],
  });
  assert.equal(missingFiles.complete, false);

  // Mismatched base_commit.sha -> revisionMatches: false.
  const badBase = await runCompare('base-sha-1', 'head-sha-1', {
    status: 'ahead',
    total_commits: 1,
    base_commit: { sha: 'base-sha-other' },
    commits: [{ sha: 'head-sha-1' }],
    files: [{ filename: 'README.md', additions: 1, deletions: 0 }],
  });
  assert.equal(badBase.revisionMatches, false);

  // Mismatched tip commit SHA -> revisionMatches: false.
  const badHead = await runCompare('base-sha-1', 'head-sha-1', {
    status: 'ahead',
    total_commits: 1,
    base_commit: { sha: 'base-sha-1' },
    commits: [{ sha: 'head-sha-other' }],
    files: [{ filename: 'README.md', additions: 1, deletions: 0 }],
  });
  assert.equal(badHead.revisionMatches, false);

  // Empty/missing SHA never even hits GitHub and fails closed.
  const beforeCount = seenCompareUrls.length;
  const emptyBase = await runCompare('', 'head-sha-1', {});
  const emptyHead = await runCompare('base-sha-1', '', {});
  const traversalSha = await runCompare('base..other', 'head-sha-1', {});
  assert.equal(seenCompareUrls.length, beforeCount);
  assert.equal(emptyBase.revisionMatches, false);
  assert.equal(emptyBase.complete, false);
  assert.equal(emptyHead.revisionMatches, false);
  assert.equal(traversalSha.revisionMatches, false);

  // Truncated file list fails closed for max_files and max_lines even when reported counts are below the limit.
  const maxFilesEval = evaluatePolicy({
    policy: parsePolicyYaml('max_files: 500\n'),
    provenance: bot({ reviews: [{ userLogin: 'alex', userType: 'User', state: 'APPROVED' }] }),
    files: cap300.files,
    filesComplete: cap300.complete,
  });
  assert.equal(maxFilesEval.passed, false);
  assert.ok(maxFilesEval.violations.some((v) => v.includes('500-file limit')));

  const maxLinesEval = evaluatePolicy({
    policy: parsePolicyYaml('max_lines: 1000\n'),
    provenance: bot({ reviews: [{ userLogin: 'alex', userType: 'User', state: 'APPROVED' }] }),
    files: cap300.files,
    filesComplete: cap300.complete,
  });
  assert.equal(maxLinesEval.passed, false);
  assert.ok(maxLinesEval.violations.some((v) => v.includes('1000-line limit')));

  // 2. End-to-end webhook checks for exact SHA binding and fail-closed modes.
  const { pkcs8Pem } = makeEphemeralRsaKeys();
  const secret = 'sha-bind-secret';
  const env: WorkerEnv = {
    GITHUB_APP_ID: '551122',
    GITHUB_PRIVATE_KEY_PEM: pkcs8Pem,
    GITHUB_WEBHOOK_SECRET: secret,
    GITHUB_API_BASE: 'https://api.github.test',
  };

  type Mode =
    | 'exact-bound-pass'
    | 'missing-base-sha'
    | 'payload-base-sha-mismatch'
    | 'compare-base-mismatch'
    | 'compare-head-mismatch'
    | 'compare-truncated-300';

  const modes: Mode[] = [
    'exact-bound-pass',
    'missing-base-sha',
    'payload-base-sha-mismatch',
    'compare-base-mismatch',
    'compare-head-mismatch',
    'compare-truncated-300',
  ];

  for (const mode of modes) {
    let policyRefSeen: string | null = null;
    let comparePathSeen: string | null = null;
    let legacyPrFilesCalled = false;
    let postedCheckRun: Record<string, unknown> | null = null;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.pathname === '/app/installations/12/access_tokens') {
        return new Response(JSON.stringify({ token: 'ghs_tok', expires_at: '2026-12-26T12:00:00Z' }), { status: 201 });
      }
      if (method === 'GET' && url.pathname === '/repos/acme/app/pulls/22') {
        return new Response(
          JSON.stringify({
            head: { sha: 'head-sha-22' },
            base:
              mode === 'missing-base-sha'
                ? { ref: 'main' }
                : { ref: 'main', sha: 'base-sha-22' },
            commits: 1,
          }),
          { status: 200 },
        );
      }
      if (method === 'GET' && url.pathname === '/repos/acme/app/contents/.github/botbadge.yml') {
        policyRefSeen = url.searchParams.get('ref');
        return new Response(
          JSON.stringify({
            type: 'file',
            encoding: 'base64',
            url: `https://api.github.test/repos/acme/app/contents/.github/botbadge.yml?ref=${policyRefSeen}`,
            content: Buffer.from('protected_paths:\n  - .github/**\n', 'utf8').toString('base64'),
          }),
          { status: 200 },
        );
      }
      if (method === 'GET' && url.pathname === '/repos/acme/app/pulls/22/files') {
        legacyPrFilesCalled = true;
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (method === 'GET' && url.pathname.startsWith('/repos/acme/app/compare/')) {
        comparePathSeen = url.pathname;
        const files =
          mode === 'compare-truncated-300'
            ? Array.from({ length: 300 }, (_, i) => ({
                filename: `src/file-${i}.ts`,
                additions: 1,
                deletions: 0,
              }))
            : [{ filename: 'README.md', additions: 1, deletions: 0 }];
        return new Response(
          JSON.stringify({
            status: 'ahead',
            total_commits: 1,
            base_commit: {
              sha: mode === 'compare-base-mismatch' ? 'base-sha-other' : 'base-sha-22',
            },
            commits: [
              { sha: mode === 'compare-head-mismatch' ? 'head-sha-other' : 'head-sha-22' },
            ],
            files,
          }),
          { status: 200 },
        );
      }
      if (method === 'GET' && url.pathname === '/repos/acme/app/pulls/22/commits') {
        return new Response(
          JSON.stringify([
            {
              sha: 'head-sha-22',
              author: { login: 'relay-software-engineer[bot]', type: 'Bot' },
              commit: { message: 'docs: update\n\nBot-Role: software-engineer\nEngine: codex' },
            },
          ]),
          { status: 200 },
        );
      }
      if (method === 'GET' && url.pathname === '/repos/acme/app/pulls/22/reviews') {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (method === 'GET' && url.pathname === '/repos/acme/app/commits/head-sha-22/check-runs') {
        return new Response(JSON.stringify({ check_runs: [] }), { status: 200 });
      }
      if (method === 'POST' && url.pathname === '/repos/acme/app/check-runs') {
        postedCheckRun = JSON.parse(String(init?.body ?? '{}'));
        return new Response(JSON.stringify({ id: 922 }), { status: 201 });
      }
      if (method === 'POST' && url.pathname === '/repos/acme/app/issues/22/labels') {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      throw new Error(`Unexpected ${method} ${url.toString()} in mode=${mode}`);
    };

    const payload = JSON.stringify({
      action: 'synchronize',
      installation: { id: 12 },
      repository: { id: 34, name: 'app', owner: { login: 'acme' } },
      pull_request: {
        number: 22,
        body: 'Requested-by: @alex\nRequester-kind: human',
        commits: 1,
        user: { login: 'relay-software-engineer[bot]', type: 'Bot' },
        head: { sha: 'head-sha-22' },
        base: {
          ref: 'main',
          sha: mode === 'payload-base-sha-mismatch' ? 'base-sha-stale' : 'base-sha-22',
        },
        labels: [],
      },
    });

    const res = await handleRequest(
      new Request('https://botbadge.example.com/webhook/github', {
        method: 'POST',
        headers: { 'X-GitHub-Event': 'pull_request', 'X-Hub-Signature-256': signWebhook(payload, secret) },
        body: payload,
      }),
      env,
      { fetchImpl: mockFetch },
    );

    assert.equal(res.status, 200, `mode=${mode}`);
    assert.equal(legacyPrFilesCalled, false, `mode=${mode} must never call mutable /pulls/N/files`);
    const json = (await res.json()) as { conclusion: string; violations: string[] };
    assert.ok(postedCheckRun, `mode=${mode}`);

    if (mode === 'exact-bound-pass') {
      assert.equal(policyRefSeen, 'base-sha-22', 'policy must be fetched by immutable baseSha, not main');
      assert.equal(comparePathSeen, '/repos/acme/app/compare/base-sha-22...head-sha-22');
      assert.equal(json.conclusion, 'success');
    } else if (mode === 'compare-truncated-300') {
      assert.equal(policyRefSeen, 'base-sha-22');
      assert.equal(comparePathSeen, '/repos/acme/app/compare/base-sha-22...head-sha-22');
      assert.equal(json.conclusion, 'failure');
      assert.ok(json.violations.some((v) => v.includes('too large for GitHub to list every file')));
    } else {
      assert.equal(json.conclusion, 'failure', `mode=${mode} must fail closed`);
      assert.ok(json.violations.some((v) => v.includes('changed while BotBadge was reading it')), `mode=${mode}`);
    }
  }
});

test('YAML policy parser rejects unsupported double-quoted escapes and explicit mapping-key syntax in flow lists', () => {
  // 1. Unsupported double-quoted backslash escapes must record policy.errors and never become literal path patterns.
  const unsupportedEscapeCases = [
    'protected_paths:\n  - ".github\\x2f**"\n',
    'protected_paths:\n  - ".github\\u002f**"\n',
    'protected_paths:\n  - ".github\\U0000002f**"\n',
    'protected_paths:\n  - "src\\q/**"\n',
    'protected_paths:\n  - "src\\0/**"\n',
    'protected_paths:\n  - "src\\a/**"\n',
    'protected_paths:\n  - "src\\ /**"\n',
    'protected_paths: [".github\\x2f**"]\n',
    'protected_paths: [".github/**", "migrations\\u002f**"]\n',
    'protected_paths: "src\\z/**"\n',
  ];

  for (const raw of unsupportedEscapeCases) {
    const parsed = parsePolicyYaml(raw);
    assert.ok(parsed.errors && parsed.errors.length > 0, `expected escape error for:\n${raw}`);
    assert.ok(
      parsed.errors.some((e) => e.includes('unsupported escape sequence')),
      `expected unsupported escape message for:\n${raw}`,
    );
    assert.ok(
      !parsed.protected_paths.some((p) => p.includes('\\')),
      `invalid escaped entry must not become a literal path pattern for:\n${raw}`,
    );
    const evalRes = evaluatePolicy({
      policy: parsed,
      provenance: bot({ reviews: [{ userLogin: 'alex', userType: 'User', state: 'APPROVED' }] }),
      files: [{ filename: 'README.md', additions: 1, deletions: 0 }],
    });
    assert.equal(evalRes.passed, false, `bot PR must fail closed for:\n${raw}`);
  }

  // 2. Valid standard YAML double-quoted escapes and single-quoted literal backslashes remain supported.
  const validEscapes = parsePolicyYaml([
    'protected_paths:',
    '- ".github\\/**"',
    '- "dir\\\\file\\"name"',
    '- "line\\nbreak\\tindent\\rcr"',
    "- 'literal\\x2f\\q'",
  ].join('\n'));
  assert.equal(validEscapes.errors, undefined);
  assert.deepEqual(validEscapes.protected_paths, [
    '.github/**',
    'dir\\file"name',
    'line\nbreak\tindent\rcr',
    'literal\\x2f\\q',
  ]);

  // 3. Explicit YAML mapping-key syntax in flow lists (and block lists) must record policy.errors and never become literal path patterns.
  const explicitMappingCases = [
    'protected_paths: [? .github/**]\n',
    'protected_paths: [?]\n',
    'protected_paths: [?, .github/**]\n',
    'protected_paths: [.github/**, ?]\n',
    'protected_paths: [? ".github/**"]\n',
    'protected_paths: [? .github/**: true]\n',
    'protected_paths: [key: value]\n',
    'protected_paths: [key:]\n',
    'protected_paths: [key:, .github/**]\n',
    'protected_paths: [.github/**, key:]\n',
    'protected_paths: [: value]\n',
    'protected_paths: [:]\n',
    'protected_paths: ["key": value]\n',
    'protected_paths: ["key": "value"]\n',
    "protected_paths: ['key': 'value']\n",
    'protected_paths: ["key":]\n',
    'protected_paths: [- .github/**]\n',
    'protected_paths: [-]\n',
    'protected_paths:\n  - ? .github/**\n',
    'protected_paths:\n  - ?\n',
    'protected_paths:\n  - key:\n',
    'protected_paths: ? .github/**\n',
  ];

  for (const raw of explicitMappingCases) {
    const parsed = parsePolicyYaml(raw);
    assert.ok(parsed.errors && parsed.errors.length > 0, `expected mapping-key error for:\n${raw}`);
    assert.deepEqual(
      parsed.protected_paths,
      [],
      `invalid mapping-key entry must not be accepted as a literal path pattern for:\n${raw}`,
    );
    const evalRes = evaluatePolicy({
      policy: parsed,
      provenance: bot({ reviews: [{ userLogin: 'alex', userType: 'User', state: 'APPROVED' }] }),
      files: [{ filename: 'README.md', additions: 1, deletions: 0 }],
    });
    assert.equal(evalRes.passed, false, `bot PR must fail closed for:\n${raw}`);
  }

  // 4. Valid plain globs (including `?` wildcard), valid quoted scalars, and zero-indented lists still work.
  const validPatterns = parsePolicyYaml([
    'protected_paths: [.github/**, src/auth?.ts, ?.ts, "app/[id]/page.tsx", \'src/{a,b}.ts\', "? literal", "k: v"]',
  ].join('\n'));
  assert.equal(validPatterns.errors, undefined);
  assert.deepEqual(validPatterns.protected_paths, [
    '.github/**',
    'src/auth?.ts',
    '?.ts',
    'app/[id]/page.tsx',
    'src/{a,b}.ts',
    '? literal',
    'k: v',
  ]);

  const validZeroIndent = parsePolicyYaml([
    'protected_paths:',
    '- .github/**',
    '- src/auth?.ts',
    '- "migrations\\/**"',
  ].join('\n'));
  assert.equal(validZeroIndent.errors, undefined);
  assert.deepEqual(validZeroIndent.protected_paths, ['.github/**', 'src/auth?.ts', 'migrations/**']);
});

function memoryKv() {
  const store = new Map<string, string>();
  return {
    store,
    async get(k: string) { return store.get(k) ?? null; },
    async put(k: string, v: string) { store.set(k, v); },
    async delete(k: string) { store.delete(k); },
  };
}

test('Setup: closed without token, creates the app once through GitHub manifest flow, then serves webhooks with it', async () => {
  const { pkcs1Pem } = makeEphemeralRsaKeys();
  const kv = memoryKv();
  const env: WorkerEnv = { BOTBADGE_KV: kv, SETUP_TOKEN: 'open-sesame', APP_BASE_URL: 'https://bb.example.com' };

  // Closed with no or wrong token.
  assert.equal((await handleRequest(new Request('https://bb.example.com/setup'), env)).status, 403);
  assert.equal((await handleRequest(new Request('https://bb.example.com/setup?token=nope'), env)).status, 403);
  assert.equal((await handleRequest(new Request('https://bb.example.com/setup?token=x'), {})).status, 404);

  // Right token: a form that posts a private manifest to GitHub with a one-time state.
  const startRes = await handleRequest(new Request('https://bb.example.com/setup?token=open-sesame'), env);
  assert.equal(startRes.status, 200);
  const startHtml = await startRes.text();
  const state = /settings\/apps\/new\?state=([0-9a-f]{48})/.exec(startHtml)?.[1];
  assert.ok(state, 'state in the GitHub form action');
  assert.ok(startHtml.includes('&quot;public&quot;:false'), 'private by default');
  assert.ok(startHtml.includes('https://bb.example.com/setup/callback'));

  // Bad state is refused.
  assert.equal((await handleRequest(new Request('https://bb.example.com/setup/callback?code=abc&state=' + 'f'.repeat(48)), env)).status, 400);

  // Callback trades the code and stores the app.
  let calledUrl = '';
  const fetchImpl = (async (input: RequestInfo | URL) => {
    calledUrl = String(input);
    return new Response(JSON.stringify({ id: 777, slug: 'botbadge-test', pem: pkcs1Pem, webhook_secret: 'whsec' }), { status: 201 });
  }) as typeof fetch;
  const cbRes = await handleRequest(new Request(`https://bb.example.com/setup/callback?code=abc123&state=${state}`), env, { fetchImpl });
  assert.equal(cbRes.status, 200);
  assert.equal(calledUrl, 'https://api.github.com/app-manifests/abc123/conversions');
  assert.ok((await cbRes.text()).includes('https://github.com/apps/botbadge-test/installations/new'));
  const cfg = await resolveAppConfig(env);
  assert.equal(cfg.appId, '777');
  assert.equal(cfg.webhookSecret, 'whsec');

  // The state cannot be used twice, and setup does not make a second app.
  assert.equal((await handleRequest(new Request(`https://bb.example.com/setup/callback?code=abc123&state=${state}`), env, { fetchImpl })).status, 400);
  const againHtml = await (await handleRequest(new Request('https://bb.example.com/setup?token=open-sesame'), env)).text();
  assert.ok(againHtml.includes('botbadge-test/installations/new'));
  assert.ok(!againHtml.includes('settings/apps/new'));

  // Webhooks are now verified with the stored secret.
  const body = JSON.stringify({ zen: 'hi' });
  const sig = 'sha256=' + createHmac('sha256', 'whsec').update(body).digest('hex');
  const ping = await handleRequest(new Request('https://bb.example.com/webhook/github', {
    method: 'POST', headers: { 'X-GitHub-Event': 'ping', 'X-Hub-Signature-256': sig }, body,
  }), env);
  assert.equal(ping.status, 200);
});
