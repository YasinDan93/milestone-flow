import type { ReviewEvidenceDeclaration } from '../domain/execution/adapters.ts';

export type ReviewStageName = 'internal_independent' | 'external_reviewer';

export interface ReviewStagePolicyInput {
  internal_independent_review_enabled?: boolean;
  external_review_mode?: 'optional' | 'required';
  external_reviewer_configured?: boolean;
}

export interface ReviewStagePolicyDefaults {
  internal_reviewer_adapter_id?: string | null;
  external_reviewer_adapter_id?: string | null;
}

/** Shared single source of truth for effective required review stages per card,
 * called identically by dispatch (autonomous-runner), verification, AND closeout! */
export function resolveEffectiveRequiredReviewStages(
  policy: ReviewStagePolicyInput | undefined,
  defaults: ReviewStagePolicyDefaults = {},
): ReviewStageName[] {
  const internalReq = policy?.internal_independent_review_enabled ?? Boolean(defaults.internal_reviewer_adapter_id);
  const externalConfigured = policy?.external_reviewer_configured ?? Boolean(defaults.external_reviewer_adapter_id);
  const externalMode = policy?.external_review_mode ?? (externalConfigured ? 'required' : 'optional');
  const externalReq = externalMode === 'required' || externalConfigured;
  const stages: ReviewStageName[] = [];
  if (internalReq) stages.push('internal_independent');
  if (externalReq) stages.push('external_reviewer');
  return stages;
}

export function isValidReviewEvidenceDeclaration(value: unknown): value is ReviewEvidenceDeclaration {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.provides_native_session === 'boolean' &&
    (obj.isolation_evidence_kind === 'isolated_process' ||
      obj.isolation_evidence_kind === 'isolated_context' ||
      obj.isolation_evidence_kind === 'none')
  );
}

export interface ReviewEvidenceEvaluationInput {
  reviewer_adapter_id: string;
  reviewer_session_ref: string;
  implementer_session_ref?: string | null;
  review_id?: string | null;
  implementer_attempt_id?: string | null;
  implementer_sessions?: ReadonlySet<string>;
  implementer_attempt_ids?: ReadonlySet<string>;
  implementer_native_sessions?: ReadonlySet<string>;
  implementer_native_threads?: ReadonlySet<string>;
  declaration: ReviewEvidenceDeclaration | null | undefined;
  /** Must be true for live verdicts and for persisted receipts with valid parseable `verdict_json`. */
  verdict_json_present: boolean;
  native_session_id?: string | null;
  native_thread_id?: string | null;
  isolation_evidence?: Record<string, unknown> | null;
}

export interface ReviewEvidenceEvaluationResult {
  status: 'verified' | 'insufficient_evidence' | 'invalid';
  sufficient: boolean;
  reasons: string[];
}

/** Shared single source of truth for review independence/isolation evidence evaluation (D13):
 * - ZERO adapter-name regex exemptions (e.g. `agy`, `fake`, `codex-cli` are judged strictly by declaration + actual fields).
 * - ZERO `mode` substring matching.
 * - Legacy receipts lacking `verdict_json` evaluate to `insufficient_evidence`. */
export function evaluateReviewReceiptEvidence(
  input: ReviewEvidenceEvaluationInput,
): ReviewEvidenceEvaluationResult {
  const invalidReasons: string[] = [];
  if (!input.reviewer_adapter_id || !input.reviewer_adapter_id.trim()) {
    invalidReasons.push('missing_reviewer_adapter_id');
  }
  if (!input.reviewer_session_ref || !input.reviewer_session_ref.trim()) {
    invalidReasons.push('missing_reviewer_session_ref');
  }
  if (input.implementer_session_ref && input.reviewer_session_ref === input.implementer_session_ref) {
    invalidReasons.push('reviewer_session_matches_implementer_session');
  }
  if (input.implementer_sessions?.has(input.reviewer_session_ref)) {
    invalidReasons.push('reviewer_session_in_implementer_sessions');
  }
  if (input.review_id && input.implementer_attempt_id && input.review_id === input.implementer_attempt_id) {
    invalidReasons.push('review_id_matches_implementer_attempt_id');
  }
  if (input.review_id && input.implementer_attempt_ids?.has(input.review_id)) {
    invalidReasons.push('review_id_in_implementer_attempts');
  }
  const nativeSess = typeof input.native_session_id === 'string' ? input.native_session_id.trim() : '';
  const nativeThread = typeof input.native_thread_id === 'string' ? input.native_thread_id.trim() : '';
  if (nativeSess && input.implementer_native_sessions?.has(nativeSess)) {
    invalidReasons.push('native_session_collides_with_implementer');
  }
  if (nativeThread && input.implementer_native_threads?.has(nativeThread)) {
    invalidReasons.push('native_thread_collides_with_implementer');
  }
  if (invalidReasons.length > 0) {
    return { status: 'invalid', sufficient: false, reasons: invalidReasons };
  }

  const insufficientReasons: string[] = [];
  if (!input.verdict_json_present) {
    insufficientReasons.push('missing_verdict_json');
  }

  const decl = isValidReviewEvidenceDeclaration(input.declaration) ? input.declaration : null;
  if (!decl) {
    insufficientReasons.push('missing_adapter_evidence_declaration');
    return { status: 'insufficient_evidence', sufficient: false, reasons: insufficientReasons };
  }

  if (decl.isolation_evidence_kind === 'none') {
    insufficientReasons.push('adapter_declares_no_isolation_evidence');
  }

  if (decl.provides_native_session) {
    if (!nativeSess && !nativeThread) {
      insufficientReasons.push('missing_declared_native_session_id');
    }
  }

  const ev =
    input.isolation_evidence && typeof input.isolation_evidence === 'object' && !Array.isArray(input.isolation_evidence)
      ? input.isolation_evidence
      : null;

  if (decl.isolation_evidence_kind === 'isolated_process') {
    const hasPid = typeof ev?.process_pid === 'number' && Number.isSafeInteger(ev.process_pid) && ev.process_pid > 0;
    const hasExe = typeof ev?.executable === 'string' && ev.executable.trim().length > 0;
    if (!ev || ev.ephemeral !== true || ev.readonly_sandbox !== true || (!hasPid && !hasExe)) {
      insufficientReasons.push('missing_declared_process_isolation_evidence');
    }
  } else if (decl.isolation_evidence_kind === 'isolated_context') {
    const hasCtxId = typeof ev?.context_id === 'string' && ev.context_id.trim().length > 0;
    if (!ev || ev.ephemeral !== true || ev.readonly_sandbox !== true || (!hasCtxId && !nativeSess && !nativeThread)) {
      insufficientReasons.push('missing_declared_context_isolation_evidence');
    }
  }

  if (insufficientReasons.length > 0) {
    return { status: 'insufficient_evidence', sufficient: false, reasons: insufficientReasons };
  }
  return { status: 'verified', sufficient: true, reasons: [] };
}

/** Strictly decode UTF-8 text while rejecting NUL and ALL non-whitespace C0/DEL control bytes
 * (allowing only \t=0x09, \n=0x0A, \r=0x0D) and any invalid UTF-8 byte sequences. */
export function decodeStrictUtf8TextOrNull(buf: Uint8Array): string | null {
  for (let i = 0; i < buf.length; i += 1) {
    const b = buf[i]!;
    // Reject ALL C0 control bytes (0x00..0x1F) except \t (0x09), \n (0x0A), \r (0x0D), plus DEL (0x7F).
    if ((b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) || b === 0x7f) {
      return null;
    }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    return null;
  }
}

interface DiffLine {
  /** Line content preserving any trailing `\r` from `\r\n` endings so diffs apply byte-for-byte via `git apply`. */
  content: string;
  /** True iff the original line was terminated by `\n` (either `\n` or `\r\n`). */
  hasNewline: boolean;
}

function splitLinesPreservingCr(raw: string): DiffLine[] {
  if (!raw) return [];
  const out: DiffLine[] = [];
  let start = 0;
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === '\n') {
      out.push({ content: raw.slice(start, i), hasNewline: true });
      start = i + 1;
    }
  }
  if (start < raw.length) {
    out.push({ content: raw.slice(start), hasNewline: false });
  }
  return out;
}

/** Pure-JS O(N) compact unified diff generator (no child process / git dependency) for deleted or >48 KiB modified files.
 * Preserves trailing-newline and raw `\r` bytes on context and +/- lines so patches reproduce target bytes cleanly via `git apply`.
 * Lives in OSS-exported `review-evidence.ts` so both `verification.ts` and `reviewer-isolation.ts` share it cleanly. */
export function buildCompactUnifiedDiff(
  relPath: string,
  beforeText: string | null,
  afterText: string | null,
  contextLines = 3,
): string {
  const pushDiffLine = (target: string[], prefixChar: ' ' | '-' | '+', line: DiffLine): void => {
    target.push(`${prefixChar}${line.content}`);
    if (!line.hasNewline) {
      target.push('\\ No newline at end of file');
    }
  };

  if (afterText === null) {
    const oldLines = splitLinesPreservingCr(beforeText ?? '');
    const out = [`--- a/${relPath}`, '+++ /dev/null', `@@ -1,${oldLines.length} +0,0 @@`];
    for (const line of oldLines) pushDiffLine(out, '-', line);
    return out.join('\n');
  }
  const rawBefore = beforeText ?? '';
  if (rawBefore === afterText) return '';
  const a = splitLinesPreservingCr(rawBefore);
  const b = splitLinesPreservingCr(afterText);
  const sameLine = (x: DiffLine, y: DiffLine): boolean => x.content === y.content && x.hasNewline === y.hasNewline;
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && sameLine(a[prefix]!, b[prefix]!)) prefix += 1;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    sameLine(a[a.length - 1 - suffix]!, b[b.length - 1 - suffix]!)
  ) {
    suffix += 1;
  }
  if (prefix === a.length && prefix === b.length) return '';
  const aStart = Math.max(0, prefix - contextLines);
  const bStart = Math.max(0, prefix - contextLines);
  const aEnd = Math.min(a.length, a.length - suffix + contextLines);
  const bEnd = Math.min(b.length, b.length - suffix + contextLines);
  const aCount = aEnd - aStart;
  const bCount = bEnd - bStart;
  const aHdrStart = aCount === 0 ? aStart : aStart + 1;
  const bHdrStart = bCount === 0 ? bStart : bStart + 1;
  const lines: string[] = [
    `--- a/${relPath}`,
    `+++ b/${relPath}`,
    `@@ -${aHdrStart},${aCount} +${bHdrStart},${bCount} @@`,
  ];
  for (let i = aStart; i < prefix; i += 1) pushDiffLine(lines, ' ', a[i]!);
  for (let i = prefix; i < a.length - suffix; i += 1) pushDiffLine(lines, '-', a[i]!);
  for (let i = prefix; i < b.length - suffix; i += 1) pushDiffLine(lines, '+', b[i]!);
  for (let i = a.length - suffix; i < aEnd; i += 1) pushDiffLine(lines, ' ', a[i]!);
  return `${lines.join('\n')}\n`;
}
