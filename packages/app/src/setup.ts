// One-click app creation for the hosted BotBadge app, plus the pages GitHub links to
// (privacy, support). Nothing here depends on the source repository being public.
import { timingSafeEqualBytes, utf8ToBytes } from './crypto.js';

/** The subset of a Cloudflare KV namespace the Worker uses. */
export interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface StoredAppConfig {
  id: string;
  slug: string;
  pem: string;
  webhookSecret: string;
}

export interface AppConfig {
  appId?: string;
  privateKeyPem?: string;
  webhookSecret?: string;
  slug?: string;
}

const APP_KEY = 'app';
const STATE_PREFIX = 'setup-state:';

export async function readStoredApp(kv: KvLike | undefined): Promise<StoredAppConfig | null> {
  if (!kv) return null;
  const raw = await kv.get(APP_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredAppConfig>;
    if (parsed.id && parsed.pem && parsed.webhookSecret && parsed.slug) {
      return parsed as StoredAppConfig;
    }
  } catch {
    // fall through
  }
  return null;
}

export function tokenMatches(given: string | null, expected: string | undefined): boolean {
  if (!given || !expected) return false;
  return timingSafeEqualBytes(utf8ToBytes(given), utf8ToBytes(expected));
}

function randomState(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function createSetupState(kv: KvLike): Promise<string> {
  const state = randomState();
  await kv.put(`${STATE_PREFIX}${state}`, '1', { expirationTtl: 3600 });
  return state;
}

export async function consumeSetupState(kv: KvLike, state: string | null): Promise<boolean> {
  if (!state || !/^[0-9a-f]{48}$/.test(state)) return false;
  const key = `${STATE_PREFIX}${state}`;
  const found = await kv.get(key);
  if (!found) return false;
  await kv.delete(key);
  return true;
}

/** Trades GitHub's one-time manifest code for the new app's id, key and webhook secret, and stores them. */
export async function convertManifestCode(
  code: string,
  kv: KvLike,
  fetchImpl: typeof fetch,
  apiBase = 'https://api.github.com',
): Promise<StoredAppConfig> {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(code)) throw new Error('GitHub sent an unexpected code.');
  const res = await fetchImpl(`${apiBase.replace(/\/+$/, '')}/app-manifests/${code}/conversions`, {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'botbadge-app',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (!res.ok) throw new Error(`GitHub did not hand over the new app (HTTP ${res.status}).`);
  const body = (await res.json()) as { id?: number; slug?: string; pem?: string; webhook_secret?: string };
  if (!body.id || !body.slug || !body.pem || !body.webhook_secret) {
    throw new Error('GitHub answered without the app id, key or webhook secret.');
  }
  const stored: StoredAppConfig = {
    id: String(body.id),
    slug: body.slug,
    pem: body.pem,
    webhookSecret: body.webhook_secret,
  };
  await kv.put(APP_KEY, JSON.stringify(stored));
  return stored;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>${escapeHtml(title)}</title>
  <style>
    :root { color-scheme: dark; }
    body { margin: 0; min-height: 100vh; background: #0A1220; color: #E6EDF7; font: 17px/1.6 system-ui, sans-serif; }
    main { max-width: 680px; margin: 0 auto; padding: 56px 24px; }
    h1 { font-size: 32px; line-height: 1.2; margin: 0 0 16px; }
    h2 { font-size: 20px; margin: 32px 0 8px; }
    p, li { color: #C7D3E6; }
    a { color: #5EEAD4; }
    code { background: #111C30; border: 1px solid #1E2B42; border-radius: 4px; padding: 1px 5px; }
    .btn { display: inline-block; background: #5EEAD4; color: #0A1220; border: 0; border-radius: 8px; padding: 12px 22px; font: 600 17px system-ui, sans-serif; cursor: pointer; text-decoration: none; }
    .box { background: #111C30; border: 1px solid #1E2B42; border-radius: 10px; padding: 18px 20px; margin: 20px 0; }
  </style>
</head>
<body><main>${body}</main></body>
</html>`;
}

export function renderPrivacyHtml(contactEmail: string): string {
  return page(
    'BotBadge privacy',
    `<h1>BotBadge privacy</h1>
<p>Last updated December 29, 2026</p>
<p>BotBadge has two parts. The command line tool runs on your computer and sends nothing to us. This page is about the <strong>BotBadge GitHub App</strong>.</p>
<h2>What the app reads</h2>
<p>When a pull request opens or changes, or someone reviews it, GitHub sends the app a message. The app then asks GitHub for:</p>
<ul>
<li>who opened the pull request, its description, commits and reviews</li>
<li>the names and sizes of the changed files, not what is inside them</li>
<li>one file of yours, <code>.github/botbadge.yml</code>, if you have one</li>
</ul>
<p>GitHub's "contents: read" permission is needed to read that one file. The app asks for no other file.</p>
<h2>What the app writes</h2>
<p>One check on the pull request, and labels such as <code>by: software-engineer</code>. You can turn the labels off. It cannot push code, merge or change settings.</p>
<h2>What we keep</h2>
<p>Nothing about your pull requests. The app handles each message in memory and forgets it. If something fails, it logs a short error with no names, code or tokens. Our host, Cloudflare, may keep ordinary connection records for a short time.</p>
<p>GitHub tells us when an account installs or removes the app. We do not sell or share that.</p>
<h2>Your bots' keys</h2>
<p>The app never sees them. They stay on your computer.</p>
<h2>Stopping</h2>
<p>Uninstall the app in GitHub, under Settings, Applications. Its access ends at once. Checks and labels it already wrote stay on your pull requests.</p>
<h2>Questions</h2>
<p><a href="mailto:${escapeHtml(contactEmail)}">${escapeHtml(contactEmail)}</a>, or <a href="https://project-driver.com/contact/">project-driver.com/contact</a>. BotBadge is made by Project Driver LLC, Fort Lauderdale, Florida.</p>`,
  );
}

export function renderSupportHtml(contactEmail: string): string {
  return page(
    'BotBadge support',
    `<h1>BotBadge support</h1>
<p><strong>Something is broken, you have an idea, or you found a security problem:</strong> write to <a href="mailto:${escapeHtml(contactEmail)}">${escapeHtml(contactEmail)}</a>. Leave out tokens and private code.</p>
<h2>Common questions</h2>
<p><strong>The check says "No bot in this pull request", but a bot made it.</strong> The bot used a person's account and its commits do not say so. Give it its own identity with <code>botbadge setup</code>.</p>
<p><strong>I changed <code>.github/botbadge.yml</code> and nothing happened.</strong> The rules are read from the branch you are merging into. A change to the rules counts once it is merged, so a bot cannot loosen them for itself.</p>
<p><strong>A person approved, then the bot pushed more.</strong> The approval still counts unless you turn on GitHub's own setting, "Dismiss stale pull request approvals when new commits are pushed". We suggest you do.</p>
<p><strong>The check never appears.</strong> GitHub may have failed to deliver the message. Push again, or close and reopen the pull request.</p>`,
  );
}

export function renderInstalledHtml(homepageUrl: string, setupAction: string | null): string {
  const updated = setupAction === 'update';
  return page(
    updated ? 'BotBadge settings saved' : 'BotBadge is installed',
    `<h1>${updated ? 'Your BotBadge settings are saved' : 'BotBadge is installed'}</h1>
<p>From the next pull request on, BotBadge adds one check that shows which bot made it, which job it was doing, and whether it followed your rules.</p>
<h2>Next steps</h2>
<ol>
<li>Give each AI agent its own bot identity on your computer: <code>npx botbadge setup</code>.</li>
<li>Optional: add <code>.github/botbadge.yml</code> to set rules, such as which files bots may change.</li>
<li>Optional: make the BotBadge check required in your branch rules.</li>
</ol>
<p><a class="btn" href="${escapeHtml(homepageUrl)}">Read the guide</a></p>
<div class="box">To change which repositories BotBadge watches, open GitHub, Settings, Applications, then Configure next to BotBadge.</div>`,
  );
}
