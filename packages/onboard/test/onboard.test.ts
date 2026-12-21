import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import { buildManifest, manifestActionUrl, runManifestFlow } from '../src/index.js';

const FAKE_PEM = '-----BEGIN RSA PRIVATE KEY-----\nFAKE-TEST-KEY-DO-NOT-LEAK\n-----END RSA PRIVATE KEY-----';

async function startMockGithub(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const srv = http.createServer(handler);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const { port } = srv.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

function unescapeHtml(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

test('org manifest flow happy path verifies permissions, CSRF state, and never leaks PEM', async () => {
  let conversionCalls = 0;
  const mock = await startMockGithub((req, res) => {
    if (req.method === 'POST' && req.url === '/app-manifests/good-code-123/conversions') {
      conversionCalls++;
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 4242,
          slug: 'relay-software-engineer',
          pem: FAKE_PEM,
          client_id: 'Iv1.testclient',
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const logs: string[] = [];
  let startHtml = '';
  let callbackHtml = '';
  let clientWork: Promise<void> | undefined;
  let flowPromise: Promise<unknown> | undefined;

  try {
    flowPromise = runManifestFlow(
      {
        owner: 'Project-Driver',
        org: 'Project-Driver',
        name: 'Relay Software Engineer',
        description: 'Writes code, pushes branches, opens PRs',
        permissions: { contents: 'write', pull_requests: 'write' },
      },
      {
        githubWebBase: mock.baseUrl,
        githubApiBase: mock.baseUrl,
        timeoutMs: 5000,
        log: (line) => logs.push(line),
        openUrl: (startUrl) => {
          clientWork = (async () => {
            const startResp = await fetch(startUrl);
            assert.equal(startResp.status, 200);
            startHtml = await startResp.text();

            const actionMatch = startHtml.match(/action="([^"]+)"/);
            assert.ok(actionMatch, 'form action present');
            const actionUrl = new URL(unescapeHtml(actionMatch[1]));
            assert.equal(actionUrl.pathname, '/organizations/Project-Driver/settings/apps/new');
            const state = actionUrl.searchParams.get('state');
            assert.ok(state && state.length >= 32, 'CSRF state present');

            const manifestMatch = startHtml.match(/name="manifest" value="([^"]+)"/);
            assert.ok(manifestMatch, 'manifest hidden field present');
            const manifest = JSON.parse(unescapeHtml(manifestMatch[1]));
            assert.equal(manifest.public, false);
            assert.equal(manifest.name, 'Relay Software Engineer');
            assert.deepEqual(manifest.default_permissions, { contents: 'write', pull_requests: 'write' });

            const callbackUrl = new URL(manifest.redirect_url);
            callbackUrl.searchParams.set('code', 'good-code-123');
            callbackUrl.searchParams.set('state', state);
            const cbResp = await fetch(callbackUrl);
            assert.equal(cbResp.status, 200);
            callbackHtml = await cbResp.text();
          })();
        },
      },
    );

    const res = (await flowPromise) as { appId: number; slug: string; pem: string; clientId: string };
    assert.ok(clientWork, 'openUrl was invoked');
    await clientWork;
    assert.equal(res.appId, 4242);
    assert.equal(res.slug, 'relay-software-engineer');
    assert.equal(res.clientId, 'Iv1.testclient');
    assert.equal(res.pem, FAKE_PEM);
    assert.equal(conversionCalls, 1);

    const expectedInstall = `${mock.baseUrl}/apps/relay-software-engineer/installations/new`;
    assert.ok(callbackHtml.includes(expectedInstall), 'callback page shows install URL');
    assert.ok(logs.some((l) => l.includes(expectedInstall)), 'install URL logged');
    assert.ok(!startHtml.includes('FAKE-TEST-KEY'), 'PEM not in start HTML');
    assert.ok(!callbackHtml.includes('FAKE-TEST-KEY'), 'PEM not in callback HTML');
    assert.ok(!logs.join('\n').includes('FAKE-TEST-KEY'), 'PEM not in logs');
  } finally {
    await mock.close();
  }
});

test('personal account flow uses /settings/apps/new', () => {
  const input = {
    owner: 'omar',
    name: 'Relay Code Reviewer',
    description: 'Reviews PRs',
    permissions: { contents: 'read' as const, pull_requests: 'write' as const },
  };
  assert.equal(
    manifestActionUrl(input, 'abc123', 'https://github.com'),
    'https://github.com/settings/apps/new?state=abc123',
  );
  const manifest = buildManifest(input, 'http://127.0.0.1:9999/callback', 'https://github.com');
  assert.equal(manifest.public, false);
  assert.equal(manifest.url, 'https://github.com/omar');
});

test('invalid or missing state returns 400 and never calls conversion endpoint', async () => {
  let conversionCalls = 0;
  const mock = await startMockGithub((_req, res) => {
    conversionCalls++;
    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 1, slug: 'x', pem: FAKE_PEM, client_id: 'c' }));
  });

  try {
    await assert.rejects(
      runManifestFlow(
        {
          owner: 'Project-Driver',
          name: 'Relay Code Reviewer',
          description: 'Reviews PRs',
          permissions: { contents: 'read', pull_requests: 'write' },
        },
        {
          githubWebBase: mock.baseUrl,
          githubApiBase: mock.baseUrl,
          timeoutMs: 250,
          log: () => {},
          openUrl: (startUrl) => {
            void (async () => {
              const u = new URL(startUrl);
              const badStart = await fetch(`${u.origin}/start?token=wrong`);
              assert.equal(badStart.status, 400);
              const badCb = await fetch(`${u.origin}/callback?state=wrong&code=abc`);
              assert.equal(badCb.status, 400);
              const noCode = await fetch(`${u.origin}/callback?state=${u.searchParams.get('token')}`);
              assert.equal(noCode.status, 400);
            })();
          },
        },
      ),
      /timed out/,
    );
    assert.equal(conversionCalls, 0);
  } finally {
    await mock.close();
  }
});

test('failed or malformed conversion response fails closed', async () => {
  const mock422 = await startMockGithub((_req, res) => {
    res.writeHead(422, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Unprocessable' }));
  });
  try {
    await assert.rejects(
      runManifestFlow(
        {
          owner: 'Project-Driver',
          name: 'Relay Software Engineer',
          description: 'Writes code',
          permissions: { contents: 'write', pull_requests: 'write' },
        },
        {
          githubWebBase: mock422.baseUrl,
          githubApiBase: mock422.baseUrl,
          timeoutMs: 3000,
          log: () => {},
          openUrl: (startUrl) => {
            void (async () => {
              const u = new URL(startUrl);
              const state = u.searchParams.get('token')!;
              const r = await fetch(`${u.origin}/callback?state=${state}&code=bad`);
              assert.equal(r.status, 502);
            })();
          },
        },
      ),
      /HTTP 422/,
    );
  } finally {
    await mock422.close();
  }

  const mockMalformed = await startMockGithub((_req, res) => {
    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 99, slug: 'BAD SLUG', pem: '', client_id: 'c' }));
  });
  try {
    await assert.rejects(
      runManifestFlow(
        {
          owner: 'Project-Driver',
          name: 'Relay Software Engineer',
          description: 'Writes code',
          permissions: { contents: 'write', pull_requests: 'write' },
        },
        {
          githubWebBase: mockMalformed.baseUrl,
          githubApiBase: mockMalformed.baseUrl,
          timeoutMs: 3000,
          log: () => {},
          openUrl: (startUrl) => {
            void (async () => {
              const u = new URL(startUrl);
              const state = u.searchParams.get('token')!;
              const r = await fetch(`${u.origin}/callback?state=${state}&code=malformed`);
              assert.equal(r.status, 502);
            })();
          },
        },
      ),
      /valid app slug/,
    );
  } finally {
    await mockMalformed.close();
  }
});

test('timeout rejects cleanly and closes server', async () => {
  await assert.rejects(
    runManifestFlow(
      {
        owner: 'Project-Driver',
        name: 'Relay Software Engineer',
        description: 'Writes code',
        permissions: { contents: 'write', pull_requests: 'write' },
      },
      { timeoutMs: 100, log: () => {}, openUrl: () => {} },
    ),
    /timed out after 100ms/,
  );
});
