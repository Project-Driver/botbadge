import { role as lookupRole } from './naming.js';

export type BadgeStyle = 'flat' | 'for-the-badge';
export type BadgeFormat = 'md' | 'html';

export const BOTBADGE_URL = 'https://project-driver.com/botbadge/';

const VALID_STYLES = new Set<BadgeStyle>(['flat', 'for-the-badge']);
const VALID_FORMATS = new Set<BadgeFormat>(['md', 'html']);

const ROLE_COLORS: Record<string, string> = {
  'software-engineer': '2d6bf0',
  'code-reviewer': '1e9e6a',
  'release-engineer': '0b1f3f',
};

export interface BadgeOutput {
  role?: string;
  label: string;
  message: string;
  color: string;
  style: BadgeStyle;
  format: BadgeFormat;
  imageUrl: string;
  linkUrl: string;
  alt: string;
  snippet: string;
}

function shieldsEncode(value: string): string {
  return encodeURIComponent(value.replace(/-/g, '--').replace(/_/g, '__'));
}

export function generateBadge(
  roleKey?: string,
  style: string = 'flat',
  format: string = 'md',
): BadgeOutput {
  const normalizedStyle = style.trim().toLowerCase() as BadgeStyle;
  if (!VALID_STYLES.has(normalizedStyle)) {
    throw new Error(`Invalid --style '${style}'. Expected one of: flat, for-the-badge`);
  }
  const normalizedFormat = format.trim().toLowerCase() as BadgeFormat;
  if (!VALID_FORMATS.has(normalizedFormat)) {
    throw new Error(`Invalid --format '${format}'. Expected one of: md, html`);
  }

  let label = 'Verified AI Provenance';
  let message = 'BotBadge';
  let color = '2d6bf0';
  let alt = 'Verified AI Provenance - BotBadge';
  let resolvedRole: string | undefined;

  if (roleKey !== undefined) {
    const info = lookupRole(roleKey);
    resolvedRole = info.key;
    message = `BotBadge: ${info.title}`;
    color = ROLE_COLORS[info.key] ?? '2d6bf0';
    alt = `Verified AI Provenance - BotBadge (${info.title})`;
  }

  const imageUrl = `https://img.shields.io/badge/${shieldsEncode(label)}-${shieldsEncode(message)}-${color}?style=${normalizedStyle}`;
  const snippet = normalizedFormat === 'html'
    ? `<a href="${BOTBADGE_URL}"><img src="${imageUrl}" alt="${alt}"></a>`
    : `[![${alt}](${imageUrl})](${BOTBADGE_URL})`;

  return {
    ...(resolvedRole ? { role: resolvedRole } : {}),
    label,
    message,
    color,
    style: normalizedStyle,
    format: normalizedFormat,
    imageUrl,
    linkUrl: BOTBADGE_URL,
    alt,
    snippet,
  };
}
