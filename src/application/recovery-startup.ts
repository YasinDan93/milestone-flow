import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type Database from 'better-sqlite3';
import {
  codexQualificationReceiptPath,
  probeCodexBehavioralCapabilities,
  readBoundCodexBehaviorReceipt,
  readQualificationRunReceipt,
  type CodexBehaviorReceipt,
} from '../adapters/codex/codex-worker-receipts.ts';
import {
  agyReceiptFilePath,
  probeAgyBehavioralCapabilities,
  readAgyQualificationRunReceipt,
  readBoundAgyBehaviorReceipt,
  type AgyBehaviorReceipt,
} from '../adapters/antigravity/agy-receipts.ts';
import type { WorkerObservation, WorkerTarget } from '../domain/ports.ts';
import { canonicalDigest } from '../protocol/canonical-json.ts';
import { ProtocolError } from '../protocol/errors.ts';
import { atomic } from '../storage/project-store.ts';
import {
  ensureReviewDurabilityTables,
  recordReviewReceiptInTx,
} from './closeout.ts';
import { consumeTerminationObligations, type TerminationConsumptionResult } from './control.ts';
import {
  inspectProcessBirth,
  isPersistedOwnerPotentiallyAlive,
  isValidPersistedProcessIdentity,
  type PersistedProcessIdentity,
} from './process-identity.ts';
import { evaluatePendingStepPreconditionsInTx, recoverPendingPromotions } from './promotion.ts';
import { withControlPlaneWriteLockAsync } from './write-coordinator.ts';

import {
  inferInterruptedAttemptExternalEffect,
  recomputeStepLifecycleAfterUnblockInTx,
  recordExternalEffectObligationInTx,
  recordInterruptedWriteObligationsInTx,
  resolveAttemptWriteTargetsInTx,
  resumeExpiredAccountWindows,
  stepHasLiveAttempt,
  type StartupReconciliationReport,
} from './recovery-obligations.ts';
import { reconcileOrphanedBudgetHolds } from './recovery-holds.ts';

export async function reconcileOnStartup(input: {
  project_db: Database.Database;
  run_id: string;
  formal_root: string;
  control_root?: string | null;
  now_iso?: string;
  queryWorker?: (target: WorkerTarget) => Promise<WorkerObservation>;
  hasExternalEffect?: (attemptId: string) => boolean;
}): Promise<StartupReconciliationReport> {
  const promoRes = await withControlPlaneWriteLockAsync(input.control_root, async () =>
    recoverPendingPromotions(input.project_db, input.run_id, input.formal_root),
  );
  const now = input.now_iso ?? new Date().toISOString();

  // Reconcile uncertain/in-flight outbox entries without blind re-invocation!
  const inFlight = input.project_db
    .prepare(
      `SELECT o.attempt_id, o.delivery, o.guard_evidence, o.native_session_id, o.native_turn_id, o.native_request_id,
              a.step_id, a.execution_session_ref
       FROM outbox o
       JOIN attempts a ON a.attempt_id = o.attempt_id
       WHERE o.run_id = ? AND o.delivery IN ('sending','unknown_delivery')`,
    )
    .all(input.run_id) as {
      attempt_id: string;
      delivery: string;
      guard_evidence: string | null;
      native_session_id: string | null;
      native_turn_id: string | null;
      native_request_id: string | null;
      step_id: string;
      execution_session_ref: string;
    }[];

  const hasEffectRisk = (row: { attempt_id: string; step_id: string; guard_evidence: string | null }): boolean =>
    input.hasExternalEffect
      ? Boolean(input.hasExternalEffect(row.attempt_id))
      : inferInterruptedAttemptExternalEffect(
          input.project_db,
          input.run_id,
          row.attempt_id,
          row.step_id,
          row.guard_evidence,
        );

  const outboxResolved: string[] = [];
  const outboxUnknownHeld: string[] = [];
  const unresolvedEffectIds: string[] = [];

  for (const row of inFlight) {
    if (row.delivery === 'sending') {
      await withControlPlaneWriteLockAsync(input.control_root, async () => {
        atomic(input.project_db, () => {
          input.project_db
            .prepare("UPDATE outbox SET delivery='unknown_delivery', wait_reason='reconciling_after_restart', updated_at=? WHERE attempt_id=? AND delivery='sending'")
            .run(now, row.attempt_id);
        });
      });
    }

    let obs: WorkerObservation | null = null;
    if (input.queryWorker) {
      try {
        obs = await input.queryWorker({
          attempt_id: row.attempt_id,
          execution_session_ref: row.execution_session_ref,
          native_session_id: row.native_session_id,
          native_turn_id: row.native_turn_id,
          native_request_id: row.native_request_id,
        });
      } catch {
        obs = null;
      }
    }

    const nativeIdsConsistent =
      obs !== null &&
      (row.native_session_id === null || obs.target.native_session_id === null || row.native_session_id === obs.target.native_session_id) &&
      (row.native_turn_id === null || obs.target.native_turn_id === null || row.native_turn_id === obs.target.native_turn_id) &&
      (row.native_request_id === null || obs.target.native_request_id === null || row.native_request_id === obs.target.native_request_id);

    const correlated =
      obs !== null &&
      nativeIdsConsistent &&
      obs.target.attempt_id === row.attempt_id &&
      obs.target.execution_session_ref === row.execution_session_ref;

    if (correlated && (obs!.state === 'completed' || obs!.state === 'running') && (obs!.target.native_turn_id || obs!.target.native_request_id)) {
      const won = await withControlPlaneWriteLockAsync(input.control_root, async () =>
        atomic(input.project_db, () => {
          const up = input.project_db
            .prepare(
              `UPDATE outbox SET delivery='acknowledged', wait_reason=NULL,
                 native_session_id=COALESCE(native_session_id, ?),
                 native_turn_id=COALESCE(native_turn_id, ?),
                 native_request_id=COALESCE(native_request_id, ?),
                 updated_at=?
               WHERE attempt_id=? AND delivery='unknown_delivery'`,
            )
            .run(obs!.target.native_session_id, obs!.target.native_turn_id, obs!.target.native_request_id, now, row.attempt_id);
          return up.changes === 1;
        }),
      );
      if (won) outboxResolved.push(row.attempt_id);
    } else if (correlated && (obs!.state === 'failed' || obs!.state === 'cancelled')) {
      const sideEffectRisk = hasEffectRisk(row);
      const won = await withControlPlaneWriteLockAsync(input.control_root, async () =>
        atomic(input.project_db, () => {
          // Condition ALL related state changes on winning CAS against `delivery = 'unknown_delivery'`!
          const up = input.project_db
            .prepare("UPDATE outbox SET delivery='retired', wait_reason=?, updated_at=? WHERE attempt_id=? AND delivery='unknown_delivery'")
            .run(`reconciled_${obs!.state}`, now, row.attempt_id);
          if (up.changes !== 1) return false;
          input.project_db.prepare("UPDATE attempts SET status='failed' WHERE attempt_id=? AND status IN ('prepared','active')").run(row.attempt_id);
          if (sideEffectRisk) {
            const obIds = recordInterruptedWriteObligationsInTx(input.project_db, {
              run_id: input.run_id,
              attempt_id: row.attempt_id,
              step_id: row.step_id,
              fallback_target_key: `attempt:${row.attempt_id}:failed_with_side_effect`,
              reason: `reconciled_${obs!.state}_with_possible_side_effect`,
            });
            unresolvedEffectIds.push(...obIds);
          } else {
            recomputeStepLifecycleAfterUnblockInTx(input.project_db, input.run_id, row.step_id, `reconciled_${obs!.state}`);
          }
          return true;
        }),
      );
      if (won) outboxResolved.push(row.attempt_id);
    } else {
      outboxUnknownHeld.push(row.attempt_id);
      if (hasEffectRisk(row)) {
        await withControlPlaneWriteLockAsync(input.control_root, async () => {
          atomic(input.project_db, () => {
            const obIds = recordInterruptedWriteObligationsInTx(input.project_db, {
              run_id: input.run_id,
              attempt_id: row.attempt_id,
              step_id: row.step_id,
              fallback_target_key: `attempt:${row.attempt_id}:unknown_delivery`,
              reason: 'unknown_delivery_at_startup_reconciliation',
            });
            unresolvedEffectIds.push(...obIds);
          });
        });
      }
    }
  }

  // Reopen writer-fenced discarded attempts, resume expired account windows, and re-evaluate step preconditions
  // inside ONE fast shared write lock!
  const { discardedReopened, winRes } = await withControlPlaneWriteLockAsync(input.control_root, async () => {
    const fencedRows = input.project_db
      .prepare(
        `SELECT a.attempt_id, a.step_id
         FROM attempts a
         JOIN usage_classifications c ON c.attempt_id = a.attempt_id AND c.writer_fenced = 1
         JOIN steps s ON s.run_id = a.run_id AND s.node_id = a.step_id
         WHERE a.run_id = ? AND s.active_attempt_id = a.attempt_id`,
      )
      .all(input.run_id) as { attempt_id: string; step_id: string }[];

    const reopenedList: string[] = [];
    for (const row of fencedRows) {
      let reopened = false;
      atomic(input.project_db, () => {
        input.project_db.prepare("UPDATE attempts SET status='discarded' WHERE attempt_id=?").run(row.attempt_id);
        input.project_db.prepare("UPDATE outbox SET delivery='retired', wait_reason='reconciled_discard', updated_at=? WHERE attempt_id=?").run(now, row.attempt_id);
        const res = recomputeStepLifecycleAfterUnblockInTx(input.project_db, input.run_id, row.step_id, 'discarded_replay_ready');
        reopened = res.unblocked;
      });
      if (reopened) reopenedList.push(row.step_id);
    }

    const resumed = resumeExpiredAccountWindows({ project_db: input.project_db, run_id: input.run_id, now_iso: now });

    // Re-check pending AND unclaimed-ready steps (plus backfill durable completion checkpoints for historical
    // completed read-only steps) immediately during startup reconciliation so upgraded runs never claim
    // a step with missing required promotions (B1)!
    atomic(input.project_db, () => {
      evaluatePendingStepPreconditionsInTx(input.project_db, input.run_id);
    });
    return { discardedReopened: reopenedList, winRes: resumed };
  });

  return {
    run_id: input.run_id,
    promotions_completed: promoRes.completed_ids,
    promotions_conflicted: promoRes.conflicted_ids,
    promotions_rolled_back: promoRes.rolled_back_ids,
    outbox_resolved: outboxResolved,
    outbox_unknown_held: outboxUnknownHeld,
    unresolved_effect_obligations: unresolvedEffectIds,
    discarded_reopened_steps: discardedReopened,
    windows_resumed: winRes.resumed_steps,
  };
}

/** Reconcile ALL cross-DB reservation/settlement gaps between `project_db.budget_reservations`
 * and `control_db.account_reservations` (Item 04):
 * 1. Reserve gap (`project=held`, missing in `control_db`, no active outbox) -> release `project_db`.
 * 2. Settlement/release gap (`project=settled|released`, paired `control_db=held`) -> propagate exact
 *    terminal `status`, `phase`, `settlement_body`, `settlement_result`, `blocked_reason` to `control_db`.
 * 3. Reverse orphan (`control_db=held` for this project, missing in `project_db` & no active outbox) -> release `control_db`.
 * 4. Pre-send crash gap (when `is_startup: true` or `current_instance_id` differs from `owner_instance_id`):
 *    both DBs `held` for a `normal` attempt that NEVER created an `outbox` row (crash between reserve & send)
 *    -> release BOTH DBs cleanly so quota is never permanently leaked and the step can retry! */

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === 'EPERM';
  }
}

function isQualificationOwnerAlive(
  op: {
    owner_instance_id: string | null;
    owner_pid: number | null;
    owner_process_identity_json: string | null;
    heartbeat_at: string | null;
  },
  input: {
    control_root?: string | null;
    current_instance_id?: string | null;
    is_startup?: boolean;
    is_instance_alive?: (owner: {
      owner_instance_id: string | null;
      owner_pid: number | null;
      owner_process_identity: PersistedProcessIdentity | null;
      heartbeat_at: string | null;
    }) => boolean;
  },
): boolean {
  let savedIdentity: PersistedProcessIdentity | null = null;
  if (op.owner_process_identity_json) {
    try {
      const parsed = JSON.parse(op.owner_process_identity_json);
      if (isValidPersistedProcessIdentity(parsed)) {
        savedIdentity = parsed;
      }
    } catch { /* ignore malformed identity */ }
  }

  if (input.is_instance_alive) {
    return input.is_instance_alive({
      owner_instance_id: op.owner_instance_id,
      owner_pid: op.owner_pid,
      owner_process_identity: savedIdentity,
      heartbeat_at: op.heartbeat_at,
    });
  }

  if (!input.is_startup && input.current_instance_id && op.owner_instance_id === input.current_instance_id) {
    return true;
  }

  if (savedIdentity) {
    const obs = inspectProcessBirth(savedIdentity.pid, input.control_root);
    if (obs.identity) {
      return isPersistedOwnerPotentiallyAlive(obs.identity, savedIdentity);
    }
    if (obs.absent) {
      return false;
    }
    // Fail-closed when birth inspection is unavailable (e.g., restricted sandbox): probe PID liveness directly.
    return isPidAlive(savedIdentity.pid);
  }

  if (typeof op.owner_pid === 'number' && Number.isSafeInteger(op.owner_pid) && op.owner_pid > 1) {
    return isPidAlive(op.owner_pid);
  }

  return false;
}

export interface ReconcileQualificationOperationsInput {
  project_db: Database.Database;
  control_db?: Database.Database | null;
  control_root?: string | null;
  current_instance_id?: string | null;
  is_startup?: boolean;
  active_keys?: ReadonlySet<string>;
  is_instance_alive?: (owner: {
    owner_instance_id: string | null;
    owner_pid: number | null;
    owner_process_identity: PersistedProcessIdentity | null;
    heartbeat_at: string | null;
  }) => boolean;
}

interface CodexQualRow {
  project_id: string;
  approval_id: string;
  request_digest: string;
  qualification_run_id: string;
  owner_instance_id: string | null;
  owner_pid: number | null;
  owner_process_identity_json: string | null;
  heartbeat_at: string | null;
}

interface AdapterQualRow extends CodexQualRow {
  adapter_id: string;
}

interface PreparedCodexQualCandidate {
  kind: 'codex';
  op: CodexQualRow;
  matchedReceipt: CodexBehaviorReceipt | null;
  matchedReceiptPath: string | null;
  probe: ReturnType<typeof probeCodexBehavioralCapabilities> | null;
}

interface PreparedAdapterQualCandidate {
  kind: 'adapter';
  op: AdapterQualRow;
  matchedReceipt: AgyBehaviorReceipt | null;
  matchedReceiptPath: string | null;
  probe: ReturnType<typeof probeAgyBehavioralCapabilities> | null;
}

type PreparedQualCandidate = PreparedCodexQualCandidate | PreparedAdapterQualCandidate;

/** Phase 1 (lock-free, read-only DB + disk + external CLI version/help probes):
 * Identify dead/interrupted qualification operations, locate matching receipts on disk, and execute any
 * CLI capability probes strictly OUTSIDE the control-plane SQLite write lock so slow probes NEVER stall
 * concurrent writers! */
function prepareQualificationReconciliationCandidates(
  input: ReconcileQualificationOperationsInput,
): {
  hasRuns: boolean;
  hasBud: boolean;
  hasAcct: boolean;
  candidates: PreparedQualCandidate[];
} {
  const hasQualOps = Boolean(
    input.project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='qualification_operations'").get(),
  );
  const hasAdapterQualOps = Boolean(
    input.project_db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='adapter_qualification_operations'")
      .get(),
  );
  if (!hasQualOps && !hasAdapterQualOps) {
    return { hasRuns: false, hasBud: false, hasAcct: false, candidates: [] };
  }

  const hasRuns = Boolean(input.project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runs'").get());
  const hasBud = Boolean(
    input.project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='budget_reservations'").get(),
  );
  const hasAcct = Boolean(
    input.control_db &&
      input.control_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='account_reservations'").get(),
  );
  const candidates: PreparedQualCandidate[] = [];

  const rows: CodexQualRow[] = hasQualOps
    ? (() => {
        const cols = new Set(
          (input.project_db.prepare('PRAGMA table_info(qualification_operations)').all() as Array<{ name: string }>).map(
            (c) => c.name,
          ),
        );
        const selectOwnerInst = cols.has('owner_instance_id') ? 'owner_instance_id' : 'NULL AS owner_instance_id';
        const selectOwnerPid = cols.has('owner_pid') ? 'owner_pid' : 'NULL AS owner_pid';
        const selectOwnerBirth = cols.has('owner_process_identity_json')
          ? 'owner_process_identity_json'
          : 'NULL AS owner_process_identity_json';
        const selectHeartbeat = cols.has('heartbeat_at') ? 'heartbeat_at' : 'NULL AS heartbeat_at';
        return input.project_db
          .prepare(
            `SELECT project_id, approval_id, request_digest, qualification_run_id,
                    ${selectOwnerInst}, ${selectOwnerPid}, ${selectOwnerBirth}, ${selectHeartbeat}
             FROM qualification_operations
             WHERE status='running'`,
          )
          .all() as CodexQualRow[];
      })()
    : [];

  for (const op of rows) {
    const key = `${op.project_id}:${op.approval_id}`;
    if (input.active_keys?.has(key)) continue;
    // Family Q: verify owning instance/process is actually dead before touching a running qualification!
    if (isQualificationOwnerAlive(op, input)) {
      continue;
    }

    // Attempt to locate the durable bound qualification receipt on disk for this exact run!
    let matchedReceipt: CodexBehaviorReceipt | null = null;
    let matchedReceiptPath: string | null = null;

    if (input.control_root) {
      const byRun = readQualificationRunReceipt(input.control_root, op.qualification_run_id);
      if (byRun) {
        matchedReceipt = byRun.receipt;
        matchedReceiptPath = codexQualificationReceiptPath(input.control_root, byRun.receipt.executable_sha256);
      } else if (hasRuns) {
        const runRow = input.project_db
          .prepare('SELECT frozen_body FROM runs WHERE run_id=? LIMIT 1')
          .get(op.qualification_run_id) as { frozen_body: string } | undefined;
        if (runRow?.frozen_body) {
          try {
            const frozen = JSON.parse(runRow.frozen_body) as { executable?: string };
            if (typeof frozen.executable === 'string' && existsSync(frozen.executable)) {
              const exeSha = createHash('sha256').update(readFileSync(frozen.executable)).digest('hex');
              const byExe = readBoundCodexBehaviorReceipt(input.control_root, exeSha);
              if (byExe) {
                const runResIds = hasBud
                  ? new Set(
                      (
                        input.project_db
                          .prepare('SELECT reservation_id FROM budget_reservations WHERE run_id=?')
                          .all(op.qualification_run_id) as Array<{ reservation_id: string }>
                      ).map((r) => r.reservation_id),
                    )
                  : new Set<string>();
                const receiptMatchesRun =
                  byExe.qualification_run_id === op.qualification_run_id ||
                  (Array.isArray(byExe.metered_reservation_ids) &&
                    byExe.metered_reservation_ids.length > 0 &&
                    byExe.metered_reservation_ids.some((id) => runResIds.has(id)));
                if (receiptMatchesRun) {
                  matchedReceipt = byExe;
                  matchedReceiptPath = codexQualificationReceiptPath(input.control_root, exeSha);
                }
              }
            }
          } catch { /* ignore unreadable executable/frozen_body */ }
        }
      }
    }

    const probe = matchedReceipt
      ? probeCodexBehavioralCapabilities(matchedReceipt.executable_path, process.env, {
          behaviorReceipt: matchedReceipt,
          qualificationRoot: input.control_root ?? null,
          skipCache: true,
        })
      : null;

    candidates.push({
      kind: 'codex',
      op,
      matchedReceipt,
      matchedReceiptPath,
      probe,
    });
  }

  // Strictly isolated reconciliation for adapter_qualification_operations (e.g. `agy-cli`):
  // NEVER reads Codex `qualification-receipts/` or Codex `qualification_operations`.
  if (hasAdapterQualOps) {
    const adapterRows = input.project_db
      .prepare(
        `SELECT project_id, adapter_id, approval_id, request_digest, qualification_run_id,
                owner_instance_id, owner_pid, owner_process_identity_json, heartbeat_at
         FROM adapter_qualification_operations
         WHERE status='running'`,
      )
      .all() as AdapterQualRow[];

    for (const op of adapterRows) {
      const key = `${op.project_id}:${op.adapter_id}:${op.approval_id}`;
      if (input.active_keys?.has(key)) continue;
      if (isQualificationOwnerAlive(op, input)) continue;

      let matchedReceipt: AgyBehaviorReceipt | null = null;
      let matchedReceiptPath: string | null = null;

      if (op.adapter_id === 'agy-cli' && input.control_root) {
        const byRun = readAgyQualificationRunReceipt(input.control_root, op.qualification_run_id);
        if (byRun) {
          matchedReceipt = byRun.receipt;
          matchedReceiptPath = agyReceiptFilePath(input.control_root, byRun.receipt.executable_sha256);
        } else if (hasRuns) {
          const runRow = input.project_db
            .prepare('SELECT frozen_body FROM runs WHERE run_id=? LIMIT 1')
            .get(op.qualification_run_id) as { frozen_body: string } | undefined;
          if (runRow?.frozen_body) {
            try {
              const frozen = JSON.parse(runRow.frozen_body) as { executable?: string; adapter_id?: string };
              if (frozen.adapter_id === 'agy-cli' && typeof frozen.executable === 'string' && existsSync(frozen.executable)) {
                const exeSha = createHash('sha256').update(readFileSync(frozen.executable)).digest('hex');
                const byExe = readBoundAgyBehaviorReceipt(input.control_root, exeSha)?.receipt ?? null;
                if (byExe) {
                  const runResIds = hasBud
                    ? new Set(
                        (
                          input.project_db
                            .prepare('SELECT reservation_id FROM budget_reservations WHERE run_id=?')
                            .all(op.qualification_run_id) as Array<{ reservation_id: string }>
                        ).map((r) => r.reservation_id),
                      )
                    : new Set<string>();
                  const receiptMatchesRun =
                    byExe.qualification_run_id === op.qualification_run_id ||
                    (Array.isArray(byExe.metered_reservation_ids) &&
                      byExe.metered_reservation_ids.length > 0 &&
                      byExe.metered_reservation_ids.some((id) => runResIds.has(id)));
                  if (receiptMatchesRun) {
                    matchedReceipt = byExe;
                    matchedReceiptPath = agyReceiptFilePath(input.control_root, exeSha);
                  }
                }
              }
            } catch { /* ignore unreadable executable/frozen_body */ }
          }
        }
      }

      const probe = matchedReceipt
        ? probeAgyBehavioralCapabilities(matchedReceipt.executable_path, process.env, {
            behaviorReceipt: matchedReceipt,
            qualificationRoot: input.control_root ?? null,
            expectedModel: matchedReceipt.model,
          })
        : null;

      candidates.push({
        kind: 'adapter',
        op,
        matchedReceipt,
        matchedReceiptPath,
        probe,
      });
    }
  }

  return { hasRuns, hasBud, hasAcct, candidates };
}

/** Pure DB-field equality check used in Phase 2 inside `withControlPlaneWriteLockAsync`:
 * NEVER spawns `attempt-supervisor --inspect` or `ps` while holding the write lock!
 * Because Phase 1 already verified owner death OUTSIDE the write lock for `observed`,
 * Phase 2 only checks whether the persisted owner metadata remained identical (and is not
 * now owned by the active current instance). Any drift skips committing this candidate. */
function hasPersistedQualificationOwnerChanged(
  live: {
    owner_instance_id: string | null;
    owner_pid: number | null;
    owner_process_identity_json: string | null;
    heartbeat_at: string | null;
  },
  observed: {
    owner_instance_id: string | null;
    owner_pid: number | null;
    owner_process_identity_json: string | null;
    heartbeat_at: string | null;
  },
  input: Pick<ReconcileQualificationOperationsInput, 'current_instance_id' | 'is_startup'>,
): boolean {
  if (
    !input.is_startup &&
    input.current_instance_id &&
    live.owner_instance_id === input.current_instance_id
  ) {
    return true;
  }
  return (
    (live.owner_instance_id ?? null) !== (observed.owner_instance_id ?? null) ||
    (live.owner_pid ?? null) !== (observed.owner_pid ?? null) ||
    (live.owner_process_identity_json ?? null) !== (observed.owner_process_identity_json ?? null) ||
    (live.heartbeat_at ?? null) !== (observed.heartbeat_at ?? null)
  );
}

/** Phase 2 (fast DB-only commit, executed inside `withControlPlaneWriteLockAsync` by async callers):
 * Strictly re-verifies that each target row is STILL `status='running'` with the EXACT SAME
 * `qualification_run_id`, `request_digest`, and persisted owner fields (`owner_instance_id`,
 * `owner_pid`, `owner_process_identity_json`, `heartbeat_at`), without spawning ANY external
 * process-inspection subprocesses inside the write lock! */
function commitQualificationReconciliationCandidates(
  input: ReconcileQualificationOperationsInput,
  prepared: ReturnType<typeof prepareQualificationReconciliationCandidates>,
): string[] {
  const { hasRuns, hasBud, hasAcct, candidates } = prepared;
  if (candidates.length === 0) return [];
  const reconciled: string[] = [];

  for (const cand of candidates) {
    const now = new Date().toISOString();
    if (cand.kind === 'codex') {
      const { op, matchedReceipt, matchedReceiptPath, probe } = cand;
      const key = `${op.project_id}:${op.approval_id}`;
      if (input.active_keys?.has(key)) continue;

      const codexCols = new Set(
        (input.project_db.prepare('PRAGMA table_info(qualification_operations)').all() as Array<{ name: string }>).map(
          (c) => c.name,
        ),
      );
      const selectOwnerInst = codexCols.has('owner_instance_id') ? 'owner_instance_id' : 'NULL AS owner_instance_id';
      const selectOwnerPid = codexCols.has('owner_pid') ? 'owner_pid' : 'NULL AS owner_pid';
      const selectOwnerBirth = codexCols.has('owner_process_identity_json')
        ? 'owner_process_identity_json'
        : 'NULL AS owner_process_identity_json';
      const selectHeartbeat = codexCols.has('heartbeat_at') ? 'heartbeat_at' : 'NULL AS heartbeat_at';

      const committed = atomic(input.project_db, () => {
        const live = input.project_db
          .prepare(
            `SELECT status, request_digest, qualification_run_id,
                    ${selectOwnerInst}, ${selectOwnerPid}, ${selectOwnerBirth}, ${selectHeartbeat}
             FROM qualification_operations
             WHERE project_id=? AND approval_id=? LIMIT 1`,
          )
          .get(op.project_id, op.approval_id) as
          | {
              status: string;
              request_digest: string;
              qualification_run_id: string;
              owner_instance_id: string | null;
              owner_pid: number | null;
              owner_process_identity_json: string | null;
              heartbeat_at: string | null;
            }
          | undefined;
        if (
          !live ||
          live.status !== 'running' ||
          live.qualification_run_id !== op.qualification_run_id ||
          live.request_digest !== op.request_digest ||
          hasPersistedQualificationOwnerChanged(live, op, input)
        ) {
          return false;
        }

        const settledCalls = hasBud
          ? (
              input.project_db
                .prepare("SELECT COUNT(*) AS cnt FROM budget_reservations WHERE run_id=? AND status='settled'")
                .get(op.qualification_run_id) as { cnt: number }
            ).cnt
          : 0;

        if (matchedReceipt) {
          const payload = {
            qualification_run_id: op.qualification_run_id,
            approval_id: op.approval_id,
            metered_calls: matchedReceipt.metered_reservation_ids?.length || settledCalls,
            receipt_path: matchedReceiptPath,
            receipt: matchedReceipt,
            probe,
            replayed: false,
          };
          const up = input.project_db
            .prepare(
              `UPDATE qualification_operations
               SET status='completed', response_json=?, updated_at=?
               WHERE project_id=? AND approval_id=? AND qualification_run_id=? AND request_digest=? AND status='running'`,
            )
            .run(JSON.stringify(payload), now, op.project_id, op.approval_id, op.qualification_run_id, op.request_digest);
          if (up.changes !== 1) return false;
          if (hasBud) {
            input.project_db
              .prepare(
                "UPDATE budget_reservations SET status='released', blocked_reason='qualification_completed_straggler_released' WHERE run_id=? AND status='held'",
              )
              .run(op.qualification_run_id);
          }
          if (hasRuns) {
            input.project_db
              .prepare("UPDATE runs SET intent='completed', wait_reason=NULL WHERE run_id=?")
              .run(op.qualification_run_id);
          }
          return true;
        }

        const releaseReason = 'qualification_interrupted_on_restart';
        if (hasBud) {
          input.project_db
            .prepare("UPDATE budget_reservations SET status='released', blocked_reason=? WHERE run_id=? AND status='held'")
            .run(releaseReason, op.qualification_run_id);
        }
        const releasedCalls = hasBud
          ? (
              input.project_db
                .prepare("SELECT COUNT(*) AS cnt FROM budget_reservations WHERE run_id=? AND status='released'")
                .get(op.qualification_run_id) as { cnt: number }
            ).cnt
          : 0;
        const interruptedPayload = {
          qualification_run_id: op.qualification_run_id,
          approval_id: op.approval_id,
          status: 'interrupted',
          metered_calls: settledCalls,
          released_calls: releasedCalls,
          receipt_path: null,
          receipt: null,
          probe: null,
          recoverable_disposition:
            'previous_qualification_interrupted_before_receipt; original_charges_preserved; submit_new_approval_id_to_reverify',
          replayed: false,
        };
        const up = input.project_db
          .prepare(
            `UPDATE qualification_operations
             SET status='failed', response_json=?, updated_at=?
             WHERE project_id=? AND approval_id=? AND qualification_run_id=? AND request_digest=? AND status='running'`,
          )
          .run(JSON.stringify(interruptedPayload), now, op.project_id, op.approval_id, op.qualification_run_id, op.request_digest);
        if (up.changes !== 1) return false;
        if (hasRuns) {
          input.project_db
            .prepare("UPDATE runs SET intent='terminated', wait_reason=? WHERE run_id=?")
            .run(releaseReason, op.qualification_run_id);
        }
        return true;
      });

      if (!committed) continue;
      if (hasAcct && input.control_db) {
        const ctrlReason = matchedReceipt
          ? 'qualification_completed_straggler_released'
          : 'qualification_interrupted_on_restart';
        atomic(input.control_db, () => {
          input.control_db!
            .prepare("UPDATE account_reservations SET status='released', blocked_reason=? WHERE run_id=? AND status='held'")
            .run(ctrlReason, op.qualification_run_id);
        });
      }
      reconciled.push(op.approval_id);
    } else {
      const { op, matchedReceipt, matchedReceiptPath, probe } = cand;
      const key = `${op.project_id}:${op.adapter_id}:${op.approval_id}`;
      if (input.active_keys?.has(key)) continue;

      const committed = atomic(input.project_db, () => {
        const live = input.project_db
          .prepare(
            `SELECT status, request_digest, qualification_run_id,
                    owner_instance_id, owner_pid, owner_process_identity_json, heartbeat_at
             FROM adapter_qualification_operations
             WHERE project_id=? AND adapter_id=? AND approval_id=? LIMIT 1`,
          )
          .get(op.project_id, op.adapter_id, op.approval_id) as
          | {
              status: string;
              request_digest: string;
              qualification_run_id: string;
              owner_instance_id: string | null;
              owner_pid: number | null;
              owner_process_identity_json: string | null;
              heartbeat_at: string | null;
            }
          | undefined;
        if (
          !live ||
          live.status !== 'running' ||
          live.qualification_run_id !== op.qualification_run_id ||
          live.request_digest !== op.request_digest ||
          hasPersistedQualificationOwnerChanged(live, op, input)
        ) {
          return false;
        }

        const settledCalls = hasBud
          ? (
              input.project_db
                .prepare("SELECT COUNT(*) AS cnt FROM budget_reservations WHERE run_id=? AND status='settled'")
                .get(op.qualification_run_id) as { cnt: number }
            ).cnt
          : 0;

        if (matchedReceipt) {
          const payload = {
            adapter_id: op.adapter_id,
            qualification_run_id: op.qualification_run_id,
            approval_id: op.approval_id,
            metered_calls: matchedReceipt.model_starts_used || matchedReceipt.metered_reservation_ids.length || settledCalls,
            max_model_starts: matchedReceipt.max_model_starts,
            budget_exhausted: false,
            receipt_path: matchedReceiptPath,
            receipt: matchedReceipt,
            probe,
            replayed: false,
          };
          const up = input.project_db
            .prepare(
              `UPDATE adapter_qualification_operations
               SET status='completed', response_json=?, updated_at=?
               WHERE project_id=? AND adapter_id=? AND approval_id=? AND qualification_run_id=? AND request_digest=? AND status='running'`,
            )
            .run(
              JSON.stringify(payload),
              now,
              op.project_id,
              op.adapter_id,
              op.approval_id,
              op.qualification_run_id,
              op.request_digest,
            );
          if (up.changes !== 1) return false;
          if (hasBud) {
            input.project_db
              .prepare(
                "UPDATE budget_reservations SET status='released', blocked_reason='agy_qualification_completed_straggler_released' WHERE run_id=? AND status='held'",
              )
              .run(op.qualification_run_id);
          }
          if (hasRuns) {
            input.project_db
              .prepare("UPDATE runs SET intent='completed', wait_reason=NULL WHERE run_id=?")
              .run(op.qualification_run_id);
          }
          return true;
        }

        const releaseReason = 'agy_qualification_interrupted_on_restart';
        // Release accounting holds only: an interrupted run cannot prove that
        // the CLI did not start, so its project launch slot remains consumed.
        if (hasBud) {
          input.project_db
            .prepare("UPDATE budget_reservations SET status='released', blocked_reason=? WHERE run_id=? AND status='held'")
            .run(releaseReason, op.qualification_run_id);
        }
        const releasedCalls = hasBud
          ? (
              input.project_db
                .prepare("SELECT COUNT(*) AS cnt FROM budget_reservations WHERE run_id=? AND status='released'")
                .get(op.qualification_run_id) as { cnt: number }
            ).cnt
          : 0;
        const interruptedPayload = {
          adapter_id: op.adapter_id,
          qualification_run_id: op.qualification_run_id,
          approval_id: op.approval_id,
          status: 'interrupted',
          metered_calls: settledCalls,
          released_calls: releasedCalls,
          receipt_path: null,
          receipt: null,
          probe: null,
          recoverable_disposition:
            'previous_agy_qualification_interrupted_before_receipt; original_charges_preserved; submit_new_approval_id_to_reverify',
          replayed: false,
        };
        const up = input.project_db
          .prepare(
            `UPDATE adapter_qualification_operations
             SET status='failed', response_json=?, updated_at=?
             WHERE project_id=? AND adapter_id=? AND approval_id=? AND qualification_run_id=? AND request_digest=? AND status='running'`,
          )
          .run(
            JSON.stringify(interruptedPayload),
            now,
            op.project_id,
            op.adapter_id,
            op.approval_id,
            op.qualification_run_id,
            op.request_digest,
          );
        if (up.changes !== 1) return false;
        if (hasRuns) {
          input.project_db
            .prepare("UPDATE runs SET intent='terminated', wait_reason=? WHERE run_id=?")
            .run(releaseReason, op.qualification_run_id);
        }
        return true;
      });

      if (!committed) continue;
      if (hasAcct && input.control_db) {
        const ctrlReason = matchedReceipt
          ? 'agy_qualification_completed_straggler_released'
          : 'agy_qualification_interrupted_on_restart';
        atomic(input.control_db, () => {
          input.control_db!
            .prepare("UPDATE account_reservations SET status='released', blocked_reason=? WHERE run_id=? AND status='held'")
            .run(ctrlReason, op.qualification_run_id);
        });
      }
      reconciled.push(`${op.adapter_id}:${op.approval_id}`);
    }
  }

  return reconciled;
}

/** Synchronous qualification reconciler retained for synchronous unit tests.
 * Async server & startup paths MUST call `reconcileQualificationOperationsAsync` so CLI capability probes
 * run completely OUTSIDE `withControlPlaneWriteLockAsync`. */
export function reconcileQualificationOperations(input: ReconcileQualificationOperationsInput): string[] {
  const prepared = prepareQualificationReconciliationCandidates(input);
  return commitQualificationReconciliationCandidates(input, prepared);
}

/** Two-phase async qualification reconciler:
 * Phase 1 reads interrupted ops, observes owner liveness (`inspectProcessBirth`), matches receipts on disk,
 * and executes AGY/Codex CLI probes completely OUTSIDE any write lock;
 * Phase 2 acquires `withControlPlaneWriteLockAsync(control_root)` solely to re-verify exact row identity
 * (`qualification_run_id`, `request_digest`, `status='running'`) and persisted owner fields
 * (`owner_instance_id`, `owner_pid`, `owner_process_identity_json`, `heartbeat_at`) and commit DB updates
 * with ZERO subprocesses executed inside the write lock! */
export async function reconcileQualificationOperationsAsync(
  input: ReconcileQualificationOperationsInput & {
    commit_under_write_lock?: <T>(fn: () => Promise<T> | T) => Promise<T>;
  },
): Promise<string[]> {
  const prepared = prepareQualificationReconciliationCandidates(input);
  if (prepared.candidates.length === 0) return [];
  if (input.commit_under_write_lock) {
    return await input.commit_under_write_lock(async () =>
      commitQualificationReconciliationCandidates(input, prepared),
    );
  }
  return await withControlPlaneWriteLockAsync(input.control_root, async () =>
    commitQualificationReconciliationCandidates(input, prepared),
  );
}

/** Full project-level startup business reconciler invoked by the installed macOS service right AFTER
 * opening project databases: reconciles EVERY active/paused run (in-flight sends, interrupted promotions,
 * expired 5h account-window holds), releases any orphaned cross-DB holds, AND drains any pending termination
 * cancellation obligations! */
export async function reconcileProjectRunsOnStartup(input: {
  project_db: Database.Database;
  control_db?: Database.Database | null;
  control_root?: string | null;
  formal_root: string;
  now_iso?: string;
  queryWorker?: (target: WorkerTarget) => Promise<WorkerObservation>;
  hasExternalEffect?: (attemptId: string) => boolean;
}): Promise<{
  run_reports: StartupReconciliationReport[];
  termination: TerminationConsumptionResult;
  orphaned_holds_released: string[];
}> {
  const hasRuns = Boolean(
    input.project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runs'").get(),
  );
  const hasPromos = Boolean(
    input.project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='promotions'").get(),
  );
  const hasOutbox = Boolean(
    input.project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbox'").get(),
  );
  const hasHolds = Boolean(
    input.project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='account_window_holds'").get(),
  );

  const runReports: StartupReconciliationReport[] = [];
  if (hasRuns && hasPromos && hasOutbox && hasHolds) {
    const activeRuns = await withControlPlaneWriteLockAsync(input.control_root, async () =>
      input.project_db
        .prepare("SELECT run_id FROM runs WHERE intent IN ('running','paused') ORDER BY created_at ASC")
        .all() as { run_id: string }[],
    );
    for (const r of activeRuns) {
      runReports.push(
        await reconcileOnStartup({
          project_db: input.project_db,
          run_id: r.run_id,
          formal_root: input.formal_root,
          ...(input.control_root ? { control_root: input.control_root } : {}),
          ...(input.now_iso ? { now_iso: input.now_iso } : {}),
          ...(input.queryWorker ? { queryWorker: input.queryWorker } : {}),
          ...(input.hasExternalEffect ? { hasExternalEffect: input.hasExternalEffect } : {}),
        }),
      );
    }
  }

  const orphanedHoldsReleased = await withControlPlaneWriteLockAsync(input.control_root, async () =>
    reconcileOrphanedBudgetHolds(input.project_db, input.control_db ?? null, { is_startup: true }),
  );

  // Two-phase qualification reconciliation: CLI capability probes run OUTSIDE the write lock;
  // Phase 2 acquires `withControlPlaneWriteLockAsync` solely to re-verify exact row identity & commit!
  await reconcileQualificationOperationsAsync({
    project_db: input.project_db,
    control_db: input.control_db ?? null,
    control_root: input.control_root ?? null,
    is_startup: true,
  });

  // Cancellation/process-tree waits run OUTSIDE the write lock; `consumeTerminationObligations` acquires
  // `withControlPlaneWriteLock` solely around its fast post-cancel DB state re-verification & commit!
  const termination = await consumeTerminationObligations({
    project_db: input.project_db,
    ...(input.control_db ? { control_db: input.control_db } : {}),
    ...(input.control_root ? { control_root: input.control_root } : {}),
  });

  return { run_reports: runReports, termination, orphaned_holds_released: orphanedHoldsReleased };
}

