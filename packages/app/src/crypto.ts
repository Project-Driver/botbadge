// Pure Web Crypto helpers for BotBadge Cloudflare Worker (zero external runtime dependencies).

export type AppPermissions = Record<string, 'read' | 'write'>;

export interface InstallationTokenResult {
  token: string;
  expiresAt: string;
}

const textEncoder = new TextEncoder();

export function utf8ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const encoded = textEncoder.encode(value);
  const out = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  out.set(encoded);
  return out;
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const clean = b64.replace(/\s+/g, '');
  if (!clean || clean.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
    throw new Error('Invalid base64 encoding in private key PEM');
  }
  const binary = atob(clean);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    return null;
  }
  const out = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * Constant-time comparison of two equal-length byte arrays.
 * Returns false if lengths differ.
 */
export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/**
 * Verify GitHub's `X-Hub-Signature-256` HMAC-SHA256 webhook signature in constant time.
 */
export async function verifyWebhookSignature(
  payload: string | Uint8Array,
  signatureHeader: string | null | undefined,
  secret: string,
): Promise<boolean> {
  if (!signatureHeader || !secret) return false;
  if (!signatureHeader.startsWith('sha256=')) return false;

  const providedHex = signatureHeader.slice('sha256='.length).trim();
  if (providedHex.length !== 64) return false;
  const providedBytes = hexToBytes(providedHex);
  if (!providedBytes || providedBytes.length !== 32) return false;

  const payloadBytes =
    typeof payload === 'string'
      ? utf8ToBytes(payload)
      : (() => {
          const copy = new Uint8Array(new ArrayBuffer(payload.byteLength));
          copy.set(payload);
          return copy;
        })();

  const key = await crypto.subtle.importKey(
    'raw',
    utf8ToBytes(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );

  const expectedSig = new Uint8Array(await crypto.subtle.sign('HMAC', key, payloadBytes));
  return timingSafeEqualBytes(expectedSig, providedBytes);
}

function derLength(n: number): number[] {
  if (n < 0x80) return [n];
  const bytes: number[] = [];
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return [0x80 | bytes.length, ...bytes];
}

/** Wraps a PKCS#1 RSAPrivateKey (what GitHub hands out) in a PKCS#8 PrivateKeyInfo for Web Crypto. */
export function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array<ArrayBuffer> {
  // INTEGER 0, then AlgorithmIdentifier { rsaEncryption, NULL }
  const head = [0x02, 0x01, 0x00, 0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const octet = [0x04, ...derLength(pkcs1.length)];
  const bodyLength = head.length + octet.length + pkcs1.length;
  const prefix = [0x30, ...derLength(bodyLength), ...head, ...octet];
  const out = new Uint8Array(new ArrayBuffer(prefix.length + pkcs1.length));
  out.set(prefix, 0);
  out.set(pkcs1, prefix.length);
  return out;
}

function parsePkcs8Pem(pem: string): Uint8Array<ArrayBuffer> {
  const normalized = pem.replace(/\\n/g, '\n').trim();
  const rsa = normalized.match(/-----BEGIN RSA PRIVATE KEY-----([\s\S]*?)-----END RSA PRIVATE KEY-----/);
  if (rsa) {
    return pkcs1ToPkcs8(base64ToBytes(rsa[1]));
  }
  const match = normalized.match(
    /-----BEGIN PRIVATE KEY-----([\s\S]*?)-----END PRIVATE KEY-----/,
  );
  if (!match) {
    throw new Error('Invalid private key PEM: expected a BEGIN PRIVATE KEY or BEGIN RSA PRIVATE KEY block');
  }
  return base64ToBytes(match[1]);
}

/**
 * Mint an RS256 GitHub App JWT using Web Crypto (`crypto.subtle`).
 * Accepts a PKCS#8 PEM private key (`-----BEGIN PRIVATE KEY-----`).
 */
export async function mintAppJwt(
  appId: string | number,
  pkcs8Pem: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<string> {
  const iss = String(appId ?? '').trim();
  if (!iss) {
    throw new Error('GitHub App ID is required to mint an app JWT');
  }

  const der = parsePkcs8Pem(pkcs8Pem);
  let privateKey: CryptoKey;
  try {
    privateKey = await crypto.subtle.importKey(
      'pkcs8',
      der,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['sign'],
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to import PKCS#8 RSA private key: ${detail}`);
  }

  const seconds = Math.floor(nowSec);
  const header = base64UrlEncode(utf8ToBytes(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claims = base64UrlEncode(
    utf8ToBytes(
      JSON.stringify({
        iat: seconds - 60,
        exp: seconds + 540,
        iss: /^\d+$/.test(iss) ? Number(iss) : iss,
      }),
    ),
  );
  const signingInput = `${header}.${claims}`;

  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    privateKey,
    utf8ToBytes(signingInput),
  );

  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}

/**
 * Exchange a GitHub App JWT for a repository-scoped installation access token.
 */
export async function getInstallationToken(
  appId: string | number,
  pem: string,
  installationId: number,
  repoIds?: number[],
  permissions?: AppPermissions,
  fetchImpl: typeof fetch = fetch,
  apiBase = 'https://api.github.com',
): Promise<InstallationTokenResult> {
  if (!Number.isSafeInteger(installationId) || installationId <= 0) {
    throw new Error(`Invalid installationId: ${String(installationId)}`);
  }

  const jwt = await mintAppJwt(appId, pem);
  const body: Record<string, unknown> = {};
  if (repoIds && repoIds.length > 0) {
    body.repository_ids = repoIds;
  }
  if (permissions && Object.keys(permissions).length > 0) {
    body.permissions = permissions;
  }

  const base = apiBase.replace(/\/+$/, '');
  const resp = await fetchImpl(
    `${base}/app/installations/${installationId}/access_tokens`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
        'User-Agent': 'botbadge-app/0.2.0',
      },
      body: JSON.stringify(body),
    },
  );

  if (!resp.ok) {
    throw new Error(`GitHub installation token request failed (HTTP ${resp.status})`);
  }

  const data = (await resp.json()) as { token?: unknown; expires_at?: unknown };
  if (typeof data.token !== 'string' || !data.token) {
    throw new Error('GitHub installation token response missing token');
  }

  return {
    token: data.token,
    expiresAt: typeof data.expires_at === 'string' ? data.expires_at : '',
  };
}
