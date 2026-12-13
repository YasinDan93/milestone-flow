import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolveExistingPathPosixOrder } from '../host/shared/trusted-paths.ts';
import {
  type ObservedUsage,
  type ReviewEvidenceDeclaration,
  type ReviewerAdapter,
  type ReviewFinding,
  type ReviewIsolationEvidence,
  type ReviewPacket,
  type ReviewVerdict,
} from '../domain/execution/adapters.ts';
import type { CandidateManifest } from '../domain/execution/workspace.ts';
import { terminateProcessTree } from '../adapters/codex/codex-worker-parsing.ts';
import { workerEnvironment } from './verification-policy.ts';
import {
  prepareSandboxedSpawn,
  protectedControlSecretPaths,
  type SandboxNetworkPolicy,
} from '../platform/macos/sandbox-exec.ts';
import { ProtocolError } from '../protocol/errors.ts';
import {
  evaluateReviewReceiptEvidence,
  resolveEffectiveRequiredReviewStages,
} from './review-evidence.ts';

import {
  validateCheckNetworkPolicy,
  type CheckCommandSpec,
  type VerificationPolicy,
} from './verification-policy.ts';
export { validateCheckNetworkPolicy, type CheckCommandSpec, type VerificationPolicy };

export interface CheckRunResult {
  check_id: string;
  passed: boolean;
  sandbox_applied: boolean;
  exit_code: number | null;
  signal: string | null;
  timed_out: boolean;
  duration_ms: number;
  stdout_excerpt: string;
  stderr_excerpt: string;
}

export interface CheckSandboxOptions {
  mode?: 'readOnly' | 'workspaceWrite';
  denied_read_paths?: readonly string[];
  denied_write_paths?: readonly string[];
  control_root?: string;
  allow_unsandboxed_when_nested?: boolean;
}

export interface ReviewStageRecord {
  stage: 'internal_independent' | 'external_reviewer';
  status: 'passed' | 'changes_required' | 'insufficient_evidence' | 'skipped' | 'unavailable' | 'timed_out' | 'invalid_output';
  calls: number;
  score: number | null;
  reason: string | null;
  separate_context_id: string | null;
  reviewer_adapter_id: string | null;
  verdict: ReviewVerdict | null;
}

export interface VerificationOutcome {
  verification_id: string;
  attempt_id: string;
  candidate_digest: string;
  passed: boolean;
  insufficient_evidence?: boolean;
  requires_repair: boolean;
  blocked_on_reviewer: boolean;
  checks: CheckRunResult[];
  internal_review: ReviewStageRecord;
  external_review: ReviewStageRecord;
  failure_summary: string | null;
}

/** Run one deterministic verification command inside an OS-enforced Seatbelt sandbox.
 * Never uses `shell: true`; denies network and protected host paths; owns process group for timeout cleanup. */
export async function runDeterministicCheck(
  workspaceDir: string,
  spec: CheckCommandSpec,
  sandboxOptions: CheckSandboxOptions = {},
): Promise<CheckRunResult> {
  if (!spec.executable || !spec.executable.startsWith('/')) {
    throw new ProtocolError('INVALID_ARGUMENT', `Check "${spec.id}" requires an absolute executable path.`);
  }
  const networkPolicy = validateCheckNetworkPolicy(spec.network_policy, `check "${spec.id}"`);
  const cwd = resolveExistingPathPosixOrder(workspaceDir);
  const deniedReads = [
    ...(sandboxOptions.denied_read_paths ?? []),
    ...(sandboxOptions.control_root ? protectedControlSecretPaths(sandboxOptions.control_root) : []),
  ];
  const plan = prepareSandboxedSpawn({
    executable: spec.executable,
    argv: spec.argv,
    workspace_dir: cwd,
    mode: sandboxOptions.mode ?? 'readOnly',
    network_policy: networkPolicy,
    ...(deniedReads.length > 0 ? { denied_read_paths: deniedReads } : {}),
    ...(sandboxOptions.denied_write_paths ? { denied_write_paths: sandboxOptions.denied_write_paths } : {}),
    allow_unsandboxed_when_nested: Boolean(sandboxOptions.allow_unsandboxed_when_nested),
  });

  const env = workerEnvironment(process.env);
  env.TMPDIR = plan.private_tmp_dir;
  const startedAt = Date.now();

  try {
    const child = spawn(plan.command, plan.argv, {
      cwd,
      env,
      detached: process.platform !== 'win32',
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;
    let timedOut = false;
    let settled = false;
    const maxCapture = 256 * 1024;

    child.stdout?.on('data', (c: Buffer) => {
      if (outLen < maxCapture) {
        outChunks.push(c.subarray(0, maxCapture - outLen));
        outLen += c.length;
      }
    });
    child.stderr?.on('data', (c: Buffer) => {
      if (errLen < maxCapture) {
        errChunks.push(c.subarray(0, maxCapture - errLen));
        errLen += c.length;
      }
    });

    const timer = setTimeout(() => {
      if (!settled) {
        timedOut = true;
        void terminateProcessTree(child.pid);
      }
    }, Math.max(1, spec.timeout_seconds) * 1000);
    timer.unref();

    return await new Promise<CheckRunResult>((resolveResult) => {
      const finish = (code: number | null, signal: NodeJS.Signals | null, err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const stdout = Buffer.concat(outChunks).toString('utf8');
        const stderr = err ? err.message : Buffer.concat(errChunks).toString('utf8');
        resolveResult({
          check_id: spec.id,
          passed: !err && !timedOut && code === 0,
          sandbox_applied: plan.sandbox_applied,
          exit_code: code,
          signal,
          timed_out: timedOut,
          duration_ms: Date.now() - startedAt,
          stdout_excerpt: stdout.slice(0, 8192),
          stderr_excerpt: stderr.slice(0, 8192),
        });
      };
      child.on('error', (err) => finish(null, null, err));
      child.on('close', (code, signal) => finish(code, signal));
    });
  } finally {
    plan.cleanup();
  }
}

const ALLOWED_VERDICT_OUTCOMES = new Set([
  'pass',
  'changes_required',
  'unavailable',
  'timed_out',
  'invalid_output',
]);
const ALLOWED_FINDING_SEVERITIES = new Set(['critical', 'important', 'minor']);
const BLOCKING_FINDING_SEVERITIES = new Set(['critical', 'important']);

/** Strictly validate an open-adapter ReviewVerdict against explicit allowlists and internal consistency:
 * - Rejects missing/unknown outcome states.
 * - Rejects malformed findings or unknown finding severities.
 * - Rejects contradictory `outcome: 'pass'` when any `critical` or `important` finding is present! */
export function validateVerdictBinding(
  verdict: ReviewVerdict,
  expectedReviewId: string,
  expectedAdapterId: string,
  implementerSessionRef: string,
): { ok: boolean; reason: string | null } {
  if (!verdict || typeof verdict !== 'object') return { ok: false, reason: 'missing_verdict' };
  if (verdict.review_id !== expectedReviewId) return { ok: false, reason: 'verdict_review_id_mismatch' };
  if (verdict.adapter_id !== expectedAdapterId) return { ok: false, reason: 'verdict_adapter_id_mismatch' };
  if (verdict.review_id === implementerSessionRef) return { ok: false, reason: 'non_independent_review_context' };
  if (typeof verdict.outcome !== 'string' || !ALLOWED_VERDICT_OUTCOMES.has(verdict.outcome)) {
    return { ok: false, reason: `unknown_or_missing_verdict_outcome:${String(verdict.outcome ?? '')}` };
  }
  if (!Array.isArray(verdict.findings)) {
    return { ok: false, reason: 'invalid_findings_shape' };
  }
  for (const f of verdict.findings) {
    if (
      !f ||
      typeof f !== 'object' ||
      typeof f.severity !== 'string' ||
      !ALLOWED_FINDING_SEVERITIES.has(f.severity) ||
      typeof f.title !== 'string' ||
      !f.title.trim() ||
      typeof f.detail !== 'string' ||
      !f.detail.trim()
    ) {
      return { ok: false, reason: `invalid_finding_severity_or_fields:${String((f as { severity?: unknown } | null)?.severity ?? '')}` };
    }
  }
  if (verdict.outcome === 'pass' && verdict.findings.some((f) => BLOCKING_FINDING_SEVERITIES.has(f.severity))) {
    return { ok: false, reason: 'inconsistent_pass_with_blocking_findings' };
  }
  return { ok: true, reason: null };
}

export interface ReviewLedgerHooks {
  /** Optional C1 crash-recovery reuse hook: if a durable materialized `review_receipts` row ALREADY exists
   * for `(step_id, candidate_digest, stage)` (e.g. replayed from `review_outbox` after restart), return it
   * so we NEVER re-send or double-charge an already-completed independent review! */
  findExistingReceipt?(args: {
    stage: 'internal_independent' | 'external_reviewer';
    step_id: string;
    candidate_digest: string;
  }): {
    review_id: string;
    reviewer_adapter_id: string;
    reviewer_session_ref: string;
    outcome: 'passed' | 'changes_required';
    summary: string | null;
    fault_classification?: ReviewVerdict['fault_classification'] | null;
    findings?: ReviewFinding[] | null;
    raw_output_excerpt?: string | null;
    observed_cli_version?: string | null;
    usage?: ObservedUsage | null;
    duration_ms?: number | null;
    native_session_id?: string | null;
    native_turn_id?: string | null;
    isolation_evidence?: ReviewIsolationEvidence | Record<string, unknown> | null;
  } | null;
  reserve(args: {
    stage: 'internal_independent' | 'external_reviewer';
    review_id: string;
    reviewer_adapter_id: string;
    step_id: string;
    candidate_digest: string;
    implementer_attempt_id: string;
  }): Promise<{ ok: boolean; reservation_id?: string | null; account_reservation_id?: string | null; reason?: string }>;
  /** Window 1 -> Window 2 boundary: durably mark review as `sending` BEFORE calling `reviewer.review(packet)`! */
  markSending?(args: {
    stage: 'internal_independent' | 'external_reviewer';
    review_id: string;
    reviewer_adapter_id: string;
    step_id: string;
    candidate_digest: string;
    implementer_attempt_id: string;
  }): void | Promise<void>;
  /** Window 2 -> Window 3 boundary: durably persist review response as `acknowledged` BEFORE `settle`! */
  markAcknowledged?(args: {
    stage: 'internal_independent' | 'external_reviewer';
    review_id: string;
    reviewer_adapter_id: string;
    step_id: string;
    candidate_digest: string;
    implementer_attempt_id: string;
    outcome: 'passed' | 'changes_required' | 'insufficient_evidence' | 'unavailable' | 'timed_out' | 'invalid_output' | 'error';
    duration_ms: number;
    usage: ObservedUsage | null;
    summary: string | null;
    fault_classification?: ReviewVerdict['fault_classification'] | null;
    findings?: ReviewFinding[] | null;
    raw_output_excerpt?: string | null;
    observed_cli_version?: string | null;
    native_session_id?: string | null;
    native_turn_id?: string | null;
    isolation_evidence?: Record<string, unknown> | null;
    adapter_evidence_declaration?: ReviewEvidenceDeclaration | null;
  }): void | Promise<void>;
  settle(args: {
    stage: 'internal_independent' | 'external_reviewer';
    review_id: string;
    reviewer_adapter_id: string;
    step_id: string;
    candidate_digest: string;
    implementer_attempt_id: string;
    outcome: 'passed' | 'changes_required' | 'insufficient_evidence' | 'unavailable' | 'timed_out' | 'invalid_output' | 'error';
    duration_ms: number;
    usage: ObservedUsage | null;
    summary: string | null;
    fault_classification?: ReviewVerdict['fault_classification'] | null;
    findings?: ReviewFinding[] | null;
    raw_output_excerpt?: string | null;
    observed_cli_version?: string | null;
    native_session_id?: string | null;
    native_turn_id?: string | null;
    isolation_evidence?: Record<string, unknown> | null;
    adapter_evidence_declaration?: ReviewEvidenceDeclaration | null;
  }): void | Promise<void>;
}

/** Run P05-C03 verification pipeline on an isolated candidate workspace:
 * 1. Sandboxed deterministic checks (readOnly Seatbelt, network denied, protected host paths denied)
 * 2. Separate-context internal independent review (D02 — fails closed as unavailable if enabled & missing!)
 * 3. Optional or required external ReviewerAdapter (explicit skipped/null with 0 calls ONLY when optional
 *    and unconfigured; configured or required unavailable ALWAYS blocks!). */
export async function verifyCandidate(input: {
  project_id: string;
  run_id: string;
  implementer_session_ref: string;
  implementer_adapter_id?: string;
  candidate: CandidateManifest;
  workspace_dir: string;
  checks: readonly CheckCommandSpec[];
  check_sandbox?: CheckSandboxOptions;
  policy: VerificationPolicy;
  internal_reviewer?: ReviewerAdapter | null;
  external_reviewer?: ReviewerAdapter | null;
  /** Optional already-passed internal review preserved when external reviewer was temporarily unavailable (Item 08). */
  preserved_internal_review?: ReviewStageRecord | null;
  review_prompt?: string;
  review_timeout_seconds?: number;
  review_ledger?: ReviewLedgerHooks | null;
}): Promise<VerificationOutcome> {
  const verificationId = randomUUID();
  const checkResults: CheckRunResult[] = [];
  for (const spec of input.checks) {
    checkResults.push(await runDeterministicCheck(input.workspace_dir, spec, input.check_sandbox));
  }

  const checksPassed = checkResults.every((r) => r.passed);
  const changedFiles = input.candidate.changes.map((c) => c.path);
  const defaultPrompt =
    input.review_prompt ??
    `Review candidate ${input.candidate.candidate_digest} for step ${input.candidate.step_id}. Changed files: ${changedFiles.join(', ') || '(none)'}. Return strict JSON with outcome, fault_classification, summary, and findings.`;

  const runMeteredReviewStage = async (
    stage: 'internal_independent' | 'external_reviewer',
    reviewer: ReviewerAdapter,
    timeoutSeconds: number,
  ): Promise<ReviewStageRecord> => {
    // Reuse an already-materialized durable receipt for this exact (step_id, candidate_digest, stage)
    // so crash recovery after review completion NEVER re-sends or double-charges!
    if (input.review_ledger?.findExistingReceipt) {
      const existing = input.review_ledger.findExistingReceipt({
        stage,
        step_id: input.candidate.step_id,
        candidate_digest: input.candidate.candidate_digest,
      });
      if (existing) {
        const persistedFault: ReviewVerdict['fault_classification'] =
          existing.fault_classification === 'none' ||
          existing.fault_classification === 'execution_fault' ||
          existing.fault_classification === 'design_fault' ||
          existing.fault_classification === 'environment_fault'
            ? existing.fault_classification
            : existing.outcome === 'passed'
              ? 'none'
              : 'execution_fault';
        const persistedFindings = Array.isArray(existing.findings) ? existing.findings : [];
        return {
          stage,
          status: existing.outcome,
          calls: 0,
          score: null,
          reason: existing.outcome === 'passed' ? null : (existing.summary ?? 'changes_required'),
          separate_context_id: existing.review_id,
          reviewer_adapter_id: existing.reviewer_adapter_id,
          verdict: {
            review_id: existing.review_id,
            adapter_id: existing.reviewer_adapter_id,
            outcome: existing.outcome === 'passed' ? 'pass' : 'changes_required',
            fault_classification: persistedFault,
            summary: existing.summary ?? existing.outcome,
            findings: persistedFindings,
            raw_output_excerpt: existing.raw_output_excerpt ?? existing.summary ?? '',
            usage: existing.usage ?? null,
            duration_ms: existing.duration_ms ?? 0,
            observed_cli_version: existing.observed_cli_version ?? null,
            ...(existing.native_session_id !== undefined ? { native_session_id: existing.native_session_id } : {}),
            ...(existing.native_turn_id !== undefined ? { native_turn_id: existing.native_turn_id } : {}),
            ...(existing.isolation_evidence !== undefined
              ? { isolation_evidence: existing.isolation_evidence as ReviewIsolationEvidence | null }
              : {}),
          },
        };
      }
    }

    const reviewId = randomUUID();
    const adapterId = reviewer.manifest.adapter_id;
    if (input.review_ledger) {
      const reserved = await input.review_ledger.reserve({
        stage,
        review_id: reviewId,
        reviewer_adapter_id: adapterId,
        step_id: input.candidate.step_id,
        candidate_digest: input.candidate.candidate_digest,
        implementer_attempt_id: input.candidate.attempt_id,
      });
      if (!reserved.ok) {
        return {
          stage,
          status: 'unavailable',
          calls: 0,
          score: null,
          reason: reserved.reason ?? 'review_reservation_denied',
          separate_context_id: reviewId,
          reviewer_adapter_id: adapterId,
          verdict: null,
        };
      }
    }

    const packet: ReviewPacket = {
      review_id: reviewId,
      project_id: input.project_id,
      run_id: input.run_id,
      scope_kind: 'card',
      workspace_dir: input.workspace_dir,
      ...(input.check_sandbox?.denied_read_paths && input.check_sandbox.denied_read_paths.length > 0
        ? { denied_read_paths: [...input.check_sandbox.denied_read_paths] }
        : {}),
      prompt: defaultPrompt,
      changed_files: changedFiles,
      timeout_seconds: timeoutSeconds,
    };

    const startedMs = Date.now();
    let settledOutcome: 'passed' | 'changes_required' | 'insufficient_evidence' | 'unavailable' | 'timed_out' | 'invalid_output' | 'error' = 'error';
    let settledUsage: ObservedUsage | null = null;
    let settledSummary: string | null = null;
    let settledDuration = 0;
    let settledFaultClass: ReviewVerdict['fault_classification'] | null = null;
    let settledFindings: ReviewFinding[] | null = null;
    let settledRawExcerpt: string | null = null;
    let settledObservedCliVersion: string | null = null;
    let settledNativeSessionId: string | null = null;
    let settledNativeTurnId: string | null = null;
    let settledIsolationEvidence: Record<string, unknown> | null = null;

    // Window 1 -> Window 2: durably mark review as `sending` BEFORE invoking external/internal reviewer!
    if (input.review_ledger?.markSending) {
      await input.review_ledger.markSending({
        stage,
        review_id: reviewId,
        reviewer_adapter_id: adapterId,
        step_id: input.candidate.step_id,
        candidate_digest: input.candidate.candidate_digest,
        implementer_attempt_id: input.candidate.attempt_id,
      });
    }

    try {
      const verdict = await reviewer.review(packet);
      settledDuration = verdict.duration_ms > 0 ? verdict.duration_ms : Date.now() - startedMs;
      settledUsage = verdict.usage ?? null;
      settledFaultClass = verdict.fault_classification ?? null;
      settledFindings = Array.isArray(verdict.findings) ? verdict.findings : [];
      settledRawExcerpt = typeof verdict.raw_output_excerpt === 'string' ? verdict.raw_output_excerpt : null;
      settledObservedCliVersion = verdict.observed_cli_version ?? null;
      settledNativeSessionId = verdict.native_session_id ?? null;
      settledNativeTurnId = verdict.native_turn_id ?? null;
      settledIsolationEvidence =
        verdict.isolation_evidence && typeof verdict.isolation_evidence === 'object'
          ? ({ ...verdict.isolation_evidence } as Record<string, unknown>)
          : null;
      const bindingCheck = validateVerdictBinding(
        verdict,
        reviewId,
        adapterId,
        input.implementer_session_ref,
      );
      if (!bindingCheck.ok) {
        settledOutcome = 'invalid_output';
        settledSummary = bindingCheck.reason;
        return {
          stage,
          status: 'invalid_output',
          calls: 1,
          score: null,
          reason: bindingCheck.reason,
          separate_context_id: reviewId,
          reviewer_adapter_id: adapterId,
          verdict,
        };
      }
      if (verdict.outcome === 'pass') {
        const evCheck = evaluateReviewReceiptEvidence({
          reviewer_adapter_id: adapterId,
          reviewer_session_ref: reviewId,
          implementer_session_ref: input.implementer_session_ref,
          review_id: reviewId,
          implementer_attempt_id: input.candidate.attempt_id,
          declaration: reviewer.manifest.review_evidence ?? null,
          verdict_json_present: true,
          native_session_id: settledNativeSessionId,
          isolation_evidence: settledIsolationEvidence,
        });
        if (evCheck.status === 'invalid') {
          settledOutcome = 'invalid_output';
          settledSummary = evCheck.reasons.join(';');
          return {
            stage,
            status: 'invalid_output',
            calls: 1,
            score: null,
            reason: settledSummary,
            separate_context_id: reviewId,
            reviewer_adapter_id: adapterId,
            verdict,
          };
        }
        if (evCheck.status === 'insufficient_evidence') {
          settledOutcome = 'insufficient_evidence';
          settledSummary = `insufficient_evidence:${evCheck.reasons.join(';')}`;
          return {
            stage,
            status: 'insufficient_evidence',
            calls: 1,
            score: null,
            reason: settledSummary,
            separate_context_id: reviewId,
            reviewer_adapter_id: adapterId,
            verdict,
          };
        }
      }
      const mappedStatus = verdict.outcome === 'pass' ? 'passed' : verdict.outcome;
      settledOutcome = mappedStatus;
      settledSummary = verdict.summary ?? null;
      return {
        stage,
        status: mappedStatus,
        calls: 1,
        score: null,
        reason: verdict.outcome === 'pass' ? null : verdict.summary,
        separate_context_id: reviewId,
        reviewer_adapter_id: adapterId,
        verdict,
      };
    } catch (err) {
      settledDuration = Date.now() - startedMs;
      settledOutcome = 'error';
      settledSummary = err instanceof Error ? err.message : String(err);
      return {
        stage,
        status: 'unavailable',
        calls: 1,
        score: null,
        reason: `reviewer_call_failed:${settledSummary}`,
        separate_context_id: reviewId,
        reviewer_adapter_id: adapterId,
        verdict: null,
      };
    } finally {
      // Window 2 -> Window 3: durably persist acknowledged response (INCLUDING full findings & fault_classification!) BEFORE settlement!
      const evidenceDecl = reviewer.manifest.review_evidence ?? null;
      if (input.review_ledger?.markAcknowledged) {
        await input.review_ledger.markAcknowledged({
          stage,
          review_id: reviewId,
          reviewer_adapter_id: adapterId,
          step_id: input.candidate.step_id,
          candidate_digest: input.candidate.candidate_digest,
          implementer_attempt_id: input.candidate.attempt_id,
          outcome: settledOutcome,
          duration_ms: settledDuration,
          usage: settledUsage,
          summary: settledSummary,
          fault_classification: settledFaultClass,
          findings: settledFindings,
          raw_output_excerpt: settledRawExcerpt,
          observed_cli_version: settledObservedCliVersion,
          native_session_id: settledNativeSessionId,
          native_turn_id: settledNativeTurnId,
          isolation_evidence: settledIsolationEvidence,
          adapter_evidence_declaration: evidenceDecl,
        });
      }
      if (input.review_ledger) {
        await input.review_ledger.settle({
          stage,
          review_id: reviewId,
          reviewer_adapter_id: adapterId,
          step_id: input.candidate.step_id,
          candidate_digest: input.candidate.candidate_digest,
          implementer_attempt_id: input.candidate.attempt_id,
          outcome: settledOutcome,
          duration_ms: settledDuration,
          usage: settledUsage,
          summary: settledSummary,
          fault_classification: settledFaultClass,
          findings: settledFindings,
          raw_output_excerpt: settledRawExcerpt,
          observed_cli_version: settledObservedCliVersion,
          native_session_id: settledNativeSessionId,
          native_turn_id: settledNativeTurnId,
          isolation_evidence: settledIsolationEvidence,
          adapter_evidence_declaration: evidenceDecl,
        });
      }
    }
  };

  // 1. Separate-context internal independent review (D02)
  let internalReview: ReviewStageRecord;
  if (!checksPassed) {
    internalReview = {
      stage: 'internal_independent',
      status: 'skipped',
      calls: 0,
      score: null,
      reason: 'deterministic_checks_failed',
      separate_context_id: null,
      reviewer_adapter_id: null,
      verdict: null,
    };
  } else if (!input.policy.internal_independent_review_enabled) {
    internalReview = {
      stage: 'internal_independent',
      status: 'skipped',
      calls: 0,
      score: null,
      reason: 'internal_review_not_enabled',
      separate_context_id: null,
      reviewer_adapter_id: null,
      verdict: null,
    };
  } else if (
    input.preserved_internal_review &&
    input.preserved_internal_review.stage === 'internal_independent' &&
    input.preserved_internal_review.status === 'passed' &&
    typeof input.preserved_internal_review.reviewer_adapter_id === 'string' &&
    input.preserved_internal_review.reviewer_adapter_id.trim().length > 0
  ) {
    // Reuse already-completed internal independent review for this exact preserved candidate (0 redundant calls!).
    internalReview = {
      ...input.preserved_internal_review,
      calls: 0,
    };
  } else if (!input.internal_reviewer) {
    // Enabled internal independent review MUST NOT silently skip or pass when no reviewer adapter is available!
    internalReview = {
      stage: 'internal_independent',
      status: 'unavailable',
      calls: 0,
      score: null,
      reason: 'enabled_internal_reviewer_unavailable',
      separate_context_id: null,
      reviewer_adapter_id: null,
      verdict: null,
    };
  } else {
    internalReview = await runMeteredReviewStage(
      'internal_independent',
      input.internal_reviewer,
      input.review_timeout_seconds ?? 120,
    );
  }

  // 2. External third-party reviewer policy
  let externalReview: ReviewStageRecord;
  if (!checksPassed || (internalReview.status !== 'passed' && internalReview.status !== 'skipped')) {
    externalReview = {
      stage: 'external_reviewer',
      status: 'skipped',
      calls: 0,
      score: null,
      reason: 'predecessor_verification_failed',
      separate_context_id: null,
      reviewer_adapter_id: null,
      verdict: null,
    };
  } else if (!input.policy.external_reviewer_configured && input.policy.external_review_mode === 'optional') {
    externalReview = {
      stage: 'external_reviewer',
      status: 'skipped',
      calls: 0,
      score: null,
      reason: 'no_configured_reviewer_seat',
      separate_context_id: null,
      reviewer_adapter_id: null,
      verdict: null,
    };
  } else if (!input.external_reviewer) {
    externalReview = {
      stage: 'external_reviewer',
      status: 'unavailable',
      calls: 0,
      score: null,
      reason: 'configured_reviewer_unavailable',
      separate_context_id: null,
      reviewer_adapter_id: null,
      verdict: null,
    };
  } else {
    externalReview = await runMeteredReviewStage(
      'external_reviewer',
      input.external_reviewer,
      input.review_timeout_seconds ?? 180,
    );
  }

  const requiredStages = resolveEffectiveRequiredReviewStages(input.policy, {
    internal_reviewer_adapter_id: input.internal_reviewer?.manifest.adapter_id ?? null,
    external_reviewer_adapter_id: input.external_reviewer?.manifest.adapter_id ?? null,
  });
  const internalRequired = requiredStages.includes('internal_independent');
  const externalRequired = requiredStages.includes('external_reviewer');

  const internalPassed = internalRequired
    ? internalReview.status === 'passed'
    : internalReview.status === 'skipped';
  const externalPassed = externalRequired
    ? externalReview.status === 'passed'
    : externalReview.status === 'skipped';
  const insufficientEvidence =
    internalReview.status === 'insufficient_evidence' || externalReview.status === 'insufficient_evidence';

  const blockedOnReviewer =
    internalReview.status === 'unavailable' ||
    internalReview.status === 'timed_out' ||
    internalReview.status === 'invalid_output' ||
    externalReview.status === 'unavailable' ||
    externalReview.status === 'timed_out' ||
    externalReview.status === 'invalid_output' ||
    (checksPassed &&
      internalRequired &&
      internalReview.status !== 'passed' &&
      internalReview.status !== 'changes_required' &&
      internalReview.status !== 'insufficient_evidence') ||
    (checksPassed &&
      internalPassed &&
      externalRequired &&
      externalReview.status !== 'passed' &&
      externalReview.status !== 'changes_required' &&
      externalReview.status !== 'insufficient_evidence');

  const requiresRepair =
    !checksPassed ||
    internalReview.status === 'changes_required' ||
    externalReview.status === 'changes_required';

  // Strict positive allowlist: ONLY explicit verified pass across checks + required reviews permits promotion!
  const passed =
    checksPassed && internalPassed && externalPassed && !insufficientEvidence && !blockedOnReviewer && !requiresRepair;

  const failureReasons: string[] = [];
  for (const r of checkResults) {
    if (!r.passed) failureReasons.push(`check:${r.check_id}:${r.timed_out ? 'timeout' : `exit_${r.exit_code}`}`);
  }
  if (internalReview.status !== 'passed' && internalReview.status !== 'skipped') {
    failureReasons.push(`internal_review:${internalReview.status}`);
  }
  if (externalReview.status !== 'passed' && externalReview.status !== 'skipped') {
    failureReasons.push(`external_review:${externalReview.status}`);
  }

  return {
    verification_id: verificationId,
    attempt_id: input.candidate.attempt_id,
    candidate_digest: input.candidate.candidate_digest,
    passed,
    insufficient_evidence: insufficientEvidence,
    requires_repair: requiresRepair,
    blocked_on_reviewer: blockedOnReviewer,
    checks: checkResults,
    internal_review: internalReview,
    external_review: externalReview,
    failure_summary: failureReasons.length > 0 ? failureReasons.join('; ') : null,
  };
}
