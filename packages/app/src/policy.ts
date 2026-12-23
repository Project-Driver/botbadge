// Zero-dependency .github/botbadge.yml policy parser, evaluator, auto-labels, and Check Run formatter.
import type { ProvenanceReport } from './provenance.js';
import { stripBotSuffix } from './provenance.js';

export interface BotBadgePolicy {
  require_human_approval: boolean;
  require_provenance: boolean;
  require_separation_of_duties: boolean;
  protected_paths: string[];
  max_files?: number;
  max_lines?: number;
  auto_labels: boolean;
  footer: boolean;
}

export const DEFAULT_POLICY: BotBadgePolicy = {
  require_human_approval: false,
  require_provenance: false,
  require_separation_of_duties: true,
  protected_paths: [],
  max_files: undefined,
  max_lines: undefined,
  auto_labels: true,
  footer: true,
};

export interface PullRequestFile {
  filename: string;
  additions: number;
  deletions: number;
}

export interface PolicyEvaluationInput {
  policy: BotBadgePolicy;
  provenance: ProvenanceReport;
  files: PullRequestFile[];
}

export interface PolicyEvaluationResult {
  passed: boolean;
  conclusion: 'success' | 'failure';
  violations: string[];
  notes: string[];
  protectedPathsMatched: string[];
  fileCount: number;
  lineCount: number;
  labels: string[];
  provenance: ProvenanceReport;
}

export interface CheckRunOutput {
  title: string;
  summary: string;
  text: string;
}

function stripInlineComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(raw[i - 1])) {
        return raw.slice(0, i).trim();
      }
    }
  }
  return raw.trim();
}

function unquoteScalar(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function parseBool(raw: string): boolean | undefined {
  const v = unquoteScalar(raw).toLowerCase();
  if (v === 'true' || v === 'yes' || v === 'on') return true;
  if (v === 'false' || v === 'no' || v === 'off') return false;
  return undefined;
}

function parsePositiveInt(raw: string): number | undefined {
  const v = unquoteScalar(raw);
  if (!/^\d+$/.test(v)) return undefined;
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

function parseFlowArray(raw: string): string[] {
  const inner = raw.slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
    } else if (ch === ',' && !inSingle && !inDouble) {
      const cleaned = unquoteScalar(current);
      if (cleaned) items.push(cleaned);
      current = '';
    } else {
      current += ch;
    }
  }
  const last = unquoteScalar(current);
  if (last) items.push(last);
  return items;
}

/**
 * Lightweight zero-dependency YAML subset parser for `.github/botbadge.yml`.
 */
export function parsePolicyYaml(yaml: string | null | undefined): BotBadgePolicy {
  const policy: BotBadgePolicy = {
    ...DEFAULT_POLICY,
    protected_paths: [...DEFAULT_POLICY.protected_paths],
  };
  if (!yaml || !yaml.trim()) return policy;

  const lines = yaml.split(/\r?\n/);
  let currentArrayKey: 'protected_paths' | null = null;

  for (const rawLine of lines) {
    const trimmedNoComment = stripInlineComment(rawLine);
    if (!trimmedNoComment) continue;

    // Block list item (e.g. "  - .github/**")
    const listMatch = rawLine.match(/^\s+-\s+(.+)$/);
    if (listMatch && currentArrayKey === 'protected_paths') {
      const val = unquoteScalar(stripInlineComment(listMatch[1]));
      if (val) policy.protected_paths.push(val);
      continue;
    }

    // Top-level key: value
    const kvMatch = trimmedNoComment.match(/^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/);
    if (!kvMatch) {
      currentArrayKey = null;
      continue;
    }

    const key = kvMatch[1].trim().toLowerCase().replace(/-/g, '_');
    const rawVal = kvMatch[2].trim();
    currentArrayKey = null;

    switch (key) {
      case 'require_human_approval': {
        const b = parseBool(rawVal);
        if (b !== undefined) policy.require_human_approval = b;
        break;
      }
      case 'require_provenance': {
        const b = parseBool(rawVal);
        if (b !== undefined) policy.require_provenance = b;
        break;
      }
      case 'require_separation_of_duties': {
        const b = parseBool(rawVal);
        if (b !== undefined) policy.require_separation_of_duties = b;
        break;
      }
      case 'auto_labels': {
        const b = parseBool(rawVal);
        if (b !== undefined) policy.auto_labels = b;
        break;
      }
      case 'footer': {
        const b = parseBool(rawVal);
        if (b !== undefined) policy.footer = b;
        break;
      }
      case 'max_files': {
        policy.max_files = parsePositiveInt(rawVal);
        break;
      }
      case 'max_lines': {
        policy.max_lines = parsePositiveInt(rawVal);
        break;
      }
      case 'protected_paths': {
        policy.protected_paths = [];
        if (rawVal === '') {
          currentArrayKey = 'protected_paths';
        } else if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
          policy.protected_paths = parseFlowArray(rawVal);
        } else {
          const single = unquoteScalar(rawVal);
          if (single) policy.protected_paths.push(single);
        }
        break;
      }
      default:
        break;
    }
  }

  return policy;
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

/**
 * Pure zero-dependency glob matcher supporting `**`, `*`, and `?`.
 */
export function matchGlob(pattern: string, filePath: string): boolean {
  const normPattern = normalizePath(pattern.trim());
  const normPath = normalizePath(filePath.trim());
  if (!normPattern || !normPath) return false;

  let re = '^';
  let i = 0;
  while (i < normPattern.length) {
    const ch = normPattern[i];
    if (ch === '*') {
      if (normPattern[i + 1] === '*') {
        // Handle /**/ or **/ or /**
        if (normPattern[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 3;
        } else {
          re += '.*';
          i += 2;
        }
      } else {
        re += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      re += '[^/]';
      i += 1;
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  re += '$';
  return new RegExp(re).test(normPath);
}

function sanitizeLabelSegment(value: string): string {
  return value
    .trim()
    .replace(/^@/, '')
    .replace(/\[bot\]$/i, '')
    .replace(/\s+/g, '-')
    .replace(/[^A-Za-z0-9._:/-]/g, '')
    .toLowerCase();
}

function makeLabel(prefix: string, value: string | undefined): string | null {
  if (!value) return null;
  const clean = sanitizeLabelSegment(value);
  if (!clean) return null;
  // GitHub label names have a 50-character limit.
  const full = `${prefix}: ${clean}`;
  return full.slice(0, 50);
}

/**
 * Compute clean BotBadge auto-labels for an agent PR.
 */
export function computeAutoLabels(
  provenance: ProvenanceReport,
  policy: BotBadgePolicy,
): string[] {
  if (!policy.auto_labels || !provenance.isAgentPr) return [];

  const labels: string[] = ['by: botbadge'];
  const actor = provenance.role || stripBotSuffix(provenance.authorLogin);
  const candidates = [
    makeLabel('by', actor),
    makeLabel('engine', provenance.engine),
    makeLabel('model', provenance.model),
    makeLabel('from', provenance.requestedBy),
  ];

  for (const label of candidates) {
    if (label && !labels.includes(label)) {
      labels.push(label);
    }
  }

  return labels;
}

/**
 * Evaluate `.github/botbadge.yml` policy against PR provenance and changed files.
 */
export function evaluatePolicy(input: PolicyEvaluationInput): PolicyEvaluationResult {
  const { policy, provenance, files } = input;
  const violations: string[] = [];
  const notes: string[] = [];

  const fileCount = files.length;
  const lineCount = files.reduce(
    (acc, f) => acc + Math.max(0, f.additions) + Math.max(0, f.deletions),
    0,
  );

  const protectedPathsMatched =
    policy.protected_paths.length > 0
      ? files
          .map((f) => f.filename)
          .filter((filename) =>
            policy.protected_paths.some((pattern) => matchGlob(pattern, filename)),
          )
      : [];

  // Separation of duties applies whenever a conflict is detected and policy enables it.
  if (
    policy.require_separation_of_duties &&
    provenance.separationOfDutiesViolations.length > 0
  ) {
    violations.push(...provenance.separationOfDutiesViolations);
  }

  if (provenance.isAgentPr) {
    if (policy.require_provenance) {
      const missing: string[] = [];
      if (!provenance.engine) missing.push('Engine');
      if (!provenance.requestedBy) missing.push('Requested-by');
      if (!provenance.requesterKind) missing.push('Requester-kind');
      if (missing.length > 0) {
        violations.push(
          `Missing required provenance trailer(s): ${missing.join(', ')}`,
        );
      }
    }

    if (policy.require_human_approval && provenance.humanApprovers.length === 0) {
      violations.push('Human approval is required for agent pull requests');
    }

    if (protectedPathsMatched.length > 0) {
      if (provenance.humanApprovers.length === 0) {
        violations.push(
          `Agent touched protected path(s) requiring human approval: ${protectedPathsMatched.join(', ')}`,
        );
      } else {
        notes.push(
          `Protected path(s) (${protectedPathsMatched.join(', ')}) approved by human reviewer(s): ${provenance.humanApprovers.join(', ')}`,
        );
      }
    }

    if (policy.max_files !== undefined && fileCount > policy.max_files) {
      violations.push(
        `Changed file count (${fileCount}) exceeds policy limit max_files (${policy.max_files})`,
      );
    }

    if (policy.max_lines !== undefined && lineCount > policy.max_lines) {
      violations.push(
        `Changed line count (${lineCount}) exceeds policy limit max_lines (${policy.max_lines})`,
      );
    }
  } else {
    notes.push('Human-authored pull request (no AI agent provenance detected).');
  }

  const passed = violations.length === 0;
  const labels = computeAutoLabels(provenance, policy);

  return {
    passed,
    conclusion: passed ? 'success' : 'failure',
    violations,
    notes,
    protectedPathsMatched,
    fileCount,
    lineCount,
    labels,
    provenance,
  };
}

/**
 * Format a clear GitHub Check Run output (`title`, `summary`, `text`) for `BotBadge Provenance`.
 */
export function formatCheckRunOutput(
  result: PolicyEvaluationResult,
  policy: BotBadgePolicy,
): CheckRunOutput {
  const { provenance } = result;

  const title = result.passed
    ? provenance.isAgentPr
      ? `Provenance verified (${provenance.role ?? provenance.authorLogin})`
      : 'No AI agent provenance detected'
    : `${result.violations.length} provenance policy check${result.violations.length === 1 ? '' : 's'} failed`;

  const rows: Array<[string, string]> = [
    ['Author', `\`${provenance.authorLogin}\`${provenance.authorIsBot ? ' (bot)' : ''}`],
    ['Agent PR', provenance.isAgentPr ? 'Yes' : 'No'],
  ];
  if (provenance.role) rows.push(['Bot Role', `\`${provenance.role}\``]);
  if (provenance.engine) rows.push(['Engine', `\`${provenance.engine}\``]);
  if (provenance.model) rows.push(['Model', `\`${provenance.model}\``]);
  if (provenance.agent) rows.push(['Agent', `\`${provenance.agent}\``]);
  if (provenance.ranOn) rows.push(['Ran On', `\`${provenance.ranOn}\``]);
  if (provenance.requestedBy) {
    const kind = provenance.requesterKind ? ` (${provenance.requesterKind})` : '';
    rows.push(['Requested By', `\`${provenance.requestedBy}\`${kind}`]);
  }
  if (provenance.task) rows.push(['Task', `\`${provenance.task}\``]);
  if (provenance.tier) rows.push(['Cost Tier', `\`${provenance.tier}\``]);
  if (provenance.lane) rows.push(['Lane', `\`${provenance.lane}\``]);
  if (provenance.reviewedBy) {
    const verdict = provenance.reviewVerdict ? ` (${provenance.reviewVerdict})` : '';
    rows.push(['Reviewed By', `\`${provenance.reviewedBy}\`${verdict}`]);
  }
  rows.push([
    'Approvals',
    provenance.approvers.length > 0
      ? `${provenance.approvers.join(', ')} (${provenance.humanApprovers.length} human)`
      : 'None',
  ]);
  rows.push(['Diff Size', `${result.fileCount} file(s), ${result.lineCount} line(s)`]);

  const summaryParts: string[] = [];
  if (result.violations.length > 0) {
    summaryParts.push('### Policy Violations');
    for (const v of result.violations) {
      summaryParts.push(`- ${v}`);
    }
    summaryParts.push('');
  }
  if (result.notes.length > 0) {
    for (const n of result.notes) {
      summaryParts.push(`- ${n}`);
    }
    summaryParts.push('');
  }
  summaryParts.push('| Field | Value |');
  summaryParts.push('| --- | --- |');
  for (const [k, v] of rows) {
    summaryParts.push(`| ${k} | ${v} |`);
  }

  if (result.labels.length > 0) {
    summaryParts.push('');
    summaryParts.push(`**Auto-labels:** ${result.labels.map((l) => `\`${l}\``).join(', ')}`);
  }

  if (policy.footer) {
    summaryParts.push('');
    summaryParts.push('---');
    summaryParts.push(
      'Verified by [BotBadge](https://project-driver.com/botbadge/) - open-source AI agent identity and provenance for GitHub.',
    );
  }

  const summary = summaryParts.join('\n');

  const textParts: string[] = [
    '### Active Policy',
    `- \`require_human_approval\`: ${policy.require_human_approval}`,
    `- \`require_provenance\`: ${policy.require_provenance}`,
    `- \`require_separation_of_duties\`: ${policy.require_separation_of_duties}`,
    `- \`protected_paths\`: ${policy.protected_paths.length > 0 ? policy.protected_paths.map((p) => `\`${p}\``).join(', ') : '(none)'}`,
    `- \`max_files\`: ${policy.max_files ?? '(unlimited)'}`,
    `- \`max_lines\`: ${policy.max_lines ?? '(unlimited)'}`,
    `- \`auto_labels\`: ${policy.auto_labels}`,
  ];

  return {
    title,
    summary,
    text: textParts.join('\n'),
  };
}
