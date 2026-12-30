// Loaded with `node --import`. Answers the few GitHub calls BotBadge makes, so the real CLI can run offline.
// Nothing in BotBadge is changed: only `fetch` to api.github.com is replaced, with made-up ids and tokens.
import { generateKeyPairSync } from 'node:crypto';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const IDS = { 'software-engineer': 1101, 'code-reviewer': 1102, 'release-engineer': 1103 };

globalThis.fetch = async (url, init = {}) => {
  const { hostname, pathname } = new URL(url);
  if (hostname !== 'api.github.com') throw new Error(`Unexpected request to ${hostname}`);
  if (/^\/app-manifests\/[^/]+\/conversions$/.test(pathname)) {
    const slug = pathname.split('/')[2];
    const role = Object.keys(IDS).find((r) => slug.endsWith(r)) ?? 'release-engineer';
    const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
    return json({ id: IDS[role], slug, pem, client_id: `Iv23example${IDS[role]}` }, 201);
  }
  if (pathname === '/app/installations') return json([{ id: 5551 }]);
  if (pathname.endsWith('/installation')) return json({ id: 5551 });
  if (pathname.endsWith('/access_tokens')) return json({ token: 'example-token', expires_at: new Date(Date.now() + 3600e3).toISOString() }, 201);
  if (pathname.startsWith('/users/')) return json({ id: 190000001 });
  if (/^\/repos\/[^/]+\/[^/]+$/.test(pathname)) return json({ id: 881234 });
  return json({ message: `Not simulated: ${init.method ?? 'GET'} ${pathname}` }, 404);
};
