import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { WorkerResult } from '../domain/execution/adapters.ts';
import type { WorkspaceManifestEntry } from '../domain/execution/workspace.ts';
import { ProtocolError } from '../protocol/errors.ts';
import { atomic } from '../storage/project-store.ts';
import { registerLiveAttemptHandle, unregisterLiveAttemptHandle } from './control.ts';
import { inspectProcessBirth } from './process-identity.ts';
import {
  evaluatePendingStepPreconditionsInTx,
  promoteCandidate,
  recordVerificationReceipt,
} from './promotion.ts';
import { assertNoUnresolvedEffects } from './recovery.ts';
import { buildRepairPlan, type BoundedRepairPlan } from './repair.ts';
import { summarizeFailedChecksForEvent, verifyCandidate, type VerificationOutcome } from './verification.ts';
import {
  collectCandidateFromWorkspace,
  materializeAttemptWorkspace,
  materializeCleanVerificationWorkspace,
  sealRetiredWorkspace,
  type MaterializedWorkspace,
} from './workspace-manager.ts';
import {
  clearPersistedRepairState,
  loadPersistedRepairState,
  savePersistedRepairState,
  settleAttemptLedger,
  settleAttemptLedgerAsync,
  type CardAttemptTrace,
  type CardExecutionInput,
  type CardExecutionResult,
  type PersistedPendingReviewCandidate,
  type PersistedRepairState,
} from './delivery-engine-ledger.ts';
import { createDeliveryReviewHelpers } from './delivery-engine-review-hooks.ts';
import {
  resumePendingReviewCandidate,
  type PendingReviewResumeState,
} from './delivery-engine-resume.ts';
import type { ReasoningEffort } from '../domain/execution/adapters.ts';
import { canonicalizeExecutionAdapterId, type FrozenRoleSeatSpec } from './autonomous-runner-plan.ts';
import { withControlPlaneWriteLockAsync } from './write-coordinator.ts';

function resolveRoundExecutionRoute(
  input: CardExecutionInput,
  round: number,
  fallbackEffort: ReasoningEffort,
): { model: string; reasoning_effort: ReasoningEffort } {
  const routing = input.role_seat_routing;
  const workerAdapterId = input.worker_adapter.manifest.adapter_id;
  const seatMatchesWorker = (seat: FrozenRoleSeatSpec | undefined): seat is FrozenRoleSeatSpec =>
    Boolean(seat && canonicalizeExecutionAdapterId(seat.adapter_id) === workerAdapterId);

  const explicitCardModel =
    typeof input.model === 'string' && input.model.trim() && input.model.trim() !== 'default'
      ? input.model.trim()
      : null;

  const implSeat = seatMatchesWorker(routing?.implementation) ? routing!.implementation : undefined;
  const repairSeat = seatMatchesWorker(routing?.repair) ? routing!.repair : undefined;
  const complexSeat = seatMatchesWorker(routing?.complex_repair) ? routing!.complex_repair : undefined;

  const baseModel = explicitCardModel ?? implSeat?.model_id ?? input.model;
  if (round === 0) {
    return {
      model: baseModel,
      reasoning_effort: implSeat?.reasoning_effort ?? fallbackEffort,
    };
  }
  if (round === 1) {
    return {
      model: repairSeat?.model_id ?? baseModel,
      reasoning_effort: repairSeat?.reasoning_effort ?? fallbackEffort,
    };
  }
  return {
    model: complexSeat?.model_id ?? repairSeat?.model_id ?? baseModel,
    reasoning_effort: complexSeat?.reasoning_effort ?? repairSeat?.reasoning_effort ?? fallbackEffort,
  };
}

export function resolveInternalReviewSeatOptions(input: CardExecutionInput): {
  internal_review_model?: string;
  internal_review_reasoning_effort?: ReasoningEffort;
} {
  const revSeat = input.role_seat_routing?.internal_review;
  const revAdapterId = input.internal_reviewer?.manifest.adapter_id;
  if (!revSeat || !revAdapterId) return {};
  if (canonicalizeExecutionAdapterId(revSeat.adapter_id) !== revAdapterId) return {};
  return {
    ...(revSeat.model_id ? { internal_review_model: revSeat.model_id } : {}),
    ...(revSeat.reasoning_effort ? { internal_review_reasoning_effort: revSeat.reasoning_effort } : {}),
  };
}

export function resolveExternalReviewSeatOptions(input: CardExecutionInput): {
  external_review_model?: string;
  external_review_reasoning_effort?: ReasoningEffort;
} {
  const extSeat = input.external_review_seat;
  const extAdapterId = input.external_reviewer?.manifest.adapter_id;
  if (!extSeat || !extAdapterId) return {};
  if (canonicalizeExecutionAdapterId(extSeat.adapter_id) !== extAdapterId) return {};
  return {
    ...(extSeat.model_id ? { external_review_model: extSeat.model_id } : {}),
    ...(extSeat.reasoning_effort ? { external_review_reasoning_effort: extSeat.reasoning_effort } : {}),
  };
}

export {
  clearPersistedRepairState,
  loadPersistedRepairState,
  savePersistedRepairState,
  settleAttemptLedger,
  settleAttemptLedgerAsync,
  type CardAttemptTrace,
  type CardExecutionInput,
  type CardExecutionResult,
  type PersistedPendingReviewCandidate,
  type PersistedRepairState,
};

export async function executeApprovedCard(input: CardExecutionInput): Promise<CardExecutionResult> {
  const maxRepairRounds = input.max_repair_rounds ?? 2;
  const timeoutSeconds = input.turn_timeout_seconds ?? 600;
  const bindingGeneration = input.binding_generation ?? 1;
  const attempts: CardAttemptTrace[] = [];

  const persisted = loadPersistedRepairState(input.formal_root, input.run_id, input.step_id);
  let startRound = persisted ? Math.min(persisted.next_round, maxRepairRounds) : 0;
  let currentPrompt = persisted?.prompt ?? input.initial_prompt;
  let currentEffort: ReasoningEffort = persisted?.reasoning_effort ?? 'medium';
  let priorFaultKey: string | null = persisted?.prior_fault_key ?? null;
  let sameFaultStreak = persisted?.same_fault_streak ?? 0;
  let currentPredecessorAttemptId: string | null = input.predecessor_attempt_id ?? persisted?.prior_attempt_id ?? null;
  let lastRepairPlan: BoundedRepairPlan | null = null;
  let originalBaseEntries: readonly WorkspaceManifestEntry[] | undefined = persisted?.original_base_entries;
  let repairOverlayFiles: Map<string, { bytes: Buffer; mode: number }> | undefined = persisted
    ? new Map(persisted.overlay_files.map((f) => [f.path, { bytes: Buffer.from(f.b64, 'base64'), mode: f.mode }]))
    : undefined;
  let repairOverlayDeletes: Set<string> | undefined = persisted ? new Set(persisted.overlay_deletes) : undefined;
  let priorBlockingFindings = Array.isArray(persisted?.prior_blocking_findings) ? [...persisted.prior_blocking_findings] : [];

  const helpers = createDeliveryReviewHelpers(input);
  const {
    buildReviewLedgerHooks,
    recordCloseoutBusinessReview,
    retireFailedAttempt,
    extractBudgetDenialReason,
    completeReadOnlyAttempt,
  } = helpers;
  const isReadMode = input.step_mode === 'read';
  const maxReviewerRetries = input.max_reviewer_retries ?? 2;

  if (persisted?.pending_review_candidate) {
    const resumeState: PendingReviewResumeState = {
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
    };
    const resumedResult = await resumePendingReviewCandidate(
      input,
      persisted,
      attempts,
      helpers,
      resumeState,
      maxRepairRounds,
      maxReviewerRetries,
      isReadMode,
    );
    if (resumedResult) return resumedResult;
    ({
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
    } = resumeState);
  }

  for (let round = startRound; round <= maxRepairRounds; round++) {
    const roundRoute = resolveRoundExecutionRoute(input, round, currentEffort);
    const roundModel = roundRoute.model;
    const roundEffort = roundRoute.reasoning_effort;
    const runCheck = input.project_db
      .prepare('SELECT intent, approval_id FROM runs WHERE run_id=?')
      .get(input.run_id) as { intent: string; approval_id: string } | undefined;
    if (!runCheck || runCheck.intent !== 'running' || runCheck.approval_id !== input.approval_id) {
      return {
        card_id: input.card_id,
        status: 'fenced',
        attempts,
        promotion: null,
        blocking_reason: 'run_not_running_or_approval_mismatch',
        last_fault_key: priorFaultKey,
        last_repair_plan: lastRepairPlan,
      };
    }

    // 0. Item 07: enforce unresolved external-effect gate across step AND exact/parent/child targets BEFORE reserving or launching!
    try {
      assertNoUnresolvedEffects(input.project_db, input.run_id, input.step_id, input.allowed_paths);
    } catch (err) {
      return {
        card_id: input.card_id,
        status: 'fenced',
        attempts,
        promotion: null,
        blocking_reason: err instanceof Error ? err.message : 'unresolved_external_effect_conflict',
        last_fault_key: priorFaultKey,
        last_repair_plan: lastRepairPlan,
      };
    }

    // 0b. Item 04: MANDATORY reservation & admission hook — ZERO model calls if omitted!
    if (!input.admitAttempt) {
      return {
        card_id: input.card_id,
        status: 'fenced',
        attempts,
        promotion: null,
        blocking_reason: 'missing_required_reservation',
        last_fault_key: priorFaultKey,
        last_repair_plan: lastRepairPlan,
      };
    }

    const attemptId = randomUUID();
    const sessionRef = randomUUID();
    const requestKey = randomUUID();

    // 1. Materialize isolated workspace BEFORE taking the durable sending claim!
    let ws: MaterializedWorkspace;
    try {
      const readStepCopyAll = isReadMode && input.allowed_paths.length === 0 && !(input.extra_readonly_paths && input.extra_readonly_paths.length > 0);
      ws = materializeAttemptWorkspace({
        formalRoot: input.formal_root,
        workspacesRoot: input.workspaces_root,
        attemptId,
        allowedPaths: input.allowed_paths,
        ...(input.extra_readonly_paths ? { extraReadonlyPaths: input.extra_readonly_paths } : {}),
        copyAllProjectFiles: readStepCopyAll,
        ...(originalBaseEntries ? { originalBaseEntries } : {}),
        ...(repairOverlayFiles ? { repairOverlayFiles } : {}),
        ...(repairOverlayDeletes ? { repairOverlayDeletes } : {}),
      });
      if (!originalBaseEntries) originalBaseEntries = ws.base_entries;
    } catch (err) {
      const code = err instanceof ProtocolError ? err.code : 'FAILED';
      const msg = err instanceof Error ? err.message : String(err);
      return {
        card_id: input.card_id,
        status: code === 'PATH_CONFLICT' ? 'conflicted' : 'failed',
        attempts,
        promotion: null,
        blocking_reason: `workspace_materialization:${msg}`,
        last_fault_key: priorFaultKey,
        last_repair_plan: lastRepairPlan,
      };
    }

    // 2 & 3. MANDATORY reservation & durable atomic claim serialized under ONE continuous
    // shared `service-state.sqlite` `BEGIN IMMEDIATE` write lock so budget reservation, card claim,
    // recovery, lifecycle stop/maintenance, and MCP writers can NEVER interleave!
    type ClaimCriticalResult =
      | { kind: 'denied'; denyReason: string }
      | { kind: 'not_claimed' }
      | {
          kind: 'claimed';
          reservationId: string;
          accountReservationId: string | null;
          baseGuardObj: Record<string, unknown>;
          launchingGuardJson: string;
        };
    const claimResult = await withControlPlaneWriteLockAsync(
      input.control_root,
      async (): Promise<ClaimCriticalResult> => {
        const rawAdmitted = input.admitAttempt!({
          step_id: input.step_id,
          attempt_id: attemptId,
          session_ref: sessionRef,
          request_key: requestKey,
          workspace_dir: ws.workspace_dir,
          round,
          predecessor_attempt_id: currentPredecessorAttemptId,
        });
        const admitted =
          rawAdmitted instanceof Promise || (typeof rawAdmitted === 'object' && rawAdmitted !== null && 'then' in rawAdmitted && typeof (rawAdmitted as { then?: unknown }).then === 'function')
            ? await rawAdmitted
            : (rawAdmitted as {
                ok: boolean;
                reservation_id?: string | null;
                account_reservation_id?: string | null;
                guard_evidence?: unknown;
                reason?: string;
              });
        if (!admitted.ok || !admitted.reservation_id || !admitted.reservation_id.trim()) {
          const denyReason = admitted.reason ?? 'missing_required_reservation';
          if (denyReason.startsWith('budget_limit_reached') || denyReason.startsWith('overhead_budget_limit_reached')) {
            atomic(input.project_db, () => {
              input.project_db
                .prepare("UPDATE steps SET lifecycle='blocked', disposition=? WHERE run_id=? AND node_id=? AND lifecycle='ready' AND active_attempt_id IS NULL")
                .run(`budget_exhausted:${denyReason}`, input.run_id, input.step_id);
            });
          }
          return { kind: 'denied', denyReason };
        }
        const reservationId = admitted.reservation_id.trim();
        const accountReservationId = admitted.account_reservation_id ?? null;
        const baseGuardObj: Record<string, unknown> = {
          execution_mode: 'isolated_local_workspace',
          owner_instance_id: input.owner_instance_id ?? null,
          launch_stage: 'not_sent',
          round,
          predecessor_attempt_id: currentPredecessorAttemptId,
          ...(admitted.guard_evidence && typeof admitted.guard_evidence === 'object' && !Array.isArray(admitted.guard_evidence)
            ? (admitted.guard_evidence as Record<string, unknown>)
            : admitted.guard_evidence !== undefined
              ? { guard_evidence: admitted.guard_evidence }
              : {}),
        };
        const guardEvidenceJson = JSON.stringify(baseGuardObj);
        const launchingGuardJson = JSON.stringify({ ...baseGuardObj, launch_stage: 'launching' });

        // 3. Durable atomic claim using exact named columns for the production 11-column 003 schema!
        const now = new Date().toISOString();
        const attemptProvenanceJson = JSON.stringify({
          round,
          predecessor_attempt_id: currentPredecessorAttemptId,
          owner_instance_id: input.owner_instance_id ?? null,
        });
        const claimed = atomic(input.project_db, () => {
          const freshRun = input.project_db.prepare('SELECT intent FROM runs WHERE run_id=?').get(input.run_id) as { intent: string } | undefined;
          if (!freshRun || freshRun.intent !== 'running') return false;

          // Re-verify step preconditions (dependencies + promotion checkpoints + read-only promotion conflicts)
          // atomically inside the claim transaction so an upgraded or pre-marked `ready` step missing required
          // checkpoints can NEVER be claimed (B1)!
          evaluatePendingStepPreconditionsInTx(input.project_db, input.run_id);

          const stepUpdate = input.project_db
            .prepare(
              `UPDATE steps SET lifecycle='running', active_attempt_id=?, disposition=NULL
               WHERE run_id=? AND node_id=? AND lifecycle='ready' AND active_attempt_id IS NULL`,
            )
            .run(attemptId, input.run_id, input.step_id);
          if (stepUpdate.changes !== 1) return false;

          const hasAttempt = input.project_db.prepare('SELECT 1 FROM attempts WHERE attempt_id=?').get(attemptId);
          if (!hasAttempt) {
            input.project_db
              .prepare('INSERT OR IGNORE INTO binding_identities(run_id, generation, control_session_ref, provenance) VALUES(?,?,?,?)')
              .run(input.run_id, bindingGeneration, 'service-controller', '{}');
            input.project_db
              .prepare('INSERT OR IGNORE INTO attempt_identities(attempt_id, run_id, logical_step_key, provenance) VALUES(?,?,?,?)')
              .run(attemptId, input.run_id, input.step_id, attemptProvenanceJson);
            input.project_db
              .prepare(
                `INSERT OR IGNORE INTO execution_sessions(
                   execution_session_ref, run_id, worker_route_id, execution_environment_id,
                   launch_binding_generation, native_session_id, native_thread_id, native_turn_id,
                   native_request_id, status, evidence)
                 VALUES(?,?,?,?,?,NULL,NULL,NULL,NULL,'active',?)`,
              )
              .run(sessionRef, input.run_id, input.worker_adapter.manifest.adapter_id, 'local', bindingGeneration, JSON.stringify([baseGuardObj]));
            input.project_db
              .prepare(
                `INSERT OR IGNORE INTO execution_session_attempts(execution_session_ref, run_id, attempt_id, logical_step_key, provenance)
                 VALUES(?,?,?,?,?)`,
              )
              .run(sessionRef, input.run_id, attemptId, input.step_id, attemptProvenanceJson);
            input.project_db
              .prepare(
                `INSERT INTO attempts(attempt_id, run_id, step_id, snapshot_id, execution_session_ref, binding_generation,
                  workspace_ref, request_key, write_scope_id, input_manifest, task_packet, expected_result_schema, status, created_at)
                 VALUES(?,?,?,?,?,?,?,?,NULL,?,'{}','{}','active',?)`,
              )
              .run(
                attemptId,
                input.run_id,
                input.step_id,
                input.snapshot_id,
                sessionRef,
                bindingGeneration,
                attemptId,
                requestKey,
                JSON.stringify({ allowed_paths: [...input.allowed_paths] }),
                now,
              );
          }

          // Never erase an existing outbox row's reservation/guard fields: record `dispatchable` (`launch_stage: 'not_sent'`)
          // first, then transition to `sending` (`launch_stage: 'launching'`) right before spawning the child process!
          const existingOutbox = input.project_db.prepare('SELECT delivery FROM outbox WHERE attempt_id=?').get(attemptId) as { delivery: string } | undefined;
          if (existingOutbox) {
            const up = input.project_db
              .prepare("UPDATE outbox SET guard_evidence=COALESCE(?, guard_evidence), updated_at=? WHERE attempt_id=? AND delivery='dispatchable'")
              .run(guardEvidenceJson, now, attemptId);
            if (up.changes !== 1) return false;
          } else {
            input.project_db
              .prepare(
                `INSERT INTO outbox(attempt_id, run_id, request_key, operation_id, reservation_id, account_reservation_id,
                  delivery, wait_reason, native_session_id, native_thread_id, native_turn_id, native_request_id,
                  acknowledgement, guard_evidence, updated_at)
                 VALUES(?,?,?,?,?,?,'dispatchable',NULL,NULL,NULL,NULL,NULL,NULL,?,?)`,
              )
              .run(attemptId, input.run_id, requestKey, randomUUID(), reservationId, accountReservationId, guardEvidenceJson, now);
          }
          return true;
        });

        if (!claimed) {
          // Release unused reservation inside the SAME shared write lock since claim was fenced before launch!
          await settleAttemptLedgerAsync({
            project_db: input.project_db,
            control_db: input.control_db ?? null,
            control_root: input.control_root ?? null,
            project_id: input.project_id,
            run_id: input.run_id,
            step_id: input.step_id,
            attempt_id: attemptId,
            session_ref: sessionRef,
            adapter_id: input.worker_adapter.manifest.adapter_id,
            model: roundModel,
            worker_status: 'cancelled',
            duration_ms: 0,
            native_session_id: null,
            native_turn_id: null,
            usage: null,
            exit_code: null,
            predecessor_attempt_id: currentPredecessorAttemptId,
          });
          return { kind: 'not_claimed' };
        }
        return { kind: 'claimed', reservationId, accountReservationId, baseGuardObj, launchingGuardJson };
      },
    );

    if (claimResult.kind === 'denied') {
      sealRetiredWorkspace(ws.workspace_dir, { remove: true });
      return {
        card_id: input.card_id,
        status: 'fenced',
        attempts,
        promotion: null,
        blocking_reason: claimResult.denyReason,
        last_fault_key: priorFaultKey,
        last_repair_plan: lastRepairPlan,
      };
    }

    if (claimResult.kind === 'not_claimed') {
      sealRetiredWorkspace(ws.workspace_dir, { remove: true });
      return {
        card_id: input.card_id,
        status: 'fenced',
        attempts,
        promotion: null,
        blocking_reason: 'step_unavailable_or_run_fenced',
        last_fault_key: priorFaultKey,
        last_repair_plan: lastRepairPlan,
      };
    }

    const { reservationId, accountReservationId, baseGuardObj, launchingGuardJson } = claimResult;

    input.on_lifecycle_event?.({
      kind: 'attempt_claimed',
      attempt_id: attemptId,
      round,
      detail: {
        card_id: input.card_id,
        step_id: input.step_id,
        reservation_id: reservationId,
        account_reservation_id: accountReservationId,
        adapter_id: input.worker_adapter.manifest.adapter_id,
        predecessor_attempt_id: currentPredecessorAttemptId,
      },
    });

    // 4. Everything after durable claim is wrapped so NO exception can ever strand a live attempt or leave reservations open!
    const startedMs = Date.now();
    let ledgerSettled = false;
    try {
      // Transition `dispatchable` (`not_sent`) -> `sending` (`launching`) immediately before worker launch
      // under shared write lock so restart recovery & concurrent writers strictly serialize!
      await withControlPlaneWriteLockAsync(input.control_root, async () => {
        atomic(input.project_db, () => {
          input.project_db
            .prepare("UPDATE outbox SET delivery='sending', guard_evidence=?, updated_at=? WHERE attempt_id=? AND delivery='dispatchable'")
            .run(launchingGuardJson, new Date().toISOString(), attemptId);
        });
      });
      const handle = await input.worker_adapter.launch({
        attempt_id: attemptId,
        run_id: input.run_id,
        project_id: input.project_id,
        workspace_dir: ws.workspace_dir,
        mode: isReadMode ? 'readOnly' : 'workspaceWrite',
        model: roundModel,
        reasoning_effort: roundEffort,
        prompt: currentPrompt,
        timeout_seconds: timeoutSeconds,
      });

      // Record live PID + verified OS process birth identity in durable outbox guard_evidence & live handle registry
      // so post-restart cancellation and orphan recovery NEVER signal a reused PID or close with missing identity!
      const processIdentity =
        typeof handle.pid === 'number' && Number.isSafeInteger(handle.pid) && handle.pid > 1
          ? inspectProcessBirth(handle.pid, input.control_root).identity
          : null;
      const liveGuard = {
        ...baseGuardObj,
        launch_stage: 'launched',
        pid: handle.pid,
        process_identity: processIdentity,
        launched_at: new Date().toISOString(),
      };
      await withControlPlaneWriteLockAsync(input.control_root, async () => {
        atomic(input.project_db, () => {
          input.project_db
            .prepare("UPDATE outbox SET guard_evidence=?, updated_at=? WHERE attempt_id=? AND delivery='sending'")
            .run(JSON.stringify(liveGuard), new Date().toISOString(), attemptId);
        });
      });
      registerLiveAttemptHandle(attemptId, {
        pid: handle.pid,
        process_identity: processIdentity,
        cancel: async () => {
          const r = await handle.cancel('run_terminated');
          return { cancelled: r.process_tree_terminated || r.acknowledged, reason: r.reason };
        },
      });
      input.on_attempt_launched?.({ attempt_id: attemptId, round, pid: handle.pid, session_ref: sessionRef });

      let workerResult: WorkerResult;
      try {
        workerResult = await handle.wait();
      } finally {
        unregisterLiveAttemptHandle(attemptId);
      }

      const ackSummary = JSON.stringify({
        worker_status: workerResult.status,
        duration_ms: workerResult.duration_ms,
        exit_code: workerResult.exit_code,
        adapter_id: workerResult.adapter_id,
        native_session_id: workerResult.native_session_id,
        native_turn_id: workerResult.native_turn_id,
        usage_meter_source: workerResult.usage?.meter_source ?? 'unknown',
        total_tokens: workerResult.usage?.total_tokens ?? null,
        predecessor_attempt_id: currentPredecessorAttemptId,
        ...(workerResult.status !== 'completed'
          ? {
              stderr_excerpt: typeof workerResult.diagnostics.stderr_excerpt === 'string'
                ? workerResult.diagnostics.stderr_excerpt.slice(0, 512)
                : '',
              output_excerpt: workerResult.output_text.slice(0, 512),
            }
          : {}),
      });

      // Item 04: Settle the durable attempt ledger and acknowledge outbox ONCE under shared FIFO write lock!
      await withControlPlaneWriteLockAsync(input.control_root, async () => {
        await settleAttemptLedgerAsync({
          project_db: input.project_db,
          control_db: input.control_db ?? null,
          control_root: input.control_root ?? null,
          project_id: input.project_id,
          run_id: input.run_id,
          step_id: input.step_id,
          attempt_id: attemptId,
          session_ref: sessionRef,
          adapter_id: input.worker_adapter.manifest.adapter_id,
          model: roundModel,
          worker_status: workerResult.status,
          duration_ms: workerResult.duration_ms,
          native_session_id: workerResult.native_session_id,
          native_turn_id: workerResult.native_turn_id,
          usage: workerResult.usage,
          exit_code: workerResult.exit_code,
          predecessor_attempt_id: currentPredecessorAttemptId,
        });
        ledgerSettled = true;
        atomic(input.project_db, () => {
          input.project_db
            .prepare("UPDATE outbox SET delivery='acknowledged', native_session_id=?, native_turn_id=?, acknowledgement=?, updated_at=? WHERE attempt_id=? AND delivery='sending'")
            .run(workerResult.native_session_id, workerResult.native_turn_id, ackSummary, new Date().toISOString(), attemptId);
        });
      });

      input.on_lifecycle_event?.({
        kind: 'attempt_settled',
        attempt_id: attemptId,
        round,
        detail: {
          card_id: input.card_id,
          worker_status: workerResult.status,
          duration_ms: workerResult.duration_ms,
          usage: workerResult.usage,
          native_session_id: workerResult.native_session_id,
        },
      });

      if (workerResult.status !== 'completed') {
        sealRetiredWorkspace(ws.workspace_dir, { remove: true });
        await retireFailedAttempt(attemptId, 'failed', `worker_${workerResult.status}`);
        attempts.push({
          attempt_id: attemptId, session_ref: sessionRef, round, worker_status: workerResult.status,
          candidate_valid: false, candidate_digest: '', verification: null, repair_plan: null,
        });
        return {
          card_id: input.card_id, status: 'failed', attempts, promotion: null,
          blocking_reason: `worker_${workerResult.status}`, last_fault_key: priorFaultKey, last_repair_plan: lastRepairPlan,
        };
      }

      const collected = collectCandidateFromWorkspace({
        attempt_id: attemptId,
        run_id: input.run_id,
        step_id: input.step_id,
        workspace_dir: ws.workspace_dir,
        base_entries: ws.base_entries,
        allowed_paths: isReadMode ? [] : input.allowed_paths,
        ...(input.existing_data_rules ? { existing_data_rules: input.existing_data_rules } : {}),
        ...(workerResult.structured_output ? { worker_structured_output: workerResult.structured_output } : {}),
      });

      if (isReadMode && collected.manifest.changes.length > 0) {
        sealRetiredWorkspace(ws.workspace_dir, { remove: true });
        clearPersistedRepairState(input.formal_root, input.run_id, input.step_id);
        const reason = `read_step_attempted_write:${collected.manifest.changes.map((c) => c.path).join(',')}`;
        await retireFailedAttempt(attemptId, 'blocked', reason);
        attempts.push({
          attempt_id: attemptId, session_ref: sessionRef, round, worker_status: workerResult.status,
          candidate_valid: false, candidate_digest: collected.manifest.candidate_digest, verification: null, repair_plan: null,
        });
        return {
          card_id: input.card_id, status: 'blocked_owner_decision', attempts, promotion: null,
          blocking_reason: reason, last_fault_key: priorFaultKey, last_repair_plan: lastRepairPlan,
        };
      }

      if (!collected.valid) {
        sealRetiredWorkspace(ws.workspace_dir, { remove: true });
        clearPersistedRepairState(input.formal_root, input.run_id, input.step_id);
        const reason = collected.rejection_reasons.join('; ');
        await retireFailedAttempt(attemptId, 'blocked', reason);
        attempts.push({
          attempt_id: attemptId, session_ref: sessionRef, round, worker_status: workerResult.status,
          candidate_valid: false, candidate_digest: collected.manifest.candidate_digest, verification: null, repair_plan: null,
        });
        return {
          card_id: input.card_id, status: 'blocked_owner_decision', attempts, promotion: null,
          blocking_reason: reason, last_fault_key: priorFaultKey, last_repair_plan: lastRepairPlan,
        };
      }

      const cleanVerify = materializeCleanVerificationWorkspace({
        formalRoot: input.formal_root,
        verifyRoot: join(input.workspaces_root, '_verify'),
        verificationId: `${attemptId}-verify`,
        base_entries: ws.base_entries,
        candidate: collected,
      });

      let verification: VerificationOutcome;
      try {
        verification = await verifyCandidate({
          project_id: input.project_id,
          run_id: input.run_id,
          implementer_session_ref: sessionRef,
          implementer_adapter_id: input.worker_adapter.manifest.adapter_id,
          candidate: collected.manifest,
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
          ...resolveInternalReviewSeatOptions(input),
          ...resolveExternalReviewSeatOptions(input),
          ...(input.card_title?.trim() ? { task_title: input.card_title } : {}),
          ...(input.initial_prompt?.trim() ? { task_specification: input.initial_prompt } : {}),
          ...(input.allowed_paths.length > 0 ? { allowed_paths: input.allowed_paths } : {}),
          ...(input.review_prompt ? { review_prompt: input.review_prompt } : {}),
          review_round: round,
          prior_blocking_findings: priorBlockingFindings,
          ...(input.required_locales ? { required_locales: input.required_locales } : {}),
          ...(input.review_timeout_seconds ? { review_timeout_seconds: input.review_timeout_seconds } : {}),
          review_ledger: buildReviewLedgerHooks(),
        });
      } finally {
        cleanVerify.cleanup();
        sealRetiredWorkspace(ws.workspace_dir, { remove: true });
      }

      // Durably record verification_receipts BEFORE promotion under shared FIFO write lock!
      await withControlPlaneWriteLockAsync(input.control_root, async () => {
        recordVerificationReceipt(input.project_db, {
          verification_id: verification.verification_id,
          run_id: input.run_id,
          attempt_id: attemptId,
          candidate_digest: collected.manifest.candidate_digest,
          passed: verification.passed,
          summary: verification.failure_summary,
        });
      });

      const failedChecks = summarizeFailedChecksForEvent(verification.checks);
      const effectiveExternalSeatId =
        input.external_review_seat?.seat_id &&
        verification.external_review.reviewer_adapter_id &&
        canonicalizeExecutionAdapterId(input.external_review_seat.adapter_id) ===
          canonicalizeExecutionAdapterId(verification.external_review.reviewer_adapter_id)
          ? input.external_review_seat.seat_id
          : undefined;
      input.on_lifecycle_event?.({
        kind: verification.passed ? 'verification_passed' : 'verification_rejected',
        attempt_id: attemptId,
        round,
        detail: {
          card_id: input.card_id,
          candidate_digest: collected.manifest.candidate_digest,
          verification_id: verification.verification_id,
          failure_summary: verification.failure_summary,
          ...(failedChecks.length > 0 ? { failed_checks: failedChecks } : {}),
          external_reviewer_adapter_id: verification.external_review.reviewer_adapter_id,
          ...(effectiveExternalSeatId ? { external_review_seat_id: effectiveExternalSeatId } : {}),
          external_status: verification.external_review.status,
          internal_reviewer_adapter_id: verification.internal_review.reviewer_adapter_id,
          internal_status: verification.internal_review.status,
        },
      });

      // Automatically record real closeout business_review fact bound to THIS card, candidate_digest & reviewer identity!
      await recordCloseoutBusinessReview(attemptId, collected.manifest.candidate_digest, verification);

      if (verification.passed) {
        if (isReadMode) {
          await completeReadOnlyAttempt(attemptId);
          attempts.push({
            attempt_id: attemptId, session_ref: sessionRef, round, worker_status: workerResult.status,
            candidate_valid: true, candidate_digest: collected.manifest.candidate_digest, verification, repair_plan: null,
          });
          clearPersistedRepairState(input.formal_root, input.run_id, input.step_id);
          input.on_lifecycle_event?.({
            kind: 'card_completed_readonly',
            attempt_id: attemptId,
            round,
            detail: {
              card_id: input.card_id,
              step_id: input.step_id,
              candidate_digest: collected.manifest.candidate_digest,
              changes: 0,
            },
          });
          return {
            card_id: input.card_id, status: 'completed_readonly', attempts, promotion: null,
            blocking_reason: null, last_fault_key: null, last_repair_plan: null,
          };
        }

        // promoteCandidate's shared atomic finalizer commits promotion + card_acceptances + attempt/step completion + unlocks successors!
        const promotion = await withControlPlaneWriteLockAsync(input.control_root, async () =>
          promoteCandidate({
            project_db: input.project_db,
            formal_root: input.formal_root,
            run_id: input.run_id,
            step_id: input.step_id,
            card_id: input.card_id,
            package_id: input.package_id,
            attempt_id: attemptId,
            receipt_id: verification.verification_id,
            manifest: collected.manifest,
            files_by_path: collected.files_by_path,
            modes_by_path: collected.modes_by_path,
            ...(input.dependency_edges ? { dependency_edges: input.dependency_edges } : {}),
          }),
        );

        attempts.push({
          attempt_id: attemptId, session_ref: sessionRef, round, worker_status: workerResult.status,
          candidate_valid: true, candidate_digest: collected.manifest.candidate_digest, verification, repair_plan: null,
        });

        clearPersistedRepairState(input.formal_root, input.run_id, input.step_id);

        if (promotion.phase === 'conflicted') {
          await retireFailedAttempt(attemptId, 'blocked', `path_conflict:${promotion.conflict_paths.join(',')}`);
          return {
            card_id: input.card_id, status: 'conflicted', attempts, promotion,
            blocking_reason: `path_conflict:${promotion.conflict_paths.join(',')}`, last_fault_key: null, last_repair_plan: null,
          };
        }

        input.on_lifecycle_event?.({
          kind: 'card_promoted',
          attempt_id: attemptId,
          round,
          detail: {
            card_id: input.card_id,
            promotion_id: promotion.promotion_id,
            candidate_digest: collected.manifest.candidate_digest,
            promoted_paths: promotion.promoted_paths,
          },
        });

        return {
          card_id: input.card_id, status: 'promoted', attempts, promotion,
          blocking_reason: null, last_fault_key: null, last_repair_plan: null,
        };
      }

      if (!verification.requires_repair && verification.blocked_on_reviewer) {
        // Item 08: Preserve the exact verified candidate, any already-completed internal review, & pending review task
        // so once the reviewer seat recovers, review resumes directly from this candidate without discarding work
        // or re-running passed stages!
        const budgetDenial = extractBudgetDenialReason(verification);
        const pendingReason = budgetDenial ?? verification.failure_summary ?? 'reviewer_unavailable';
        const attemptedCall = verification.internal_review.calls > 0 || verification.external_review.calls > 0;
        const retryCount = attemptedCall ? 1 : 0;
        const preservedInternal =
          verification.internal_review.status === 'passed' ? verification.internal_review : null;
        const stepDisposition = budgetDenial
          ? `budget_exhausted:${budgetDenial}`
          : retryCount >= maxReviewerRetries
            ? `reviewer_retry_limit_reached:${pendingReason}`
            : `pending_review:${pendingReason}`;
        const preservedFiles: Array<{ path: string; b64: string; mode: number }> = [];
        for (const [relPath, bytes] of collected.files_by_path) {
          preservedFiles.push({
            path: relPath,
            b64: bytes.toString('base64'),
            mode: collected.modes_by_path.get(relPath) ?? 0o644,
          });
        }
        savePersistedRepairState(input.formal_root, {
          run_id: input.run_id,
          step_id: input.step_id,
          next_round: round,
          prompt: currentPrompt,
          reasoning_effort: currentEffort,
          prior_fault_key: priorFaultKey,
          same_fault_streak: sameFaultStreak,
          prior_attempt_id: currentPredecessorAttemptId,
          original_base_entries: originalBaseEntries ?? ws.base_entries,
          overlay_files: preservedFiles,
          overlay_deletes: collected.manifest.changes.filter((c) => c.change === 'deleted').map((c) => c.path),
          prior_blocking_findings: priorBlockingFindings,
          pending_review_candidate: {
            attempt_id: attemptId,
            session_ref: sessionRef,
            round,
            manifest: collected.manifest,
            files: preservedFiles,
            base_entries: originalBaseEntries ?? ws.base_entries,
            reason: pendingReason,
            blocked_at: new Date().toISOString(),
            preserved_internal_review: preservedInternal,
            retry_count: retryCount,
          },
          saved_at: new Date().toISOString(),
        });
        await withControlPlaneWriteLockAsync(input.control_root, async () => {
          atomic(input.project_db, () => {
            // Keep attempt active + step bound to attemptId in blocked state until reviewer resumes or Owner acts!
            input.project_db
              .prepare("UPDATE steps SET lifecycle='blocked', disposition=? WHERE run_id=? AND node_id=? AND active_attempt_id=?")
              .run(stepDisposition, input.run_id, input.step_id, attemptId);
          });
        });
        input.on_lifecycle_event?.({
          kind: budgetDenial ? 'review_blocked_budget_exhausted' : 'review_pending_seat_unavailable',
          attempt_id: attemptId,
          round,
          detail: {
            card_id: input.card_id,
            candidate_digest: collected.manifest.candidate_digest,
            reason: pendingReason,
            preserved_internal_review: Boolean(preservedInternal),
          },
        });
        attempts.push({
          attempt_id: attemptId, session_ref: sessionRef, round, worker_status: workerResult.status,
          candidate_valid: true, candidate_digest: collected.manifest.candidate_digest, verification, repair_plan: null,
        });
        return {
          card_id: input.card_id, status: 'blocked_reviewer', attempts, promotion: null,
          blocking_reason: pendingReason, last_fault_key: priorFaultKey, last_repair_plan: lastRepairPlan,
        };
      }

      const repairPlan = buildRepairPlan({
        parent_approval_id: input.approval_id,
        parent_snapshot_id: input.snapshot_id,
        candidate: collected.manifest,
        verification,
        prior_repair_count: round,
      });
      lastRepairPlan = repairPlan;

      attempts.push({
        attempt_id: attemptId, session_ref: sessionRef, round, worker_status: workerResult.status,
        candidate_valid: true, candidate_digest: collected.manifest.candidate_digest, verification, repair_plan: repairPlan,
      });

      if (repairPlan.requires_owner_decision) {
        clearPersistedRepairState(input.formal_root, input.run_id, input.step_id);
        await retireFailedAttempt(attemptId, 'blocked', repairPlan.out_of_scope_reasons.join('; '));
        return {
          card_id: input.card_id, status: 'blocked_owner_decision', attempts, promotion: null,
          blocking_reason: repairPlan.out_of_scope_reasons.join('; '), last_fault_key: repairPlan.fault_key, last_repair_plan: repairPlan,
        };
      }

      if (priorFaultKey === repairPlan.fault_key) sameFaultStreak += 1;
      else { priorFaultKey = repairPlan.fault_key; sameFaultStreak = 1; }

      if (sameFaultStreak >= 2 || round >= maxRepairRounds) {
        clearPersistedRepairState(input.formal_root, input.run_id, input.step_id);
        await retireFailedAttempt(attemptId, 'blocked', verification.failure_summary ?? 'repeated_fault_limit_reached');
        return {
          card_id: input.card_id, status: 'blocked_repeated_fault', attempts, promotion: null,
          blocking_reason: verification.failure_summary ?? 'repeated_fault_limit_reached', last_fault_key: repairPlan.fault_key, last_repair_plan: repairPlan,
        };
      }

      repairOverlayFiles = new Map();
      const overlaySerialized: Array<{ path: string; b64: string; mode: number }> = [];
      for (const [relPath, bytes] of collected.files_by_path) {
        const mode = collected.modes_by_path.get(relPath) ?? 0o644;
        repairOverlayFiles.set(relPath, { bytes, mode });
        overlaySerialized.push({ path: relPath, b64: bytes.toString('base64'), mode });
      }
      repairOverlayDeletes = new Set(
        collected.manifest.changes.filter((c) => c.change === 'deleted').map((c) => c.path),
      );
      currentPrompt = `${input.initial_prompt}\n\n---\n\n${repairPlan.prompt_packet}`;
      currentEffort = repairPlan.reasoning_effort;
      currentPredecessorAttemptId = attemptId;
      priorBlockingFindings = repairPlan.review_findings.filter(
        (f) => f.severity === 'critical' || f.severity === 'important',
      );

      // Persist repair state durably BEFORE retiring old attempt so a mid-repair daemon restart recovers seamlessly!
      savePersistedRepairState(input.formal_root, {
        run_id: input.run_id,
        step_id: input.step_id,
        next_round: round + 1,
        prompt: currentPrompt,
        reasoning_effort: currentEffort,
        prior_fault_key: priorFaultKey,
        same_fault_streak: sameFaultStreak,
        prior_attempt_id: attemptId,
        original_base_entries: originalBaseEntries ?? ws.base_entries,
        overlay_files: overlaySerialized,
        overlay_deletes: [...repairOverlayDeletes],
        prior_blocking_findings: priorBlockingFindings,
        saved_at: new Date().toISOString(),
      });

      await retireFailedAttempt(attemptId, 'ready', `repair_scheduled:${repairPlan.tier}`);
      input.on_lifecycle_event?.({
        kind: 'repair_scheduled',
        attempt_id: attemptId,
        round: round + 1,
        detail: {
          card_id: input.card_id,
          fault_key: repairPlan.fault_key,
          tier: repairPlan.tier,
          predecessor_attempt_id: attemptId,
        },
      });
    } catch (err) {
      unregisterLiveAttemptHandle(attemptId);
      const msg = err instanceof Error ? err.message : String(err);
      let cleanupSettlementError: string | null = null;
      if (!ledgerSettled) {
        try {
          await settleAttemptLedgerAsync({
            project_db: input.project_db,
            control_db: input.control_db ?? null,
            control_root: input.control_root ?? null,
            project_id: input.project_id,
            run_id: input.run_id,
            step_id: input.step_id,
            attempt_id: attemptId,
            session_ref: sessionRef,
            adapter_id: input.worker_adapter.manifest.adapter_id,
            model: roundModel,
            worker_status: 'error',
            duration_ms: Date.now() - startedMs,
            native_session_id: null,
            native_turn_id: null,
            usage: null,
            exit_code: null,
            predecessor_attempt_id: currentPredecessorAttemptId,
          });
          ledgerSettled = true;
        } catch (settleErr) {
          cleanupSettlementError = settleErr instanceof Error ? settleErr.message : String(settleErr);
          input.on_lifecycle_event?.({
            kind: 'attempt_cleanup_settlement_failed',
            attempt_id: attemptId,
            round,
            detail: {
              card_id: input.card_id,
              step_id: input.step_id,
              original_error: msg,
              cleanup_settlement_error: cleanupSettlementError,
            },
          });
        }
      }
      sealRetiredWorkspace(ws.workspace_dir, { remove: true });
      const baseFailureReason = cleanupSettlementError
        ? `post_claim_error:${msg}; cleanup_settlement_failed:${cleanupSettlementError}`
        : `post_claim_error:${msg}`;
      let retireError: string | null = null;
      try {
        await retireFailedAttempt(attemptId, 'failed', baseFailureReason);
      } catch (retErr) {
        retireError = retErr instanceof Error ? retErr.message : String(retErr);
      }
      const finalReason = retireError
        ? `${baseFailureReason}; retire_failed:${retireError}`
        : baseFailureReason;
      return {
        card_id: input.card_id,
        status: 'failed',
        attempts,
        promotion: null,
        blocking_reason: finalReason,
        ...(cleanupSettlementError ? { cleanup_settlement_error: cleanupSettlementError } : {}),
        last_fault_key: priorFaultKey,
        last_repair_plan: lastRepairPlan,
      };
    }
  }

  throw new ProtocolError('CONFLICT', 'Unexpected termination of card execution loop.');
}
