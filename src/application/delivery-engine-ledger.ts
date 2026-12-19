import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type Database from 'better-sqlite3';
import type { ReviewFinding, ReviewerAdapter, WorkerAdapter, WorkerResult } from '../domain/execution/adapters.ts';
import type { CandidateManifest, ExistingDataBoundaryRule, WorkspaceManifestEntry } from '../domain/execution/workspace.ts';
import { canonicalDigest } from '../protocol/canonical-json.ts';
import { atomic } from '../storage/project-store.ts';
import type { PromotionResult } from './promotion.ts';
import type { FrozenExternalReviewerSeat, FrozenRoleSeatRouting } from './autonomous-runner-plan.ts';
import type { BoundedRepairPlan } from './repair.ts';
import type {
  CheckCommandSpec,
  CheckSandboxOptions,
  ReviewStageRecord,
  VerificationOutcome,
  VerificationPolicy,
} from './verification.ts';
import { withControlPlaneWriteLock, withControlPlaneWriteLockAsync } from './write-coordinator.ts';

export interface CardExecutionInput {
  project_db: Database.Database;
  control_db?: Database.Database | null;
  project_id: string;
  run_id: string;
  approval_id: string;
  snapshot_id: string;
  package_id: string;
  card_id: string;
  card_title?: string;
  step_id: string;
  step_mode?: 'read' | 'write';
  formal_root: string;
  workspaces_root: string;
  allowed_paths: readonly string[];
  extra_readonly_paths?: readonly string[];
  model: string;
  initial_prompt: string;
  checks: readonly CheckCommandSpec[];
  check_sandbox?: CheckSandboxOptions;
  verification_policy: VerificationPolicy;
  review_prompt?: string;
  review_timeout_seconds?: number;
  worker_adapter: WorkerAdapter;
  internal_reviewer?: ReviewerAdapter | null;
  external_reviewer?: ReviewerAdapter | null;
  existing_data_rules?: readonly ExistingDataBoundaryRule[];
  dependency_edges?: ReadonlyArray<{ card_id: string; depends_on: string }>;
  max_repair_rounds?: number;
  turn_timeout_seconds?: number;
  binding_generation?: number;
  predecessor_attempt_id?: string | null;
  owner_instance_id?: string | null;
  on_attempt_launched?: (info: { attempt_id: string; round: number; pid: number | null; session_ref: string }) => void;
  on_lifecycle_event?: (event: { kind: string; attempt_id?: string; round?: number; detail?: Record<string, unknown> }) => void;
  /** MANDATORY reservation & admission hook invoked BEFORE marking outbox sending or launching any model.
   * When omitted, or when `ok !== true` or `reservation_id` is absent, ZERO model calls are made! */
  admitAttempt?: (args: {
    step_id: string;
    attempt_id: string;
    session_ref: string;
    request_key: string;
    workspace_dir: string;
    round: number;
    predecessor_attempt_id: string | null;
  }) =>
    | { ok: boolean; reservation_id?: string | null; account_reservation_id?: string | null; guard_evidence?: unknown; reason?: string }
    | Promise<{ ok: boolean; reservation_id?: string | null; account_reservation_id?: string | null; guard_evidence?: unknown; reason?: string }>;
  /** Optional paired reservation hook for independent internal/external review calls (Item 04).
   * When omitted, `executeApprovedCard` automatically creates & settles paired overhead reservations
   * (`budget_reservations` + `control_db.account_reservations`) and `usage_entries` for every review call! */
  admitReviewCall?: (args: {
    stage: 'internal_independent' | 'external_reviewer';
    review_id: string;
    reviewer_adapter_id: string;
    step_id: string;
    candidate_digest: string;
    implementer_attempt_id: string;
  }) =>
    | { ok: boolean; reservation_id?: string | null; account_reservation_id?: string | null; reason?: string }
    | Promise<{ ok: boolean; reservation_id?: string | null; account_reservation_id?: string | null; reason?: string }>;
  account_group_id?: string;
  resource_scope_id?: string;
  budget_limit_units?: number | null;
  overhead_budget_limit_units?: number | null;
  max_reviewer_retries?: number;
  required_locales?: readonly string[];
  role_seat_routing?: FrozenRoleSeatRouting;
  external_review_seat?: FrozenExternalReviewerSeat | null;
  control_root?: string | null;
}

export interface PersistedPendingReviewCandidate {
  attempt_id: string;
  session_ref: string;
  round: number;
  manifest: CandidateManifest;
  files: Array<{ path: string; b64: string; mode: number }>;
  base_entries: readonly WorkspaceManifestEntry[];
  reason: string;
  blocked_at: string;
  preserved_internal_review?: ReviewStageRecord | null;
  retry_count?: number;
}

export interface PersistedRepairState {
  run_id: string;
  step_id: string;
  next_round: number;
  prompt: string;
  reasoning_effort: import('../domain/execution/adapters.ts').ReasoningEffort;
  prior_fault_key: string | null;
  same_fault_streak: number;
  prior_attempt_id: string | null;
  original_base_entries: readonly WorkspaceManifestEntry[];
  overlay_files: Array<{ path: string; b64: string; mode: number }>;
  overlay_deletes: string[];
  /** Prior round blocking findings (`critical`/`important`) for repair re-review convergence. */
  prior_blocking_findings?: ReviewFinding[];
  /** Preserved candidate when independent reviewer was temporarily unavailable (Item 08). */
  pending_review_candidate?: PersistedPendingReviewCandidate | null;
  saved_at: string;
}

function repairStatePath(formalRoot: string, runId: string, stepId: string): string {
  return join(formalRoot, '.milestone-flow', 'repair-state', `${runId}-${stepId.replace(/[^a-zA-Z0-9._-]/g, '_')}.json`);
}

export function loadPersistedRepairState(formalRoot: string, runId: string, stepId: string): PersistedRepairState | null {
  const path = repairStatePath(formalRoot, runId, stepId);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as PersistedRepairState;
  } catch {
    return null;
  }
}

export function savePersistedRepairState(formalRoot: string, state: PersistedRepairState): void {
  const path = repairStatePath(formalRoot, state.run_id, state.step_id);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
}

export function clearPersistedRepairState(formalRoot: string, runId: string, stepId: string): void {
  rmSync(repairStatePath(formalRoot, runId, stepId), { force: true });
}

export function tableExists(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

export interface SettleAttemptLedgerInput {
  project_db: Database.Database;
  control_db?: Database.Database | null;
  control_root?: string | null;
  project_id: string;
  run_id: string;
  step_id: string;
  attempt_id: string;
  session_ref: string;
  adapter_id: string;
  model: string;
  worker_status: WorkerResult['status'] | 'error';
  duration_ms: number;
  native_session_id: string | null;
  native_turn_id: string | null;
  usage: WorkerResult['usage'];
  exit_code: number | null;
  predecessor_attempt_id?: string | null;
  extra_evidence?: Record<string, unknown> | null;
  /** Optional synchronous callback executed INSIDE the same project SQLite transaction as ledger settlement
   * (e.g. writing `review_receipts` and retiring `review_outbox` atomically with `budget_reservations`!). */
  after_project_settlement_in_tx?: () => void;
}

function prepareSettleAttemptLedgerPayload(input: SettleAttemptLedgerInput) {
  const now = new Date().toISOString();
  const terminalSessionStatus = 'closed';
  const usageRecord = input.usage
    ? {
        input_tokens: input.usage.input_tokens ?? null,
        output_tokens: input.usage.output_tokens ?? null,
        cached_input_tokens: input.usage.cached_input_tokens ?? null,
        total_tokens: input.usage.total_tokens ?? null,
        meter_source: input.usage.meter_source ?? 'unknown',
      }
    : {
        input_tokens: null,
        output_tokens: null,
        cached_input_tokens: null,
        total_tokens: null,
        meter_source: 'unknown' as const,
      };

  const settlementObj = {
    attempt_id: input.attempt_id,
    run_id: input.run_id,
    step_id: input.step_id,
    session_ref: input.session_ref,
    adapter_id: input.adapter_id,
    model: input.model,
    worker_status: input.worker_status,
    exit_code: input.exit_code,
    duration_ms: Math.max(0, Math.floor(input.duration_ms)),
    native_session_id: input.native_session_id,
    native_turn_id: input.native_turn_id,
    predecessor_attempt_id: input.predecessor_attempt_id ?? null,
    usage: usageRecord,
    ...(input.extra_evidence ? { isolation_evidence: input.extra_evidence } : {}),
    settled_at: now,
  };
  const settlementBody = JSON.stringify(settlementObj);
  const settlementResult = JSON.stringify({
    status: 'settled',
    worker_status: input.worker_status,
    duration_ms: settlementObj.duration_ms,
    total_tokens: usageRecord.total_tokens,
    meter_source: usageRecord.meter_source,
  });
  // Stable unique digest per attempt_id so duplicate receipts/re-settlements NEVER double-count!
  const usageDigest = canonicalDigest({
    kind: 'attempt_meter_settlement',
    project_id: input.project_id,
    run_id: input.run_id,
    attempt_id: input.attempt_id,
  });
  return { now, terminalSessionStatus, usageRecord, settlementObj, settlementBody, settlementResult, usageDigest };
}

function executeSettleAttemptLedgerCore(
  input: SettleAttemptLedgerInput,
  prepared: ReturnType<typeof prepareSettleAttemptLedgerPayload>,
): number {
  const { now, terminalSessionStatus, usageRecord, settlementObj, settlementBody, settlementResult, usageDigest } = prepared;
  let settledBudgetChanges = 0;
  atomic(input.project_db, () => {
    if (tableExists(input.project_db, 'execution_sessions')) {
      input.project_db
        .prepare(
          `UPDATE execution_sessions
           SET status=?,
               native_session_id=COALESCE(?, native_session_id),
               native_turn_id=COALESCE(?, native_turn_id),
               evidence=?
           WHERE execution_session_ref=?`,
        )
        .run(
          terminalSessionStatus,
          input.native_session_id,
          input.native_turn_id,
          JSON.stringify([settlementObj]),
          input.session_ref,
        );
    }

    if (tableExists(input.project_db, 'budget_reservations')) {
      const up = input.project_db
        .prepare(
          `UPDATE budget_reservations
           SET status='settled', phase='confirmed', settlement_body=?, settlement_result=?
           WHERE attempt_id=? AND status='held'`,
        )
        .run(settlementBody, settlementResult, input.attempt_id);
      settledBudgetChanges = up.changes;
    }

    if (tableExists(input.project_db, 'usage_entries')) {
      const exists = input.project_db
        .prepare("SELECT 1 FROM usage_entries WHERE kind='meter' AND original_digest=?")
        .get(usageDigest);
      if (!exists) {
        input.project_db
          .prepare(
            `INSERT INTO usage_entries(entry_id, kind, original_digest, original_receipt, collected_attempt_id, native_key, observation, raw_data, details, validation_reason, observed_by, recorded_at)
             VALUES(?,'meter',?,?,?,?,?,?,?,NULL,?,?)`,
          )
          .run(
            randomUUID(),
            usageDigest,
            JSON.stringify({ digest: usageDigest, byte_length: String(settlementBody.length), media_type: 'application/json' }),
            input.attempt_id,
            input.native_turn_id ?? input.native_session_id ?? input.attempt_id,
            JSON.stringify(usageRecord),
            settlementBody,
            JSON.stringify({
              model: input.model,
              duration_ms: settlementObj.duration_ms,
              worker_status: input.worker_status,
              meter_source: usageRecord.meter_source,
              unknown_fields: usageRecord.total_tokens === null ? ['total_tokens'] : [],
            }),
            input.adapter_id,
            now,
          );
      }
    }
    input.after_project_settlement_in_tx?.();
  });

  if (input.control_db && tableExists(input.control_db, 'account_reservations')) {
    atomic(input.control_db, () => {
      input.control_db!
        .prepare(
          `UPDATE account_reservations
           SET status='settled', phase='confirmed', settlement_body=?, settlement_result=?
           WHERE attempt_id=? AND status='held'`,
        )
        .run(settlementBody, settlementResult, input.attempt_id);
    });
  }
  return settledBudgetChanges;
}

/** Idempotently settle ONE durable ledger record per attempt across `execution_sessions`,
 * `budget_reservations`, optional `control_db.account_reservations`, and `usage_entries` (preserving
 * `null`/unknown whenever provider omits token usage — NEVER fabricating 0 and NEVER double-settling!).
 * Synchronous wrapper retained for synchronous unit tests; async runtime flows MUST use `settleAttemptLedgerAsync`. */
export function settleAttemptLedger(
  input: SettleAttemptLedgerInput,
): { settled_once: boolean; usage_entry_digest: string } {
  const prepared = prepareSettleAttemptLedgerPayload(input);
  const settledBudgetChanges = withControlPlaneWriteLock(input.control_root, () =>
    executeSettleAttemptLedgerCore(input, prepared),
  );
  return { settled_once: settledBudgetChanges > 0, usage_entry_digest: prepared.usageDigest };
}

/** FIFO-queued async ledger settlement for all async daemon, delivery, review, and qualification flows. */
export async function settleAttemptLedgerAsync(
  input: SettleAttemptLedgerInput,
): Promise<{ settled_once: boolean; usage_entry_digest: string }> {
  const prepared = prepareSettleAttemptLedgerPayload(input);
  const settledBudgetChanges = await withControlPlaneWriteLockAsync(input.control_root, async () =>
    executeSettleAttemptLedgerCore(input, prepared),
  );
  return { settled_once: settledBudgetChanges > 0, usage_entry_digest: prepared.usageDigest };
}

export interface CardAttemptTrace {
  attempt_id: string;
  session_ref: string;
  round: number;
  worker_status: WorkerResult['status'];
  candidate_valid: boolean;
  candidate_digest: string;
  verification: VerificationOutcome | null;
  repair_plan: BoundedRepairPlan | null;
}

export interface CardExecutionResult {
  card_id: string;
  status: 'promoted' | 'completed_readonly' | 'conflicted' | 'blocked_repeated_fault' | 'blocked_owner_decision' | 'blocked_reviewer' | 'fenced' | 'failed';
  attempts: CardAttemptTrace[];
  promotion: PromotionResult | null;
  blocking_reason: string | null;
  /** Non-null whenever post-claim failure cleanup settlement itself failed (so callers & audits never lose hold-settlement failures). */
  cleanup_settlement_error?: string | null;
  last_fault_key: string | null;
  last_repair_plan: BoundedRepairPlan | null;
}

/** End-to-end P05 autonomous card delivery loop compatible with the real 11-column v3+v14+v15 schema:
 * - Materializes isolated workspace BEFORE marking outbox `'sending'` (no stranded attempts on setup error!)
 * - Preserves admitted reservation/guard evidence and never overwrites an existing outbox row
 * - Anchors repair overlays to round-0's original formal base entries so intervening user edits trigger PATH_CONFLICT
 * - Wraps every post-claim step in guaranteed retirement on unexpected failure
 * - Persists `verification_receipts` and commits attempt/step/card completion atomically inside `promoteCandidate`! */
