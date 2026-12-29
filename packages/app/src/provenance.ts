// BotBadge provenance parsing & separation-of-duties analysis (zero runtime deps).

export const KNOWN_BOT_ROLES = [
  'software-engineer',
  'code-reviewer',
  'release-engineer',
] as const;

export type KnownBotRole = (typeof KNOWN_BOT_ROLES)[number];

export const TRAILER_KEYS = [
  'Bot-Role',
  'Ran-on',
  'Engine',
  'Model',
  'Agent',
  'Lane',
  'Requested-by',
  'Requester-kind',
  'Task',
  'Tier',
  'Reviewed-by',
  'Review-verdict',
  'Co-authored-by',
] as const;

export type TrailerKey = (typeof TRAILER_KEYS)[number];
export type TrailerMap = Partial<Record<TrailerKey, string>>;
export type TrailerListMap = Partial<Record<TrailerKey, string[]>>;

export interface CommitSummary {
  sha?: string;
  message: string;
  authorLogin?: string | null;
  authorType?: string | null;
  authorName?: string | null;
  committerLogin?: string | null;
  committerType?: string | null;
}

export interface ReviewSummary {
  userLogin: string;
  userType?: string | null;
  state: string;
  submittedAt?: string;
}

export interface ProvenanceInput {
  authorLogin: string;
  authorType?: string | null;
  prBody?: string | null;
  commits?: CommitSummary[];
  /** False when commit history hit GitHub's 250-commit limit or did not match the PR commit count. */
  commitsComplete?: boolean;
  reviews?: ReviewSummary[];
}

export interface ProvenanceReport {
  isAgentPr: boolean;
  commitsComplete: boolean;
  authorLogin: string;
  authorIsBot: boolean;
  detectedRole?: string;
  role?: string;
  ranOn?: string;
  engine?: string;
  model?: string;
  agent?: string;
  lane?: string;
  requestedBy?: string;
  requesterKind?: string;
  task?: string;
  tier?: string;
  reviewedBy?: string;
  reviewVerdict?: string;
  trailers: TrailerMap;
  approvers: string[];
  humanApprovers: string[];
  botApprovers: string[];
  separationOfDutiesViolations: string[];
}

const TRAILER_KEY_MAP = new Map<string, TrailerKey>(
  TRAILER_KEYS.map((k) => [k.toLowerCase(), k]),
);

export function isBotLogin(login: string, userType?: string | null): boolean {
  if ((userType ?? '').toLowerCase() === 'bot') return true;
  return login.trim().toLowerCase().endsWith('[bot]');
}

export function stripBotSuffix(login: string): string {
  return login.trim().replace(/\[bot\]$/i, '').replace(/^@/, '');
}

export function normalizeActor(value: string): string {
  return stripBotSuffix(value).toLowerCase();
}

/**
 * Match a BotBadge role slug from a GitHub bot login or app slug,
 * e.g. `relay-software-engineer[bot]` -> `software-engineer`.
 */
export function detectRoleFromLogin(login: string): KnownBotRole | undefined {
  const slug = stripBotSuffix(login).toLowerCase();
  if (!slug) return undefined;
  for (const role of KNOWN_BOT_ROLES) {
    if (slug === role || slug.endsWith(`-${role}`)) {
      return role;
    }
  }
  return undefined;
}

/**
 * Parse all BotBadge and attribution trailer values from a commit message or PR body,
 * preserving every repeated occurrence in order.
 */
export function parseAllTrailers(text: string | null | undefined): TrailerListMap {
  const out: TrailerListMap = {};
  if (!text) return out;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = line.match(/^([A-Za-z][A-Za-z-]+):\s*(.+)$/);
    if (!match) continue;
    const canon = TRAILER_KEY_MAP.get(match[1].toLowerCase());
    if (!canon) continue;
    const value = match[2].trim();
    if (value) {
      const list = out[canon];
      if (list) list.push(value);
      else out[canon] = [value];
    }
  }
  return out;
}

function latestTrailersFromAll(all: TrailerListMap): TrailerMap {
  const out: TrailerMap = {};
  for (const key of TRAILER_KEYS) {
    const values = all[key];
    if (!values || values.length === 0) continue;
    for (const val of values) {
      if (key === 'Engine' && isPlaceholderEngine(val) && !isPlaceholderEngine(out.Engine)) {
        continue;
      }
      out[key] = val;
    }
  }
  return out;
}

/**
 * Parse BotBadge trailers from a commit message or PR body (latest value per key).
 */
export function parseTrailers(text: string | null | undefined): TrailerMap {
  return latestTrailersFromAll(parseAllTrailers(text));
}

function extractCoAuthorActors(raw: string): string[] {
  const actors: string[] = [];
  const emailMatch = raw.match(/<([^>]+)>/);
  const namePart = (emailMatch ? raw.slice(0, emailMatch.index) : raw).trim();
  if (namePart) actors.push(namePart);
  if (emailMatch) {
    const email = emailMatch[1].trim();
    const at = email.indexOf('@');
    if (at > 0) {
      const local = email.slice(0, at).trim();
      const domain = email.slice(at + 1).trim().toLowerCase();
      if (domain === 'users.noreply.github.com') {
        const login = local.replace(/^\d+\+/, '').trim();
        if (login) actors.push(login);
      } else if (isBotLogin(local)) {
        actors.push(local);
      }
    }
  }
  return actors;
}

/** Commit text shown inside a sentence: no line breaks and no markdown of its own. */
const plain = (v: string): string => v.replace(/[\u0000-\u001f\u007f\u2028\u2029`|<>*_()#!]+/g, ' ').trim().slice(0, 80);

function isPlaceholderEngine(value: string | undefined): boolean {
  if (!value) return true;
  const v = value.trim().toLowerCase();
  return v === '' || v === 'not given' || v === 'unknown';
}

function mergeTrailers(base: TrailerMap, incoming: TrailerMap): TrailerMap {
  const merged: TrailerMap = { ...base };
  for (const key of TRAILER_KEYS) {
    const val = incoming[key];
    if (!val) continue;
    if (key === 'Engine' && isPlaceholderEngine(val) && !isPlaceholderEngine(merged.Engine)) {
      continue;
    }
    merged[key] = val;
  }
  return merged;
}

/**
 * Extract consolidated BotBadge provenance from a PR's author, body, commits, and reviews,
 * and detect separation-of-duties conflicts.
 */
export function extractProvenance(input: ProvenanceInput): ProvenanceReport {
  const authorLogin = input.authorLogin.trim();
  const authorIsBot = isBotLogin(authorLogin, input.authorType);
  const detectedRole = detectRoleFromLogin(authorLogin);
  const commitsComplete = input.commitsComplete !== false;

  const prAllTrailers = parseAllTrailers(input.prBody);
  let trailers = latestTrailersFromAll(prAllTrailers);
  const trailerRoles: string[] = [...(prAllTrailers['Bot-Role'] ?? [])];
  const trailerAgents: string[] = [...(prAllTrailers['Agent'] ?? [])];
  const trailerReviewedBy: string[] = [...(prAllTrailers['Reviewed-by'] ?? [])];
  const trailerCoAuthors: string[] = [...(prAllTrailers['Co-authored-by'] ?? [])];
  const commitAuthorBots: string[] = [];
  const commitActors: string[] = [];

  for (const commit of input.commits ?? []) {
    const commitAllTrailers = parseAllTrailers(commit.message);
    if (commitAllTrailers['Bot-Role']) trailerRoles.push(...commitAllTrailers['Bot-Role']);
    if (commitAllTrailers['Agent']) trailerAgents.push(...commitAllTrailers['Agent']);
    if (commitAllTrailers['Reviewed-by']) trailerReviewedBy.push(...commitAllTrailers['Reviewed-by']);
    if (commitAllTrailers['Co-authored-by']) trailerCoAuthors.push(...commitAllTrailers['Co-authored-by']);
    trailers = mergeTrailers(trailers, latestTrailersFromAll(commitAllTrailers));

    const cLogin = (commit.authorLogin ?? '').trim();
    const cName = (commit.authorName ?? '').trim();
    const committerLogin = (commit.committerLogin ?? '').trim();
    if (cLogin) {
      commitActors.push(cLogin);
      if (isBotLogin(cLogin, commit.authorType)) {
        commitAuthorBots.push(cLogin);
      }
    }
    if (cName && isBotLogin(cName)) {
      commitAuthorBots.push(cName);
    }
    if (committerLogin) {
      commitActors.push(committerLogin);
      if (isBotLogin(committerLogin, commit.committerType)) {
        commitAuthorBots.push(committerLogin);
      }
    }
  }

  for (const rawCoAuthor of trailerCoAuthors) {
    for (const actor of extractCoAuthorActors(rawCoAuthor)) {
      commitActors.push(actor);
      if (isBotLogin(actor)) {
        commitAuthorBots.push(actor);
      }
    }
  }

  const hasBotBadgeTrailers = Boolean(
    trailers['Bot-Role'] ||
      trailers['Engine'] ||
      trailers['Ran-on'] ||
      trailers['Agent'] ||
      trailers['Requested-by'] ||
      trailers['Requester-kind'],
  );

  const isAgentPr = authorIsBot || commitAuthorBots.length > 0 || hasBotBadgeTrailers;

  const role = trailers['Bot-Role'] || detectedRole;
  const engine = isPlaceholderEngine(trailers['Engine']) ? undefined : trailers['Engine'];

  // Compute latest decisive review state per reviewer (APPROVED / CHANGES_REQUESTED / DISMISSED).
  const latestReviewByUser = new Map<
    string,
    { login: string; isBot: boolean; state: string; order: number }
  >();
  (input.reviews ?? []).forEach((rev, index) => {
    const login = (rev.userLogin ?? '').trim();
    if (!login) return;
    const state = (rev.state ?? '').trim().toUpperCase();
    if (state === 'COMMENTED' || state === 'PENDING') return;
    const key = login.toLowerCase();
    latestReviewByUser.set(key, {
      login,
      isBot: isBotLogin(login, rev.userType),
      state,
      order: index,
    });
  });

  const approvers: string[] = [];
  const humanApprovers: string[] = [];
  const botApprovers: string[] = [];
  for (const entry of latestReviewByUser.values()) {
    if (entry.state === 'APPROVED') {
      approvers.push(entry.login);
      if (entry.isBot) botApprovers.push(entry.login);
      else humanApprovers.push(entry.login);
    }
  }

  // Separation-of-duties checks:
  // Author actor/role must never match approving reviewer or Reviewed-by trailer.
  const authorActorSet = new Set<string>();
  const addActor = (v: string | undefined) => {
    if (!v) return;
    const norm = normalizeActor(v);
    if (norm) authorActorSet.add(norm);
    const r = detectRoleFromLogin(v);
    if (r) authorActorSet.add(r);
  };
  addActor(authorLogin);
  addActor(detectedRole);
  addActor(role);
  for (const r of trailerRoles) addActor(r);
  for (const a of trailerAgents) addActor(a);
  for (const b of commitAuthorBots) addActor(b);
  for (const c of commitActors) addActor(c);

  const separationOfDutiesViolations: string[] = [];

  const reviewedBy = trailers['Reviewed-by'];
  const seenSelfReviewed = new Set<string>();
  for (const reviewedByVal of trailerReviewedBy) {
    const reviewerNorm = normalizeActor(reviewedByVal);
    const reviewerRole = detectRoleFromLogin(reviewedByVal);
    if (
      authorActorSet.has(reviewerNorm) ||
      (reviewerRole && authorActorSet.has(reviewerRole))
    ) {
      const dedupKey = reviewerNorm || reviewedByVal.toLowerCase();
      if (!seenSelfReviewed.has(dedupKey)) {
        seenSelfReviewed.add(dedupKey);
        const subject = isBotLogin(reviewedByVal) ? 'bot' : 'contributor';
        separationOfDutiesViolations.push(
          `The commits name the same ${subject} as author and reviewer: ${plain(reviewedByVal)}`,
        );
      }
    }
  }

  for (const approver of approvers) {
    const approverNorm = normalizeActor(approver);
    const approverRole = detectRoleFromLogin(approver);
    if (
      authorActorSet.has(approverNorm) ||
      Boolean(approverRole && authorActorSet.has(approverRole))
    ) {
      const reviewEntry = latestReviewByUser.get(approver.toLowerCase());
      const approverIsBot = reviewEntry ? reviewEntry.isBot : isBotLogin(approver);
      separationOfDutiesViolations.push(
        approverIsBot
          ? `A bot approved its own work: ${plain(approver)}`
          : `A contributor cannot approve their own work: ${plain(approver)}`,
      );
    }
  }

  return {
    isAgentPr,
    commitsComplete,
    authorLogin,
    authorIsBot,
    detectedRole,
    role,
    ranOn: trailers['Ran-on'],
    engine,
    model: trailers['Model'],
    agent: trailers['Agent'],
    lane: trailers['Lane'],
    requestedBy: trailers['Requested-by'],
    requesterKind: trailers['Requester-kind'],
    task: trailers['Task'],
    tier: trailers['Tier'],
    reviewedBy,
    reviewVerdict: trailers['Review-verdict'],
    trailers,
    approvers,
    humanApprovers,
    botApprovers,
    separationOfDutiesViolations,
  };
}
