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
  isManagedBotBadgeLabel,
  matchGlob,
  mintAppJwt,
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

test('mintAppJwt signs valid RS256 JWT with PKCS#8 PEM and rejects PKCS#1 or invalid PEM', async () => {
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

  await assert.rejects(() => mintAppJwt(123456, pkcs1Pem, nowSec), /Unsupported PKCS#1/);
  await assert.rejects(() => mintAppJwt(123456, 'not-a-pem', nowSec), /Invalid PKCS#8/);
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
    'Ran-on: mammoth',
    'Engine: codex',
    'Model: gpt-5.3-codex',
    'Agent: relay-builder',
    'Lane: feat/app',
    'Requested-by: @omar',
    'Requester-kind: human',
    'Task: #3120',
    'Tier: sub',
    'Reviewed-by: relay-code-reviewer[bot]',
    'Review-verdict: approved',
  ].join('\n'));

  assert.equal(trailers['Bot-Role'], 'software-engineer');
  assert.equal(trailers['Ran-on'], 'mammoth');
  assert.equal(trailers['Engine'], 'codex');
  assert.equal(trailers['Model'], 'gpt-5.3-codex');
  assert.equal(trailers['Agent'], 'relay-builder');
  assert.equal(trailers['Lane'], 'feat/app');
  assert.equal(trailers['Requested-by'], '@omar');
  assert.equal(trailers['Requester-kind'], 'human');
  assert.equal(trailers['Task'], '#3120');
  assert.equal(trailers['Tier'], 'sub');
  assert.equal(trailers['Reviewed-by'], 'relay-code-reviewer[bot]');
  assert.equal(trailers['Review-verdict'], 'approved');

  // Clean separation of duties: software-engineer authors, code-reviewer & human approve.
  const clean = extractProvenance({
    authorLogin: 'relay-software-engineer[bot]',
    authorType: 'Bot',
    prBody: 'Summary\n\nRequested-by: @omar\nRequester-kind: human\nTask: #42',
    commits: [
      {
        message: 'feat: add check run\n\nBot-Role: software-engineer\nRan-on: mammoth\nEngine: codex\nModel: gpt-5.3-codex',
        authorLogin: 'relay-software-engineer[bot]',
        authorType: 'Bot',
      },
    ],
    reviews: [
      { userLogin: 'relay-code-reviewer[bot]', userType: 'Bot', state: 'APPROVED' },
      { userLogin: 'omar', userType: 'User', state: 'APPROVED' },
    ],
  });

  assert.equal(clean.isAgentPr, true);
  assert.equal(clean.role, 'software-engineer');
  assert.equal(clean.engine, 'codex');
  assert.equal(clean.model, 'gpt-5.3-codex');
  assert.equal(clean.requestedBy, '@omar');
  assert.equal(clean.requesterKind, 'human');
  assert.deepEqual(clean.humanApprovers, ['omar']);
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
    prBody: 'Requested-by: @omar\nRequester-kind: human',
    commits: [
      { message: 'feat: auth hardening\n\nBot-Role: software-engineer\nEngine: codex\nModel: gpt-5.3-codex' },
    ],
    reviews: [{ userLogin: 'omar', userType: 'User', state: 'APPROVED' }],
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
    'from: omar',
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
    authorLogin: 'omar',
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
  assert.equal(rootJson.repository, 'https://github.com/Project-Driver/botbadge');

  const rootHtmlRes = await handleRequest(
    new Request('https://botbadge.example.com/', { headers: { Accept: 'text/html' } }),
    env,
  );
  assert.equal(rootHtmlRes.status, 200);
  const rootHtml = await rootHtmlRes.text();
  assert.ok(rootHtml.includes('https://project-driver.com/botbadge/'));
  assert.ok(rootHtml.includes('https://github.com/Project-Driver/botbadge'));

  // GET /manifest
  const manifestRes = await handleRequest(new Request('https://botbadge.example.com/manifest'), env);
  assert.equal(manifestRes.status, 200);
  const manifest = (await manifestRes.json()) as {
    default_permissions: Record<string, string>;
    hook_attributes: { url: string };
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
    if (method === 'GET' && url.pathname === '/repos/Project-Driver/relay/contents/.github/botbadge.yml') {
      assert.equal(url.searchParams.get('ref'), 'main', 'the rules come from the branch it merges into');
      return new Response(
        JSON.stringify({
          type: 'file',
          encoding: 'base64',
          content: Buffer.from(policyYaml, 'utf8').toString('base64'),
        }),
        { status: 200 },
      );
    }
    if (method === 'GET' && url.pathname === '/repos/Project-Driver/relay/pulls/101/files') {
      return new Response(
        JSON.stringify([{ filename: 'migrations/0042_users.sql', additions: 15, deletions: 0 }]),
        { status: 200 },
      );
    }
    if (method === 'GET' && url.pathname === '/repos/Project-Driver/relay/pulls/101/commits') {
      return new Response(
        JSON.stringify([
          {
            sha: 'abc123def456',
            author: { login: 'relay-software-engineer[bot]', type: 'Bot' },
            commit: {
              message:
                'feat: add migration\n\nBot-Role: software-engineer\nRan-on: mammoth\nEngine: codex\nModel: gpt-5.3-codex',
            },
          },
        ]),
        { status: 200 },
      );
    }
    if (method === 'GET' && url.pathname === '/repos/Project-Driver/relay/pulls/101/reviews') {
      return new Response(JSON.stringify(currentReviews), { status: 200 });
    }
    if (method === 'GET' && url.pathname === '/repos/Project-Driver/relay/commits/abc123def456/check-runs') {
      assert.equal(url.searchParams.get('app_id'), '551122', 'check-runs lookup filters by app_id');
      return new Response(
        JSON.stringify({
          check_runs: createdCheckRun ? [{ id: 7001, name: CHECK_RUN_NAME, app: { id: 551122 } }] : [],
        }),
        { status: 200 },
      );
    }
    if (method === 'POST' && url.pathname === '/repos/Project-Driver/relay/check-runs') {
      createdCheckRun = JSON.parse(String(init?.body ?? '{}'));
      return new Response(JSON.stringify({ id: 7001 }), { status: 201 });
    }
    if (method === 'PATCH' && url.pathname === '/repos/Project-Driver/relay/check-runs/7001') {
      updatedCheckRun = JSON.parse(String(init?.body ?? '{}'));
      return new Response(JSON.stringify({ id: 7001 }), { status: 200 });
    }
    if (method === 'POST' && url.pathname === '/repos/Project-Driver/relay/issues/101/labels') {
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
      name: 'relay',
      owner: { login: 'Project-Driver' },
    },
    pull_request: {
      number: 101,
      body: 'Adds migration\n\nRequested-by: @omar\nRequester-kind: human',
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
    'from: omar',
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
  currentReviews = [{ user: { login: 'omar', type: 'User' }, state: 'APPROVED' }];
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
        { name: 'from: omar' },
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
  return extractProvenance({ authorLogin: 'acme-software-engineer[bot]', authorType: 'Bot', prBody: '', commits: [{ message: 'fix: x\n\nEngine: codex' }], reviews: [], ...over });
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
  // 1. PR opened by acme-software-engineer[bot] with forged Bot-Role: helper trailer, approved by another *-software-engineer[bot].
  const forgedRole = extractProvenance({
    authorLogin: 'acme-software-engineer[bot]',
    authorType: 'Bot',
    commits: [{ message: 'feat: sneaky\n\nBot-Role: helper\nEngine: codex' }],
    reviews: [{ userLogin: 'other-software-engineer[bot]', userType: 'Bot', state: 'APPROVED' }],
  });
  assert.equal(forgedRole.separationOfDutiesViolations.length, 1);
  assert.match(forgedRole.separationOfDutiesViolations[0], /other-software-engineer\[bot\]/);

  // 2. Human-opened PR containing commits by acme-software-engineer[bot] with no Bot-Role trailer, approved by another *-software-engineer[bot].
  const commitBotConflict = extractProvenance({
    authorLogin: 'alice',
    authorType: 'User',
    commits: [
      {
        message: 'feat: bot commit without trailer',
        authorLogin: 'acme-software-engineer[bot]',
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
    authorLogin: 'acme-software-engineer[bot]',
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
      provenance: bot({ reviews: [{ userLogin: 'omar', userType: 'User', state: 'APPROVED' }] }),
      files: [{ filename: 'README.md', additions: 1, deletions: 0 }],
    });
    assert.equal(botEval.passed, false, `bot PR must fail closed for malformed policy: ${raw}`);
    assert.ok(botEval.violations.some((v) => v.includes('.github/botbadge.yml')));

    // Human PRs still pass (with a note) so a person can merge a fix for .github/botbadge.yml on the base branch.
    const humanEval = evaluatePolicy({
      policy: parsed,
      provenance: extractProvenance({ authorLogin: 'omar', authorType: 'User', commits: [{ message: 'fix: policy' }] }),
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
              if (idx === 0) return { user: { login: 'omar', type: 'User' }, state: 'APPROVED' };
              if (idx === total - 1 && total === 450) {
                return { user: { login: 'omar', type: 'User' }, state: 'DISMISSED' };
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
  // Review #450 dismissed Omar's earlier approval on review #1.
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

  let reviews = [{ user: { login: 'omar', type: 'User' }, state: 'APPROVED' }];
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
      return new Response(
        JSON.stringify({
          type: 'file',
          encoding: 'base64',
          content: Buffer.from('protected_paths:\n- migrations/**\n', 'utf8').toString('base64'),
        }),
        { status: 200 },
      );
    }
    if (method === 'GET' && url.pathname.endsWith('/pulls/5/files')) {
      return new Response(JSON.stringify([{ filename: 'migrations/001.sql', additions: 4, deletions: 0 }]), { status: 200 });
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
      user: { login: 'acme-software-engineer[bot]', type: 'Bot' },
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
    { user: { login: 'omar', type: 'User' }, state: 'APPROVED' },
    { user: { login: 'omar', type: 'User' }, state: 'DISMISSED' },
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
