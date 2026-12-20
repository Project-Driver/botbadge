// Bot names (owner rules, Dec 20 2026): named for the job the bot does, in plain professional engineering terms,
// capitalized like a real name, with no owner prefix and no "bot" (GitHub adds "[bot]" and a bot label itself).
// Display name: "<Product> <Role title>", e.g. "Relay Software Engineer". GitHub derives the slug: relay-software-engineer.
import type { Permissions } from './github.js';

export interface Role { title: string; does: string; permissions: Permissions }

// Each role gets only the access its job needs. GitHub adds metadata:read to every installation token itself.
export const ROLES: Record<string, Role> = {
  'software-engineer': {
    title: 'Software Engineer',
    does: 'writes code, pushes branches and opens pull requests',
    permissions: { contents: 'write', pull_requests: 'write' },
  },
  'code-reviewer': {
    title: 'Code Reviewer',
    does: 'reviews pull requests and comments; cannot push',
    permissions: { contents: 'read', pull_requests: 'write' },
  },
  'release-engineer': {
    title: 'Release Engineer',
    does: 'merges pull requests after checks pass',
    permissions: { contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read' },
  },
};

export const MAX_NAME = 34; // GitHub App name limit

/** Lowercase machine/host labels: spaces and underscores to hyphens. */
export function normalize(value: string): string {
  return value.toLowerCase().replace(/[\s_]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
}

export function role(key: string): Role & { key: string } {
  const found = Object.hasOwn(ROLES, key) ? ROLES[key] : undefined;
  if (!found) throw new Error(`Unknown role '${key}'. Roles: ${Object.keys(ROLES).join(', ')}`);
  return { key, ...found };
}

/** Tidy a product word: trim, collapse spaces, capitalize each word ("relay" -> "Relay"). */
export function product(value: string): string {
  const tidy = value.trim().replace(/\s+/g, ' ');
  if (!/^[A-Za-z0-9][A-Za-z0-9 ]*$/.test(tidy)) throw new Error(`Product '${value}' must use letters, digits and spaces`);
  return tidy.split(' ').map(w => w[0].toUpperCase() + w.slice(1)).join(' ');
}

/** Check a display name against the naming rules and return it unchanged. */
export function checkName(name: string): string {
  // Each word starts with a capital letter (or is a number after the first word): "Relay Code Reviewer".
  if (!/^[A-Z][A-Za-z0-9]*( ([A-Z][A-Za-z0-9]*|[0-9]+))*$/.test(name)) {
    throw new Error(`Name '${name}' must capitalize each word and use letters, digits and single spaces`);
  }
  if (/\bbots?\b/i.test(name)) throw new Error(`Name '${name}' must not contain "bot": GitHub already labels it as a bot`);
  if (name.length > MAX_NAME) throw new Error(`Name '${name}' is ${name.length} characters; GitHub allows ${MAX_NAME}. Use a shorter --product or --name.`);
  return name;
}

/** Default display name for a role ("Relay Software Engineer"), or a checked override. */
export function appName(productName: string, roleKey: string, override?: string): string {
  role(roleKey);
  if (override !== undefined) return checkName(override);
  return checkName(`${product(productName)} ${role(roleKey).title}`);
}

/** The slug GitHub gives an app name: lowercase, spaces to hyphens. */
export function slugFor(name: string): string {
  return name.toLowerCase().replace(/\s+/g, '-');
}
