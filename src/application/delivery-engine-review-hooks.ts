import { randomUUID } from 'node:crypto';
import type { WorkerResult } from '../domain/execution/adapters.ts';
import { canonicalDigest } from '../protocol/canonical-json.ts';
import { atomic } from '../storage/project-store.ts';
import {
  ensureReviewDurabilityTables,
  recordCloseoutFact,
  recordReviewReceiptInTx,
} from './closeout.ts';
import { evaluatePendingStepPreconditionsInTx } from './promotion.ts';
import type { ReviewLedgerHooks, VerificationOutcome } from './verification.ts';
import {
  settleAttemptLedgerAsync,
  tableExists,
  type CardExecutionInput,
} from './delivery-engine-ledger.ts';
import { canonicalizeExecutionAdapterId } from './autonomous-runner-plan.ts';
import { withControlPlaneWriteLockAsync } from './write-coordinator.ts';

export function createDeliveryReviewHelpers(input: CardExecutionInput) {
  const bindingGeneration = input.binding_generation ?? 1;
  const reviewSessionByReviewId = new Map<string, string>();
  const resolveStageReviewModel = (stage: 'internal_independent' | 'external_reviewer', reviewerAdapterId: string): string => {
    if (stage === 'internal_independent') {
      const revSeat = input.role_seat_routing?.internal_review;
      if (revSeat?.model_id && canonicalizeExecutionAdapterId(revSeat.adapter_id) === canonicalizeExecutionAdapterId(reviewerAdapterId)) {
        return revSeat.model_id;
      }
    }
    return input.model ?? 'default';
  };
  const buildReviewLedgerHooks = (): ReviewLedgerHooks => ({
    findExistingReceipt(args) {
      if (!tableExists(input.project_db, 'review_receipts')) return null;
      const receiptCols = input.project_db.prepare('PRAGMA table_info(review_receipts)').all() as Array<{ name: string }>;
      const hasVerdictJsonCol = receiptCols.some((c) => c.name === 'verdict_json');
      const row = input.project_db
        .prepare(
          hasVerdictJsonCol
            ? `SELECT review_id, reviewer_adapter_id, reviewer_session_ref, outcome, summary, verdict_json
               FROM review_receipts
               WHERE project_id=? AND run_id=? AND step_id=? AND candidate_digest=? AND stage=?
                 AND outcome IN ('passed','changes_required')
               ORDER BY recorded_at DESC, rowid DESC LIMIT 1`
            : `SELECT review_id, reviewer_adapter_id, reviewer_session_ref, outcome, summary, NULL AS verdict_json
               FROM review_receipts
               WHERE project_id=? AND run_id=? AND step_id=? AND candidate_digest=? AND stage=?
                 AND outcome IN ('passed','changes_required')
               ORDER BY recorded_at DESC, rowid DESC LIMIT 1`,
        )
        .get(input.project_id, input.run_id, args.step_id, args.candidate_digest, args.stage) as
        | {
            review_id: string;
            reviewer_adapter_id: string;
            reviewer_session_ref: string;
            outcome: 'passed' | 'changes_required';
            summary: string | null;
            verdict_json: string | null;
          }
        | undefined;
      if (!row) return null;
      let parsedVerdict: Record<string, unknown> = {};
      if (row.verdict_json) {
        try {
          parsedVerdict = JSON.parse(row.verdict_json) as Record<string, unknown>;
        } catch { /* fallback below */ }
      } else if (tableExists(input.project_db, 'review_outbox')) {
        const ob = input.project_db
          .prepare('SELECT response_json FROM review_outbox WHERE review_id=? LIMIT 1')
          .get(row.review_id) as { response_json: string | null } | undefined;
        if (ob?.response_json) {
          try {
            parsedVerdict = JSON.parse(ob.response_json) as Record<string, unknown>;
          } catch { /* ignore */ }
        }
      }
      return {
        review_id: row.review_id,
        reviewer_adapter_id: row.reviewer_adapter_id,
        reviewer_session_ref: row.reviewer_session_ref,
        outcome: row.outcome,
        summary: row.summary,
        fault_classification:
          typeof parsedVerdict.fault_classification === 'string'
            ? (parsedVerdict.fault_classification as 'none' | 'execution_fault' | 'design_fault' | 'environment_fault')
            : null,
        findings: Array.isArray(parsedVerdict.findings)
          ? (parsedVerdict.findings as import('../domain/execution/adapters.ts').ReviewFinding[])
          : null,
        localized:
          parsedVerdict.localized && typeof parsedVerdict.localized === 'object' && !Array.isArray(parsedVerdict.localized)
            ? (parsedVerdict.localized as import('../domain/execution/adapters.ts').ReviewVerdictLocalizedMap)
            : null,
        raw_output_excerpt: typeof parsedVerdict.raw_output_excerpt === 'string' ? parsedVerdict.raw_output_excerpt : null,
        observed_cli_version: typeof parsedVerdict.observed_cli_version === 'string' ? parsedVerdict.observed_cli_version : null,
        usage:
          parsedVerdict.usage && typeof parsedVerdict.usage === 'object'
            ? (parsedVerdict.usage as import('../domain/execution/adapters.ts').ObservedUsage)
            : null,
        duration_ms: typeof parsedVerdict.duration_ms === 'number' ? parsedVerdict.duration_ms : null,
        native_session_id: typeof parsedVerdict.native_session_id === 'string' ? parsedVerdict.native_session_id : null,
        native_turn_id: typeof parsedVerdict.native_turn_id === 'string' ? parsedVerdict.native_turn_id : null,
        isolation_evidence:
          parsedVerdict.isolation_evidence && typeof parsedVerdict.isolation_evidence === 'object'
            ? (parsedVerdict.isolation_evidence as Record<string, unknown>)
            : null,
      };
    },
    async reserve(args) {
      const reviewSessionRef = randomUUID();
      reviewSessionByReviewId.set(args.review_id, reviewSessionRef);
      const nowIso = new Date().toISOString();
      const implSessRow = tableExists(input.project_db, 'attempts')
        ? (input.project_db
            .prepare('SELECT execution_session_ref FROM attempts WHERE attempt_id=? LIMIT 1')
            .get(args.implementer_attempt_id) as { execution_session_ref: string } | undefined)
        : undefined;
      const implSessionRef = implSessRow?.execution_session_ref ?? null;
      const reviewStepKey = `${args.step_id}:${args.stage}`;
      const provJson = JSON.stringify({
        role: args.stage,
        implementer_attempt_id: args.implementer_attempt_id,
        candidate_digest: args.candidate_digest,
        reviewer_adapter_id: args.reviewer_adapter_id,
        owner_instance_id: input.owner_instance_id ?? null,
      });

      const registerReviewSession = (): void => {
        atomic(input.project_db, () => {
          if (tableExists(input.project_db, 'binding_identities')) {
            input.project_db
              .prepare('INSERT OR IGNORE INTO binding_identities(run_id, generation, control_session_ref, provenance) VALUES(?,?,?,?)')
              .run(input.run_id, bindingGeneration, 'service-controller', '{}');
          }
          if (tableExists(input.project_db, 'attempt_identities')) {
            input.project_db
              .prepare('INSERT OR IGNORE INTO attempt_identities(attempt_id, run_id, logical_step_key, provenance) VALUES(?,?,?,?)')
              .run(args.review_id, input.run_id, reviewStepKey, provJson);
          }
          if (tableExists(input.project_db, 'execution_sessions')) {
            input.project_db
              .prepare(
                `INSERT OR IGNORE INTO execution_sessions(
                   execution_session_ref, run_id, worker_route_id, execution_environment_id,
                   launch_binding_generation, native_session_id, native_thread_id, native_turn_id,
                   native_request_id, status, evidence)
                 VALUES(?,?,?,?,?,NULL,NULL,NULL,NULL,'active',?)`,
              )
              .run(reviewSessionRef, input.run_id, args.reviewer_adapter_id, 'local', bindingGeneration, JSON.stringify([JSON.parse(provJson)]));
          }
          if (tableExists(input.project_db, 'execution_session_attempts')) {
            input.project_db
              .prepare('INSERT OR IGNORE INTO execution_session_attempts(execution_session_ref, run_id, attempt_id, logical_step_key, provenance) VALUES(?,?,?,?,?)')
              .run(reviewSessionRef, input.run_id, args.review_id, reviewStepKey, provJson);
          }
        });
      };

      const insertReviewOutbox = (reservationId: string, accountReservationId: string | null): void => {
        atomic(input.project_db, () => {
          input.project_db
            .prepare(
              `INSERT OR REPLACE INTO review_outbox(
                 review_id, project_id, run_id, card_id, step_id, stage,
                 implementer_attempt_id, implementer_session_ref,
                 reviewer_adapter_id, reviewer_session_ref, candidate_digest,
                 reservation_id, account_reservation_id, model,
                 delivery, owner_instance_id, response_json, updated_at)
               VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,'dispatchable',?,NULL,?)`,
            )
            .run(
              args.review_id,
              input.project_id,
              input.run_id,
              input.card_id,
              args.step_id,
              args.stage,
              args.implementer_attempt_id,
              implSessionRef,
              args.reviewer_adapter_id,
              reviewSessionRef,
              args.candidate_digest,
              reservationId,
              accountReservationId,
              resolveStageReviewModel(args.stage, args.reviewer_adapter_id),
              input.owner_instance_id ?? null,
              nowIso,
            );
        });
      };

      if (input.admitReviewCall) {
        return await withControlPlaneWriteLockAsync(input.control_root, async () => {
          ensureReviewDurabilityTables(input.project_db);
          registerReviewSession();
          const rawAdmitted = input.admitReviewCall!(args);
          const admitted =
            rawAdmitted instanceof Promise || (typeof rawAdmitted === 'object' && rawAdmitted !== null && 'then' in rawAdmitted && typeof (rawAdmitted as { then?: unknown }).then === 'function')
              ? await rawAdmitted
              : (rawAdmitted as {
                  ok: boolean;
                  reservation_id?: string | null;
                  account_reservation_id?: string | null;
                  reason?: string;
                });
          if (!admitted.ok) {
            return { ok: false, reason: admitted.reason ?? 'review_reservation_denied' };
          }
          insertReviewOutbox(admitted.reservation_id ?? randomUUID(), admitted.account_reservation_id ?? null);
          return admitted;
        });
      }

      if (!tableExists(input.project_db, 'budget_reservations')) {
        return await withControlPlaneWriteLockAsync(input.control_root, async () => {
          ensureReviewDurabilityTables(input.project_db);
          registerReviewSession();
          insertReviewOutbox(`unmetered:${args.review_id}`, null);
          return { ok: true };
        });
      }

      // Default paired overhead reservation across project_db + control_db (with dual-DB rollback on failure!),
      // serialized under the shared FIFO control-plane write lock!
      return await withControlPlaneWriteLockAsync(input.control_root, async () => {
        ensureReviewDurabilityTables(input.project_db);
        const reservationId = randomUUID();
        const hasCtrlAcct = Boolean(input.control_db && tableExists(input.control_db, 'account_reservations'));
        const accountReservationId = hasCtrlAcct ? randomUUID() : null;
        const operationId = `review:${input.run_id}:${args.review_id}`;
        const accountGroupId = input.account_group_id ?? 'default-local';
        const resourceScopeId = input.resource_scope_id ?? input.project_id;
        const evidenceRef = `review-reservation:${reservationId}`;
        const capacityBasis = JSON.stringify({ account_group_id: accountGroupId, observed_at: nowIso });
        const requestBody = JSON.stringify({
          project_id: input.project_id,
          run_id: input.run_id,
          step_id: reviewStepKey,
          attempt_id: args.review_id,
          stage: args.stage,
          implementer_attempt_id: args.implementer_attempt_id,
          candidate_digest: args.candidate_digest,
        });
        const admissionBody = JSON.stringify({ admitted_at: nowIso, role: args.stage, owner_instance_id: input.owner_instance_id ?? null });
        const approvalBody = JSON.stringify({ approval_id: input.approval_id });
        const holdBody = JSON.stringify({ units: 1, held_at: nowIso });
        const amountsBody = JSON.stringify([{ metric: 'review_slot', amount: 1 }]);
        const resourceRecordsBody = JSON.stringify([{ scope: resourceScopeId, group: accountGroupId }]);

        const checkOverheadBudget = (): { ok: true } | { ok: false; reason: string } => {
          if (input.overhead_budget_limit_units !== null && input.overhead_budget_limit_units !== undefined) {
            if (input.overhead_budget_limit_units <= 0) {
              return { ok: false, reason: `overhead_budget_limit_reached:0/${input.overhead_budget_limit_units}` };
            }
            const usedOh = (input.project_db
              .prepare("SELECT COUNT(*) AS cnt FROM budget_reservations WHERE run_id=? AND class='overhead' AND status IN ('held','settled')")
              .get(input.run_id) as { cnt: number }).cnt;
            if (usedOh >= input.overhead_budget_limit_units) {
              return { ok: false, reason: `overhead_budget_limit_reached:${usedOh}/${input.overhead_budget_limit_units}` };
            }
          } else if (input.budget_limit_units !== null && input.budget_limit_units !== undefined) {
            if (input.budget_limit_units <= 0) {
              return { ok: false, reason: `budget_limit_reached:0/${input.budget_limit_units}` };
            }
            const usedTotal = (input.project_db
              .prepare("SELECT COUNT(*) AS cnt FROM budget_reservations WHERE run_id=? AND status IN ('held','settled')")
              .get(input.run_id) as { cnt: number }).cnt;
            if (usedTotal >= input.budget_limit_units) {
              return { ok: false, reason: `budget_limit_reached:${usedTotal}/${input.budget_limit_units}` };
            }
          }
          return { ok: true };
        };

        const ohBudgetGate = checkOverheadBudget();
        if (!ohBudgetGate.ok) {
          return ohBudgetGate;
        }

        registerReviewSession();
        const projInsert = atomic(input.project_db, () => {
          const recheck = checkOverheadBudget();
          if (!recheck.ok) return recheck;
          input.project_db
            .prepare(
              `INSERT INTO budget_reservations(
                 reservation_id, operation_id, project_id, run_id, attempt_id,
                 account_group_id, resource_scope_id, class, evidence_ref,
                 capacity_basis, request_body, admission_body, approval, hold,
                 amounts, resource_records, status, phase, receipt_id,
                 settlement_body, settlement_result, blocked_reason)
               VALUES(?,?,?,?,?,?,?,'overhead',?,?,?,?,?,?,?,?,'held','confirmed',NULL,NULL,NULL,NULL)`,
            )
            .run(
              reservationId,
              operationId,
              input.project_id,
              input.run_id,
              args.review_id,
              accountGroupId,
              resourceScopeId,
              evidenceRef,
              capacityBasis,
              requestBody,
              admissionBody,
              approvalBody,
              holdBody,
              amountsBody,
              resourceRecordsBody,
            );
          return { ok: true as const };
        });
        if (!projInsert.ok) {
          return projInsert;
        }

        if (accountReservationId && input.control_db) {
          try {
            atomic(input.control_db, () => {
              input.control_db!
                .prepare(
                  `INSERT INTO account_reservations(
                     reservation_id, operation_id, project_id, run_id, attempt_id,
                     account_group_id, resource_scope_id, class, evidence_ref,
                     capacity_basis, request_body, admission_body, approval, hold,
                     amounts, resource_records, status, phase, receipt_id,
                     settlement_body, settlement_result, blocked_reason)
                   VALUES(?,?,?,?,?,?,?,'overhead',?,?,?,?,?,?,?,?,'held','confirmed',NULL,NULL,NULL,NULL)`,
                )
                .run(
                  accountReservationId,
                  operationId,
                  input.project_id,
                  input.run_id,
                  args.review_id,
                  accountGroupId,
                  resourceScopeId,
                  evidenceRef,
                  capacityBasis,
                  requestBody,
                  admissionBody,
                  approvalBody,
                  holdBody,
                  amountsBody,
                  resourceRecordsBody,
                );
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            atomic(input.project_db, () => {
              input.project_db
                .prepare("UPDATE budget_reservations SET status='released', blocked_reason=? WHERE reservation_id=? AND status='held'")
                .run(`account_reservation_failed:${msg}`, reservationId);
            });
            return { ok: false, reason: `account_reservation_failed:${msg}` };
          }
        }

        // Window 1 (Reserved, NOT yet sent): persist durable `review_outbox(delivery='dispatchable')`
        // so startup reconciliation can strictly distinguish unsent vs in-flight vs acknowledged reviews!
        insertReviewOutbox(reservationId, accountReservationId);

        return { ok: true, reservation_id: reservationId, account_reservation_id: accountReservationId };
      });
    },
    async markSending(args) {
      await withControlPlaneWriteLockAsync(input.control_root, async () => {
        if (!tableExists(input.project_db, 'review_outbox')) return;
        atomic(input.project_db, () => {
          input.project_db
            .prepare("UPDATE review_outbox SET delivery='sending', updated_at=? WHERE review_id=? AND delivery='dispatchable'")
            .run(new Date().toISOString(), args.review_id);
        });
      });
    },
    async markAcknowledged(args) {
      const respJson = JSON.stringify({
        outcome: args.outcome,
        duration_ms: args.duration_ms,
        usage: args.usage ?? null,
        summary: args.summary ?? null,
        fault_classification: args.fault_classification ?? null,
        findings: Array.isArray(args.findings) ? args.findings : [],
        localized: args.localized ?? null,
        raw_output_excerpt: args.raw_output_excerpt ?? null,
        observed_cli_version: args.observed_cli_version ?? null,
        native_session_id: args.native_session_id ?? null,
        native_turn_id: args.native_turn_id ?? null,
        isolation_evidence: args.isolation_evidence ?? null,
        adapter_evidence_declaration: args.adapter_evidence_declaration ?? null,
      });
      await withControlPlaneWriteLockAsync(input.control_root, async () => {
        if (!tableExists(input.project_db, 'review_outbox')) return;
        atomic(input.project_db, () => {
          input.project_db
            .prepare("UPDATE review_outbox SET delivery='acknowledged', response_json=?, updated_at=? WHERE review_id=? AND delivery IN ('sending','unknown_delivery')")
            .run(respJson, new Date().toISOString(), args.review_id);
        });
      });
    },
    async settle(args) {
      const reviewSessionRef = reviewSessionByReviewId.get(args.review_id) ?? randomUUID();
      reviewSessionByReviewId.delete(args.review_id);
      const implSessRow = tableExists(input.project_db, 'attempts')
        ? (input.project_db
            .prepare('SELECT execution_session_ref FROM attempts WHERE attempt_id=? LIMIT 1')
            .get(args.implementer_attempt_id) as { execution_session_ref: string } | undefined)
        : undefined;
      const workerStatus: WorkerResult['status'] | 'error' =
        args.outcome === 'passed' || args.outcome === 'changes_required' || args.outcome === 'insufficient_evidence'
          ? 'completed'
          : args.outcome === 'timed_out'
            ? 'timed_out'
            : args.outcome === 'error'
              ? 'error'
              : 'failed';
      const verdictJson = JSON.stringify({
        outcome: args.outcome,
        fault_classification: args.fault_classification ?? (args.outcome === 'passed' ? 'none' : 'execution_fault'),
        summary: args.summary ?? null,
        findings: Array.isArray(args.findings) ? args.findings : [],
        localized: args.localized ?? null,
        raw_output_excerpt: args.raw_output_excerpt ?? null,
        observed_cli_version: args.observed_cli_version ?? null,
        usage: args.usage ?? null,
        duration_ms: args.duration_ms,
        native_session_id: args.native_session_id ?? null,
        native_turn_id: args.native_turn_id ?? null,
        isolation_evidence: args.isolation_evidence ?? null,
        adapter_evidence_declaration: args.adapter_evidence_declaration ?? null,
      });
      // C1-RECOVERY-COMMIT: Serialize table assurance + project ledger settlement + durable `review_receipts`
      // insert (WITH full verdict_json!) + `review_outbox` retirement under the shared FIFO async write lock!
      await withControlPlaneWriteLockAsync(input.control_root, async () => {
        ensureReviewDurabilityTables(input.project_db);
        const hasRevOutbox = tableExists(input.project_db, 'review_outbox');
        await settleAttemptLedgerAsync({
          project_db: input.project_db,
          control_db: input.control_db ?? null,
          control_root: input.control_root ?? null,
          project_id: input.project_id,
          run_id: input.run_id,
          step_id: `${args.step_id}:${args.stage}`,
          attempt_id: args.review_id,
          session_ref: reviewSessionRef,
          adapter_id: args.reviewer_adapter_id,
          model: resolveStageReviewModel(args.stage, args.reviewer_adapter_id),
          worker_status: workerStatus,
          duration_ms: args.duration_ms,
          native_session_id: args.native_session_id ?? null,
          native_turn_id: args.native_turn_id ?? null,
          usage: args.usage,
          exit_code: workerStatus === 'completed' ? 0 : 1,
          predecessor_attempt_id: args.implementer_attempt_id,
          extra_evidence: args.isolation_evidence ?? null,
          after_project_settlement_in_tx: () => {
            recordReviewReceiptInTx(input.project_db, {
              review_id: args.review_id,
              project_id: input.project_id,
              run_id: input.run_id,
              card_id: input.card_id,
              step_id: args.step_id,
              implementer_attempt_id: args.implementer_attempt_id,
              implementer_session_ref: implSessRow?.execution_session_ref ?? null,
              candidate_digest: args.candidate_digest,
              stage: args.stage,
              reviewer_adapter_id: args.reviewer_adapter_id,
              reviewer_session_ref: reviewSessionRef,
              outcome: args.outcome,
              summary: args.summary,
              verdict_json: verdictJson,
            });
            if (hasRevOutbox) {
              input.project_db
                .prepare("UPDATE review_outbox SET delivery='retired', updated_at=? WHERE review_id=?")
                .run(new Date().toISOString(), args.review_id);
            }
          },
        });
      });
    },
  });

  const recordCloseoutBusinessReview = async (
    attemptId: string,
    candidateDigest: string,
    verification: VerificationOutcome,
  ): Promise<void> => {
    const hasCloseoutFacts = Boolean(
      input.project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_closeout_facts'").get(),
    );
    if (!hasCloseoutFacts) return;
    const ri = input.project_db
      .prepare('SELECT project_id, milestone_id FROM run_identities WHERE run_id=?')
      .get(input.run_id) as { project_id: string; milestone_id: string } | undefined;
    const ranReview =
      verification.internal_review.calls > 0 || verification.external_review.calls > 0;
    if (!ri || !ranReview) return;
    const reviewPassed =
      (verification.internal_review.status === 'passed' || verification.internal_review.status === 'skipped') &&
      (verification.external_review.status === 'passed' || verification.external_review.status === 'skipped') &&
      verification.passed;
    await withControlPlaneWriteLockAsync(input.control_root, async () => {
      recordCloseoutFact({
        project_db: input.project_db,
        run_id: input.run_id,
        project_id: ri.project_id,
        milestone_id: ri.milestone_id,
        fact_kind: 'business_review',
        outcome: reviewPassed ? 'passed' : 'failed',
        summary: reviewPassed
          ? `Independent review passed for card ${input.card_id} (${candidateDigest.slice(0, 19)})`
          : `Independent review rejected card ${input.card_id}: ${verification.failure_summary ?? 'changes_required'}`,
        evidence: {
          card_id: input.card_id,
          step_id: input.step_id,
          attempt_id: attemptId,
          candidate_digest: candidateDigest,
          verification_id: verification.verification_id,
          internal_review_id: verification.internal_review.separate_context_id,
          internal_reviewer_adapter_id: verification.internal_review.reviewer_adapter_id,
          internal_status: verification.internal_review.status,
          external_review_id: verification.external_review.separate_context_id,
          external_reviewer_adapter_id: verification.external_review.reviewer_adapter_id,
          external_status: verification.external_review.status,
        },
      });
    });
  };

  const retireFailedAttempt = async (
    attemptId: string,
    stepLifecycle: 'ready' | 'blocked' | 'failed',
    disposition: string,
  ): Promise<void> => {
    const now = new Date().toISOString();
    await withControlPlaneWriteLockAsync(input.control_root, async () => {
      atomic(input.project_db, () => {
        input.project_db.prepare("UPDATE attempts SET status='retired' WHERE attempt_id=? AND status IN ('prepared','active')").run(attemptId);
        input.project_db
          .prepare("UPDATE outbox SET delivery='retired', wait_reason=?, updated_at=? WHERE attempt_id=? AND delivery <> 'retired'")
          .run(disposition, now, attemptId);
        input.project_db
          .prepare('UPDATE steps SET lifecycle=?, active_attempt_id=NULL, disposition=? WHERE run_id=? AND node_id=? AND active_attempt_id=?')
          .run(stepLifecycle, disposition, input.run_id, input.step_id, attemptId);
      });
    });
  };

    const isReadMode = input.step_mode === 'read';
    const maxReviewerRetries = input.max_reviewer_retries ?? 2;

    const extractBudgetDenialReason = (v: VerificationOutcome): string | null => {
      for (const stage of [v.internal_review, v.external_review]) {
        if (
          typeof stage.reason === 'string' &&
          (stage.reason.startsWith('budget_limit_reached') || stage.reason.startsWith('overhead_budget_limit_reached'))
        ) {
          return stage.reason;
        }
      }
      return null;
    };

    const completeReadOnlyAttempt = async (attemptId: string): Promise<void> => {
      const completedAt = new Date().toISOString();
      await withControlPlaneWriteLockAsync(input.control_root, async () => {
        atomic(input.project_db, () => {
          input.project_db
            .prepare("UPDATE attempts SET status='completed' WHERE attempt_id=? AND status IN ('prepared','active')")
            .run(attemptId);
          input.project_db
            .prepare("UPDATE steps SET lifecycle='completed', active_attempt_id=NULL, disposition='read_step_completed' WHERE run_id=? AND node_id=? AND active_attempt_id=?")
            .run(input.run_id, input.step_id, attemptId);
          // Record durable completion checkpoint (NO promotion checkpoint for read-only steps!)
          const hasCheckpoints = Boolean(
            input.project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='step_checkpoints'").get(),
          );
          if (hasCheckpoints) {
            input.project_db
              .prepare(
                `INSERT OR REPLACE INTO step_checkpoints(run_id, node_id, kind, attempt_id, receipt_id, recorded_at)
                 VALUES(?,?,'completion',?,?,?)`,
              )
              .run(input.run_id, input.step_id, attemptId, `read-completion:${attemptId}`, completedAt);
          }
          // Strictly check BOTH completion dependencies AND required promotion checkpoints!
          evaluatePendingStepPreconditionsInTx(input.project_db, input.run_id);
        });
      });
    };
  return {
    buildReviewLedgerHooks,
    recordCloseoutBusinessReview,
    retireFailedAttempt,
    extractBudgetDenialReason,
    completeReadOnlyAttempt,
  };
}
