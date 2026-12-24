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
  /** Where a moved file came from. Moving a protected file away is a change to it. */
  previousFilename?: string;
  additions: number;
  deletions: number;
}

export interface PolicyEvaluationInput {
  policy: BotBadgePolicy;
  provenance: ProvenanceReport;
  files: PullRequestFile[];
  /** False when GitHub could not list every changed file. */
  filesComplete?: boolean;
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
          .flatMap((f) => (f.previousFilename ? [f.previousFilename, f.filename] : [f.filename]))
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
          `The commits do not say: ${missing.join(', ')}. Your policy asks for them.`,
        );
      }
    }

    if (policy.require_human_approval && provenance.humanApprovers.length === 0) {
      violations.push('A person has to approve changes made by a bot. Nobody has yet.');
    }

    if (input.filesComplete === false && policy.protected_paths.length > 0 && provenance.humanApprovers.length === 0) {
      violations.push('This change is too large for GitHub to list every file, so protected files cannot be ruled out. A person has to approve it.');
    }

    if (protectedPathsMatched.length > 0) {
      if (provenance.humanApprovers.length === 0) {
        violations.push(
          `A bot changed protected files, and a person has to approve that: ${fileList(protectedPathsMatched)}`,
        );
      } else {
        notes.push(
          `Protected files changed and approved by ${provenance.humanApprovers.join(', ')}: ${fileList(protectedPathsMatched)}`,
        );
      }
    }

    if (policy.max_files !== undefined && fileCount > policy.max_files) {
      violations.push(
        `${fileCount} files changed. Your limit for a bot is ${policy.max_files}.`,
      );
    }

    if (policy.max_lines !== undefined && lineCount > policy.max_lines) {
      violations.push(
        `${lineCount} lines changed. Your limit for a bot is ${policy.max_lines}.`,
      );
    }
  } else {
    notes.push('No bot found in this pull request, so there is nothing to check.');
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

/** Text from a commit or a file name, made safe to sit in a table cell: a bot must not be able to draw its own report. */
function cell(value: string): string {
  const flat = value.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/`/g, "'").replace(/\|/g, '/').trim();
  return `\`${flat.length > 120 ? `${flat.slice(0, 117)}...` : flat || ' '}\``;
}

/** Up to ten names, so one change cannot flood the report. */
function fileList(names: string[]): string {
  const shown = [...new Set(names)];
  return shown.slice(0, 10).map(cell).join(', ') + (shown.length > 10 ? ` and ${shown.length - 10} more` : '');
}

/**
 * The report people read on the pull request. It keeps two things apart: what GitHub itself knows (who opened it, who
 * approved it, what changed) and what the commits only say about themselves.
 */
export function formatCheckRunOutput(
  result: PolicyEvaluationResult,
  policy: BotBadgePolicy,
): CheckRunOutput {
  const { provenance } = result;
  const n = result.violations.length;
  const who = provenance.role ?? stripBotSuffix(provenance.authorLogin);
  const title = !result.passed
    ? n === 1 ? '1 thing needs attention' : `${n} things need attention`
    : provenance.isAgentPr ? `Made by a bot, within your rules (${who.replace(/[\u0000-\u001f`|]+/g, ' ').slice(0, 60)})` : 'No bot in this pull request';

  const out: string[] = [];
  if (n > 0) out.push('### Needs attention', '', ...result.violations.map((v) => `- ${v}`), '');
  if (result.notes.length > 0) out.push(...result.notes.map((v) => `- ${v}`), '');

  const approvals = provenance.approvers.length === 0
    ? 'Nobody yet'
    : `${provenance.approvers.map(cell).join(', ')} (${provenance.humanApprovers.length === 1 ? '1 person' : `${provenance.humanApprovers.length} people`})`;
  out.push('### What GitHub shows', '', '| | |', '| --- | --- |', `| Opened by | ${cell(provenance.authorLogin)}${provenance.authorIsBot ? ', a bot' : ''} |`, `| Approved by | ${approvals} |`, `| Size | ${result.fileCount} ${result.fileCount === 1 ? 'file' : 'files'}, ${result.lineCount} ${result.lineCount === 1 ? 'line' : 'lines'} |`);

  const said: Array<[string, string | undefined]> = [
    ['Job', provenance.role], ['Tool', provenance.engine], ['Model', provenance.model], ['Agent', provenance.agent],
    ['Computer', provenance.ranOn], ['Asked for by', provenance.requestedBy], ['Asked by a', provenance.requesterKind],
    ['Task', provenance.task], ['Cost', provenance.tier], ['Lane', provenance.lane],
    ['Reviewed by', provenance.reviewedBy], ['Review result', provenance.reviewVerdict],
  ];
  const rows = said.filter((r): r is [string, string] => Boolean(r[1]));
  if (rows.length > 0) out.push('', '### What the commits say', '', 'Written by whoever made the commit. GitHub does not check it.', '', '| | |', '| --- | --- |', ...rows.map(([k, v]) => `| ${k} | ${cell(v)} |`));
  if (policy.footer) out.push('', '[BotBadge](https://project-driver.com/botbadge/) is free and open source.');

  const yes = (b: boolean) => (b ? 'Yes' : 'No');
  const text = [
    '### Your rules', '', 'From `.github/botbadge.yml` on the branch this will merge into.', '', '| | |', '| --- | --- |',
    `| A person must approve every bot change | ${yes(policy.require_human_approval)} |`,
    `| Commits must say which tool and who asked | ${yes(policy.require_provenance)} |`,
    `| A bot cannot approve its own work | ${yes(policy.require_separation_of_duties)} |`,
    `| Protected files | ${policy.protected_paths.length > 0 ? fileList(policy.protected_paths) : 'None'} |`,
    `| Most files in a bot change | ${policy.max_files ?? 'No limit'} |`,
    `| Most lines in a bot change | ${policy.max_lines ?? 'No limit'} |`,
  ].join('\n');
  return { title, summary: out.join('\n'), text };
}
