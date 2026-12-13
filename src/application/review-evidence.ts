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
