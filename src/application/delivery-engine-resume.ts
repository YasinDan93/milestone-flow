import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { ReviewFinding } from '../domain/execution/adapters.ts';
import type { WorkspaceManifestEntry } from '../domain/execution/workspace.ts';
import { atomic } from '../storage/project-store.ts';
import { promoteCandidate, recordVerificationReceipt } from './promotion.ts';
import { buildRepairPlan, type BoundedRepairPlan } from './repair.ts';
import { summarizeFailedChecksForEvent, verifyCandidate, type VerificationOutcome } from './verification.ts';
import { materializeCleanVerificationWorkspace } from './workspace-manager.ts';
import {
  clearPersistedRepairState,
  savePersistedRepairState,
  type CardAttemptTrace,
  type CardExecutionInput,
  type CardExecutionResult,
  type PersistedRepairState,
} from './delivery-engine-ledger.ts';
import type { createDeliveryReviewHelpers } from './delivery-engine-review-hooks.ts';
import { canonicalizeExecutionAdapterId } from './autonomous-runner-plan.ts';
import { withControlPlaneWriteLockAsync } from './write-coordinator.ts';

export interface PendingReviewResumeState {
  startRound: number;
  currentPrompt: string;
  currentEffort: import('../domain/execution/adapters.ts').ReasoningEffort;
  priorFaultKey: string | null;
  sameFaultStreak: number;
  currentPredecessorAttemptId: string | null;
  lastRepairPlan: BoundedRepairPlan | null;
  originalBaseEntries: readonly WorkspaceManifestEntry[] | undefined;
  repairOverlayFiles: Map<string, { bytes: Buffer; mode: number }> | undefined;
  repairOverlayDeletes: Set<string> | undefined;
  priorBlockingFindings: ReviewFinding[];
}

export async function resumePendingReviewCandidate(
  input: CardExecutionInput,
  persisted: PersistedRepairState,
  attempts: CardAttemptTrace[],
  helpers: ReturnType<typeof createDeliveryReviewHelpers>,
  state: PendingReviewResumeState,
  maxRepairRounds: number,
  maxReviewerRetries: number,
  isReadMode: boolean,
): Promise<CardExecutionResult | null> {
  const {
    buildReviewLedgerHooks,
    recordCloseoutBusinessReview,
    retireFailedAttempt,
    extractBudgetDenialReason,
    completeReadOnlyAttempt,
  } = helpers;
  let {
    startRound,
    currentPrompt,
    currentEffort,
    priorFaultKey,
    sameFaultStreak,
    currentPredecessorAttemptId,
    lastRepairPlan,
    originalBaseEntries,
    repairOverlayFiles,
    repairOverlayDeletes,
    priorBlockingFindings,
  } = state;
  if (persisted?.pending_review_candidate) {
    const pending = persisted.pending_review_candidate;
    const filesByPath = new Map<string, Buffer>();
    const modesByPath = new Map<string, number>();
    for (const f of pending.files) {
      filesByPath.set(f.path, Buffer.from(f.b64, 'base64'));
      modesByPath.set(f.path, f.mode);
    }
    const cleanVerify = materializeCleanVerificationWorkspace({
      formalRoot: input.formal_root,
      verifyRoot: join(input.workspaces_root, '_verify'),
      verificationId: `${pending.attempt_id}-resume-verify-${randomUUID().slice(0, 8)}`,
      base_entries: pending.base_entries,
      candidate: {
        valid: true,
        manifest: pending.manifest,
        files_by_path: filesByPath,
        modes_by_path: modesByPath,
        rejection_reasons: [],
      },
    });
    const revSeat = input.role_seat_routing?.internal_review;
    const revAdapterId = input.internal_reviewer?.manifest.adapter_id;
    const internalSeatOpts =
      revSeat && revAdapterId && canonicalizeExecutionAdapterId(revSeat.adapter_id) === revAdapterId
        ? {
            ...(revSeat.model_id ? { internal_review_model: revSeat.model_id } : {}),
            ...(revSeat.reasoning_effort ? { internal_review_reasoning_effort: revSeat.reasoning_effort } : {}),
          }
        : {};
    const extSeat = input.external_review_seat;
    const extAdapterId = input.external_reviewer?.manifest.adapter_id;
    const externalSeatOpts =
      extSeat && extAdapterId && canonicalizeExecutionAdapterId(extSeat.adapter_id) === extAdapterId
        ? {
            ...(extSeat.model_id ? { external_review_model: extSeat.model_id } : {}),
            ...(extSeat.reasoning_effort ? { external_review_reasoning_effort: extSeat.reasoning_effort } : {}),
          }
        : {};
    let verification: VerificationOutcome;
    try {
      verification = await verifyCandidate({
        project_id: input.project_id,
        run_id: input.run_id,
        implementer_session_ref: pending.session_ref,
        implementer_adapter_id: input.worker_adapter.manifest.adapter_id,
        candidate: pending.manifest,
        workspace_dir: cleanVerify.verify_dir,
        base_workspace_dir: input.formal_root,
        checks: input.checks,
        check_sandbox: {
          ...(input.check_sandbox ?? {}),
          mode: 'readOnly',
          ...(input.control_root ? { control_root: input.control_root } : {}),
          denied_read_paths: [input.formal_root, ...(input.check_sandbox?.denied_read_paths ?? [])],
        },
        policy: input.verification_policy,
        internal_reviewer: input.internal_reviewer ?? null,
        external_reviewer: input.external_reviewer ?? null,
        ...internalSeatOpts,
        ...externalSeatOpts,
        preserved_internal_review: pending.preserved_internal_review ?? null,
        ...(input.card_title?.trim() ? { task_title: input.card_title } : {}),
        ...(input.initial_prompt?.trim() ? { task_specification: input.initial_prompt } : {}),
        ...(input.allowed_paths.length > 0 ? { allowed_paths: input.allowed_paths } : {}),
        ...(input.review_prompt ? { review_prompt: input.review_prompt } : {}),
        review_round: pending.round,
        prior_blocking_findings: priorBlockingFindings,
        ...(input.required_locales ? { required_locales: input.required_locales } : {}),
        ...(input.review_timeout_seconds ? { review_timeout_seconds: input.review_timeout_seconds } : {}),
        review_ledger: buildReviewLedgerHooks(),
      });
    } finally {
      cleanVerify.cleanup();
    }

    await withControlPlaneWriteLockAsync(input.control_root, async () => {
      recordVerificationReceipt(input.project_db, {
        verification_id: verification.verification_id,
        run_id: input.run_id,
        attempt_id: pending.attempt_id,
        candidate_digest: pending.manifest.candidate_digest,
        passed: verification.passed,
        summary: verification.failure_summary,
      });
    });
    const failedChecks = summarizeFailedChecksForEvent(verification.checks);
    const effectiveExternalSeatId =
      extSeat?.seat_id &&
      verification.external_review.reviewer_adapter_id &&
      canonicalizeExecutionAdapterId(extSeat.adapter_id) ===
        canonicalizeExecutionAdapterId(verification.external_review.reviewer_adapter_id)
        ? extSeat.seat_id
        : undefined;
    input.on_lifecycle_event?.({
      kind: verification.passed ? 'verification_passed' : 'verification_rejected',
      attempt_id: pending.attempt_id,
      round: pending.round,
      detail: {
        card_id: input.card_id,
        candidate_digest: pending.manifest.candidate_digest,
        verification_id: verification.verification_id,
        resumed_pending_review: true,
        failure_summary: verification.failure_summary,
        ...(failedChecks.length > 0 ? { failed_checks: failedChecks } : {}),
        external_reviewer_adapter_id: verification.external_review.reviewer_adapter_id,
        ...(effectiveExternalSeatId ? { external_review_seat_id: effectiveExternalSeatId } : {}),
        external_status: verification.external_review.status,
        internal_reviewer_adapter_id: verification.internal_review.reviewer_adapter_id,
        internal_status: verification.internal_review.status,
      },
    });
    await recordCloseoutBusinessReview(pending.attempt_id, pending.manifest.candidate_digest, verification);

    if (verification.passed) {
      if (isReadMode) {
        await completeReadOnlyAttempt(pending.attempt_id);
        attempts.push({
          attempt_id: pending.attempt_id,
          session_ref: pending.session_ref,
          round: pending.round,
          worker_status: 'completed',
          candidate_valid: true,
          candidate_digest: pending.manifest.candidate_digest,
          verification,
          repair_plan: null,
        });
        clearPersistedRepairState(input.formal_root, input.run_id, input.step_id);
        return {
          card_id: input.card_id, status: 'completed_readonly', attempts, promotion: null,
          blocking_reason: null, last_fault_key: null, last_repair_plan: null,
        };
      }
      // Restore active step ownership for the preserved active attempt & promote atomically under shared write lock!
      const promotion = await withControlPlaneWriteLockAsync(input.control_root, async () => {
        atomic(input.project_db, () => {
          input.project_db
            .prepare("UPDATE steps SET lifecycle='running', active_attempt_id=?, disposition=NULL WHERE run_id=? AND node_id=? AND active_attempt_id=?")
            .run(pending.attempt_id, input.run_id, input.step_id, pending.attempt_id);
        });
        return promoteCandidate({
          project_db: input.project_db,
          formal_root: input.formal_root,
          run_id: input.run_id,
          step_id: input.step_id,
          card_id: input.card_id,
          package_id: input.package_id,
          attempt_id: pending.attempt_id,
          receipt_id: verification.verification_id,
          manifest: pending.manifest,
          files_by_path: filesByPath,
          modes_by_path: modesByPath,
          ...(input.dependency_edges ? { dependency_edges: input.dependency_edges } : {}),
        });
      });
      attempts.push({
        attempt_id: pending.attempt_id,
        session_ref: pending.session_ref,
        round: pending.round,
        worker_status: 'completed',
        candidate_valid: true,
        candidate_digest: pending.manifest.candidate_digest,
        verification,
        repair_plan: null,
      });
      clearPersistedRepairState(input.formal_root, input.run_id, input.step_id);
      if (promotion.phase === 'conflicted') {
        await retireFailedAttempt(pending.attempt_id, 'blocked', `path_conflict:${promotion.conflict_paths.join(',')}`);
        return {
          card_id: input.card_id, status: 'conflicted', attempts, promotion,
          blocking_reason: `path_conflict:${promotion.conflict_paths.join(',')}`, last_fault_key: null, last_repair_plan: null,
        };
      }
      input.on_lifecycle_event?.({
        kind: 'card_promoted',
        attempt_id: pending.attempt_id,
        round: pending.round,
        detail: {
          card_id: input.card_id,
          promotion_id: promotion.promotion_id,
          candidate_digest: pending.manifest.candidate_digest,
          promoted_paths: promotion.promoted_paths,
          resumed_pending_review: true,
        },
      });
      return {
        card_id: input.card_id, status: 'promoted', attempts, promotion,
        blocking_reason: null, last_fault_key: null, last_repair_plan: null,
      };
    }

    if (!verification.requires_repair && verification.blocked_on_reviewer) {
      const budgetDenial = extractBudgetDenialReason(verification);
      const reason = budgetDenial ?? verification.failure_summary ?? 'reviewer_unavailable';
      const attemptedCall = verification.internal_review.calls > 0 || verification.external_review.calls > 0;
      const nextRetryCount = (pending.retry_count ?? 0) + (attemptedCall ? 1 : 0);
      const preservedInternal =
        verification.internal_review.status === 'passed'
          ? verification.internal_review
          : (pending.preserved_internal_review ?? null);
      const stepDisposition = budgetDenial
        ? `budget_exhausted:${budgetDenial}`
        : nextRetryCount >= maxReviewerRetries
          ? `reviewer_retry_limit_reached:${reason}`
          : `pending_review:${reason}`;
      savePersistedRepairState(input.formal_root, {
        ...persisted,
        pending_review_candidate: {
          ...pending,
          reason,
          blocked_at: new Date().toISOString(),
          preserved_internal_review: preservedInternal,
          retry_count: nextRetryCount,
        },
        saved_at: new Date().toISOString(),
      });
      await withControlPlaneWriteLockAsync(input.control_root, async () => {
        atomic(input.project_db, () => {
          input.project_db
            .prepare("UPDATE steps SET lifecycle='blocked', disposition=? WHERE run_id=? AND node_id=? AND active_attempt_id=?")
            .run(stepDisposition, input.run_id, input.step_id, pending.attempt_id);
        });
      });
      attempts.push({
        attempt_id: pending.attempt_id,
        session_ref: pending.session_ref,
        round: pending.round,
        worker_status: 'completed',
        candidate_valid: true,
        candidate_digest: pending.manifest.candidate_digest,
        verification,
        repair_plan: null,
      });
      return {
        card_id: input.card_id, status: 'blocked_reviewer', attempts, promotion: null,
        blocking_reason: reason, last_fault_key: priorFaultKey, last_repair_plan: lastRepairPlan,
      };
    }

    // Resumed review returned changes_required -> schedule repair cleanly from this preserved candidate!
    const repairPlan = buildRepairPlan({
      parent_approval_id: input.approval_id,
      parent_snapshot_id: input.snapshot_id,
      candidate: pending.manifest,
      verification,
      prior_repair_count: pending.round,
    });
    lastRepairPlan = repairPlan;
    attempts.push({
      attempt_id: pending.attempt_id,
      session_ref: pending.session_ref,
      round: pending.round,
      worker_status: 'completed',
      candidate_valid: true,
      candidate_digest: pending.manifest.candidate_digest,
      verification,
      repair_plan: repairPlan,
    });
    if (repairPlan.requires_owner_decision) {
      clearPersistedRepairState(input.formal_root, input.run_id, input.step_id);
      await retireFailedAttempt(pending.attempt_id, 'blocked', repairPlan.out_of_scope_reasons.join('; '));
      return {
        card_id: input.card_id, status: 'blocked_owner_decision', attempts, promotion: null,
        blocking_reason: repairPlan.out_of_scope_reasons.join('; '), last_fault_key: repairPlan.fault_key, last_repair_plan: repairPlan,
      };
    }
    if (priorFaultKey === repairPlan.fault_key) sameFaultStreak += 1;
    else { priorFaultKey = repairPlan.fault_key; sameFaultStreak = 1; }
    if (sameFaultStreak >= 2 || pending.round >= maxRepairRounds) {
      clearPersistedRepairState(input.formal_root, input.run_id, input.step_id);
      await retireFailedAttempt(pending.attempt_id, 'blocked', verification.failure_summary ?? 'repeated_fault_limit_reached');
      return {
        card_id: input.card_id, status: 'blocked_repeated_fault', attempts, promotion: null,
        blocking_reason: verification.failure_summary ?? 'repeated_fault_limit_reached', last_fault_key: repairPlan.fault_key, last_repair_plan: repairPlan,
      };
    }
    repairOverlayFiles = new Map(pending.files.map((f) => [f.path, { bytes: Buffer.from(f.b64, 'base64'), mode: f.mode }]));
    repairOverlayDeletes = new Set(pending.manifest.changes.filter((c) => c.change === 'deleted').map((c) => c.path));
    originalBaseEntries = pending.base_entries;
    currentPrompt = `${input.initial_prompt}\n\n---\n\n${repairPlan.prompt_packet}`;
    currentEffort = repairPlan.reasoning_effort;
    currentPredecessorAttemptId = pending.attempt_id;
    priorBlockingFindings = repairPlan.review_findings.filter(
      (f) => f.severity === 'critical' || f.severity === 'important',
    );
    startRound = pending.round + 1;
    savePersistedRepairState(input.formal_root, {
      run_id: input.run_id,
      step_id: input.step_id,
      next_round: startRound,
      prompt: currentPrompt,
      reasoning_effort: currentEffort,
      prior_fault_key: priorFaultKey,
      same_fault_streak: sameFaultStreak,
      prior_attempt_id: pending.attempt_id,
      original_base_entries: pending.base_entries,
      overlay_files: pending.files,
      overlay_deletes: [...repairOverlayDeletes],
      prior_blocking_findings: priorBlockingFindings,
      pending_review_candidate: null,
      saved_at: new Date().toISOString(),
    });
    await retireFailedAttempt(pending.attempt_id, 'ready', `repair_scheduled:${repairPlan.tier}`);
  }
  state.startRound = startRound;
  state.currentPrompt = currentPrompt;
  state.currentEffort = currentEffort;
  state.priorFaultKey = priorFaultKey;
  state.sameFaultStreak = sameFaultStreak;
  state.currentPredecessorAttemptId = currentPredecessorAttemptId;
  state.lastRepairPlan = lastRepairPlan;
  state.originalBaseEntries = originalBaseEntries;
  state.repairOverlayFiles = repairOverlayFiles;
  state.repairOverlayDeletes = repairOverlayDeletes;
  state.priorBlockingFindings = priorBlockingFindings;
  return null;
}
