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
  /** Parse errors from a malformed `.github/botbadge.yml` file (causes fail-closed on agent PRs). */
  errors?: string[];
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
  /** False when GitHub could not list every commit (250-commit limit or count mismatch). */
  commitsComplete?: boolean;
  /** False when the review list hit the pagination cap and later reviews may be missing. */
  reviewsComplete?: boolean;
  /** False when the PR head/base changed concurrently while policy inputs were fetched. */
  revisionConsistent?: boolean;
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
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (raw[i + 1] === "'") {
          i += 1;
          continue;
        }
        inSingle = false;
      }
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === '#') {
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

function parseQuotedPathScalar(s: string): { value?: string; error?: string } {
  if (s.startsWith('"')) {
    let out = '';
    let escaped = false;
    let closed = false;
    for (let i = 1; i < s.length; i++) {
      const ch = s[i];
      if (escaped) {
        if (ch === '"' || ch === '\\' || ch === '/') out += ch;
        else if (ch === 'n') out += '\n';
        else if (ch === 'r') out += '\r';
        else if (ch === 't') out += '\t';
        else {
          return { error: `unsupported escape sequence '\\${ch}' in protected_paths.` };
        }
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        if (i !== s.length - 1) {
          return { error: 'unexpected text after closing quote in protected_paths.' };
        }
        closed = true;
        break;
      }
      out += ch;
    }
    if (!closed) {
      return { error: 'unclosed quote in protected_paths.' };
    }
    if (!out.trim()) {
      return { error: 'empty entry in protected_paths.' };
    }
    return { value: out };
  }

  if (s.startsWith("'")) {
    let out = '';
    let closed = false;
    for (let i = 1; i < s.length; i++) {
      const ch = s[i];
      if (ch === "'") {
        if (s[i + 1] === "'") {
          out += "'";
          i += 1;
          continue;
        }
        if (i !== s.length - 1) {
          return { error: 'unexpected text after closing quote in protected_paths.' };
        }
        closed = true;
        break;
      }
      out += ch;
    }
    if (!closed) {
      return { error: 'unclosed quote in protected_paths.' };
    }
    if (!out.trim()) {
      return { error: 'empty entry in protected_paths.' };
    }
    return { value: out };
  }

  return {};
}

function parsePathScalar(raw: string, inFlow: boolean): { value?: string; error?: string } {
  const s = raw.trim();
  if (!s) {
    return { error: 'empty entry in protected_paths.' };
  }
  if (s.startsWith('"') || s.startsWith("'")) {
    return parseQuotedPathScalar(s);
  }
  if (/^-(?:\s|$)/.test(s)) {
    return { error: 'nested YAML structure is not allowed in protected_paths.' };
  }
  if (/^\?(?:\s|$)/.test(s)) {
    return { error: 'explicit YAML mapping-key syntax is not allowed in protected_paths.' };
  }
  if (s.startsWith('|') || s.startsWith('>')) {
    return { error: 'multiline block scalar is not supported in protected_paths.' };
  }
  if (s.startsWith('&') || s.startsWith('!')) {
    return { error: 'YAML anchors and tags are not supported in protected_paths.' };
  }
  if (/[\[\]{}]/.test(s)) {
    return {
      error: 'unsupported YAML flow collection or bracket syntax in protected_paths.',
    };
  }
  if (/:(?:\s|$)/.test(s)) {
    return { error: 'nested YAML structure is not allowed in protected_paths.' };
  }
  if (inFlow && s.includes(',')) {
    return { error: 'malformed entry in protected_paths list.' };
  }
  if (s.includes('"') || s.includes("'")) {
    return { error: 'unexpected quote character in protected_paths.' };
  }
  return { value: s };
}

function parseFlowArray(raw: string): { items: string[]; error?: string } {
  const inner = raw.slice(1, -1).trim();
  if (!inner) return { items: [] };
  const items: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (inDouble) {
      if (escaped) {
        current += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        current += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      }
      current += ch;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (inner[i + 1] === "'") {
          current += "''";
          i += 1;
          continue;
        }
        inSingle = false;
      }
      current += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
    } else if (ch === "'") {
      inSingle = true;
      current += ch;
    } else if (ch === '[' || ch === ']' || ch === '{' || ch === '}') {
      return {
        items: [],
        error: 'nested or unbalanced collection syntax is not allowed in protected_paths list.',
      };
    } else if (ch === ',') {
      const parsed = parsePathScalar(current, true);
      if (parsed.error) return { items: [], error: parsed.error };
      items.push(parsed.value!);
      current = '';
    } else {
      current += ch;
    }
  }
  if (inSingle || inDouble) {
    return { items: [], error: 'unclosed quote in protected_paths list.' };
  }
  if (current.trim() !== '') {
    const parsed = parsePathScalar(current, true);
    if (parsed.error) return { items: [], error: parsed.error };
    items.push(parsed.value!);
  } else if (items.length === 0) {
    return { items: [], error: 'empty entry in protected_paths list.' };
  }
  return { items };
}

/**
 * Lightweight zero-dependency YAML subset parser for `.github/botbadge.yml`.
 * Supports standard indented and zero-indented block lists under `protected_paths`,
 * and records `errors` on malformed lines or values so policy evaluation fails closed.
 */
export function parsePolicyYaml(yaml: string | null | undefined): BotBadgePolicy {
  const policy: BotBadgePolicy = {
    ...DEFAULT_POLICY,
    protected_paths: [...DEFAULT_POLICY.protected_paths],
  };
  if (!yaml || !yaml.trim()) return policy;

  const lines = yaml.split(/\r?\n/);
  const errors: string[] = [];
  const seenKeys = new Set<string>();
  let currentArrayKey: 'protected_paths' | null = null;
  let currentArrayIgnore = false;
  let currentListIndent: number | null = null;
  let sawContent = false;
  let sawDocumentStart = false;
  let sawDocumentEnd = false;

  for (let i = 0; i < lines.length; i++) {
    const lineNumber = i + 1;
    const rawLine = lines[i];
    const trimmedNoComment = stripInlineComment(rawLine);
    if (!trimmedNoComment) continue;

    const leadingWs = rawLine.match(/^[ \t]*/)?.[0] ?? '';
    if (leadingWs.includes('\t')) {
      currentArrayKey = null;
      currentArrayIgnore = false;
      currentListIndent = null;
      errors.push(`Line ${lineNumber}: tabs are not allowed for indentation in .github/botbadge.yml.`);
      continue;
    }
    const indent = leadingWs.length;

    if (sawDocumentEnd) {
      errors.push(`Line ${lineNumber}: unexpected content after YAML document end marker.`);
      continue;
    }

    if (trimmedNoComment === '---') {
      if (indent !== 0 || sawContent || sawDocumentStart) {
        errors.push(`Line ${lineNumber}: unexpected YAML document separator.`);
      }
      sawDocumentStart = true;
      currentArrayKey = null;
      currentArrayIgnore = false;
      currentListIndent = null;
      continue;
    }
    if (trimmedNoComment === '...') {
      if (indent !== 0) {
        errors.push(`Line ${lineNumber}: unexpected indentation on YAML document end marker.`);
      }
      currentArrayKey = null;
      currentArrayIgnore = false;
      currentListIndent = null;
      sawDocumentEnd = true;
      continue;
    }

    sawContent = true;

    // Block list item: supports both indented ("  - .github/**") and valid zero-indented ("- .github/**") YAML,
    // requiring consistent indentation across all items in the sequence.
    const listMatch = rawLine.match(/^([ ]*)-(?:[ \t]+(.*))?$/);
    if (listMatch) {
      if (currentArrayKey === 'protected_paths') {
        if (currentListIndent === null) {
          currentListIndent = indent;
        } else if (indent !== currentListIndent) {
          errors.push(`Line ${lineNumber}: inconsistent list indentation under protected_paths.`);
          continue;
        }
        const itemClean = stripInlineComment(listMatch[2] ?? '');
        const parsed = parsePathScalar(itemClean, false);
        if (parsed.error) {
          errors.push(`Line ${lineNumber}: ${parsed.error}`);
        } else if (!currentArrayIgnore && parsed.value) {
          policy.protected_paths.push(parsed.value);
        }
      } else {
        errors.push(`Line ${lineNumber}: list entry is not under protected_paths.`);
      }
      continue;
    }

    // Any non-list line ends the active block list.
    currentArrayKey = null;
    currentArrayIgnore = false;
    currentListIndent = null;

    // Top-level mapping keys must start at column 0 (no nested or mis-indented mappings).
    if (indent !== 0) {
      errors.push(`Line ${lineNumber}: unexpected indentation in .github/botbadge.yml.`);
      continue;
    }

    // Top-level key: value (colon must be followed by whitespace or end-of-line)
    const kvMatch = trimmedNoComment.match(/^([A-Za-z_][A-Za-z0-9_-]*):(?:\s+(.*))?$/);
    if (!kvMatch) {
      errors.push(`Line ${lineNumber}: could not read this line in .github/botbadge.yml.`);
      continue;
    }

    const key = kvMatch[1].trim().toLowerCase().replace(/-/g, '_');
    const rawVal = (kvMatch[2] ?? '').trim();

    if (seenKeys.has(key)) {
      errors.push(`Line ${lineNumber}: duplicate rule '${key}'.`);
      if (key === 'protected_paths' && rawVal === '') {
        currentArrayKey = 'protected_paths';
        currentArrayIgnore = true;
      }
      continue;
    }
    seenKeys.add(key);

    switch (key) {
      case 'require_human_approval': {
        const b = parseBool(rawVal);
        if (b !== undefined) policy.require_human_approval = b;
        else errors.push(`Line ${lineNumber}: require_human_approval must be true or false.`);
        break;
      }
      case 'require_provenance': {
        const b = parseBool(rawVal);
        if (b !== undefined) policy.require_provenance = b;
        else errors.push(`Line ${lineNumber}: require_provenance must be true or false.`);
        break;
      }
      case 'require_separation_of_duties': {
        const b = parseBool(rawVal);
        if (b !== undefined) policy.require_separation_of_duties = b;
        else errors.push(`Line ${lineNumber}: require_separation_of_duties must be true or false.`);
        break;
      }
      case 'auto_labels': {
        const b = parseBool(rawVal);
        if (b !== undefined) policy.auto_labels = b;
        else errors.push(`Line ${lineNumber}: auto_labels must be true or false.`);
        break;
      }
      case 'footer': {
        const b = parseBool(rawVal);
        if (b !== undefined) policy.footer = b;
        else errors.push(`Line ${lineNumber}: footer must be true or false.`);
        break;
      }
      case 'max_files': {
        const n = parsePositiveInt(rawVal);
        if (n !== undefined) policy.max_files = n;
        else errors.push(`Line ${lineNumber}: max_files must be a whole number greater than 0.`);
        break;
      }
      case 'max_lines': {
        const n = parsePositiveInt(rawVal);
        if (n !== undefined) policy.max_lines = n;
        else errors.push(`Line ${lineNumber}: max_lines must be a whole number greater than 0.`);
        break;
      }
      case 'protected_paths': {
        policy.protected_paths = [];
        if (rawVal === '') {
          currentArrayKey = 'protected_paths';
        } else if (rawVal.startsWith('[')) {
          if (!rawVal.endsWith(']')) {
            errors.push(`Line ${lineNumber}: protected_paths list is missing a closing ].`);
          } else {
            const parsed = parseFlowArray(rawVal);
            if (parsed.error) errors.push(`Line ${lineNumber}: ${parsed.error}`);
            else policy.protected_paths = parsed.items;
          }
        } else {
          const parsed = parsePathScalar(rawVal, false);
          if (parsed.error) errors.push(`Line ${lineNumber}: ${parsed.error}`);
          else if (parsed.value) policy.protected_paths.push(parsed.value);
        }
        break;
      }
      default:
        errors.push(`Line ${lineNumber}: unknown rule '${key}'.`);
        break;
    }
  }

  if (errors.length > 0) {
    policy.errors = errors;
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

  // Fail closed immediately if PR head/base moved concurrently while reading files, commits, or reviews.
  if (input.revisionConsistent === false) {
    return {
      passed: false,
      conclusion: 'failure',
      violations: [
        'This pull request changed while BotBadge was reading it, so its files, commits, and reviews could not be matched to this commit.',
      ],
      notes: [],
      protectedPathsMatched: [],
      fileCount: 0,
      lineCount: 0,
      labels: [],
      provenance,
    };
  }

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

  // Fail closed before classifying human vs bot when GitHub's 250-commit limit or count mismatch
  // prevented reading the full commit history: hidden commits could contain bot actors or trailers.
  const commitsComplete =
    input.commitsComplete !== false && provenance.commitsComplete !== false;
  if (!commitsComplete) {
    violations.push(
      'This pull request has too many commits to read in full, so bot authors and self-approval rules cannot be checked completely.',
    );
  }

  if (provenance.isAgentPr) {
    if (policy.errors && policy.errors.length > 0) {
      violations.push(
        `Your .github/botbadge.yml could not be read cleanly, so bot changes are stopped until it is fixed: ${policy.errors.slice(0, 5).join(' ')}`,
      );
    }

    if (input.reviewsComplete === false) {
      violations.push(
        'This pull request has too many reviews to read in full, so approvals and self-approval rules cannot be checked completely.',
      );
    }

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
    } else if (input.filesComplete === false && policy.max_files !== undefined) {
      violations.push(
        `This change is too large for GitHub to list every file, so your ${policy.max_files}-file limit for a bot cannot be checked completely.`,
      );
    }

    if (policy.max_lines !== undefined && lineCount > policy.max_lines) {
      violations.push(
        `${lineCount} lines changed. Your limit for a bot is ${policy.max_lines}.`,
      );
    } else if (input.filesComplete === false && policy.max_lines !== undefined) {
      violations.push(
        `This change is too large for GitHub to list every file, so your ${policy.max_lines}-line limit for a bot cannot be checked completely.`,
      );
    }
  } else if (commitsComplete) {
    notes.push('No bot found in this pull request, so there is nothing to check.');
    if (policy.errors && policy.errors.length > 0) {
      notes.push(
        `Your .github/botbadge.yml on the base branch has a formatting error (${policy.errors[0]}). Bot pull requests will fail until it is fixed.`,
      );
    }
  } else {
    if (policy.errors && policy.errors.length > 0) {
      violations.push(
        `Your .github/botbadge.yml could not be read cleanly, so bot changes are stopped until it is fixed: ${policy.errors.slice(0, 5).join(' ')}`,
      );
    }
    if (input.reviewsComplete === false) {
      violations.push(
        'This pull request has too many reviews to read in full, so approvals and self-approval rules cannot be checked completely.',
      );
    }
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
