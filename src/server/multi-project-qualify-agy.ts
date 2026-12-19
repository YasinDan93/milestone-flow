import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { HttpApp, HttpRequest } from './http-compat.ts';
import { resolveAgyExecutable } from '../adapters/antigravity/agy-process.ts';
import {
  AGY_MAX_QUALIFICATION_MODEL_STARTS,
  diagnoseAgyReviewerExecutable,
  qualifyAgyExecutable,
  type AgyQualificationMeterHooks,
} from '../adapters/antigravity/agy-qualify.ts';
import type { AgyVerifiedWorkerMode } from '../adapters/antigravity/agy-receipts.ts';
import { AGY_DEFAULT_MODEL } from '../adapters/antigravity/agy-worker-adapter.ts';
import { ensureAutonomousDeliverySchema } from '../application/autonomous-runner.ts';
import { settleAttemptLedgerAsync } from '../application/delivery-engine.ts';
import { inspectProcessBirth } from '../application/process-identity.ts';
import { reconcileQualificationOperationsAsync } from '../application/recovery.ts';
import { withControlPlaneWriteLockAsync } from '../application/write-coordinator.ts';
import { canonicalDigest } from '../protocol/canonical-json.ts';
import { ProtocolError } from '../protocol/errors.ts';
import { atomic } from '../storage/project-store.ts';
import type { Credential } from './auth.ts';
import {
  requireProjectHandle,
  requireProjectPermission,
  type MultiProjectHub,
} from './multi-project-hub.ts';

export const AGY_QUALIFICATION_ADAPTER_ID = 'agy-cli';
export const AGY_DEFAULT_ACCOUNT_GROUP_ID = 'local-antigravity-gemini';

/** Ensure the adapter-scoped qualification idempotency table exists.
 * Kept strictly separate from Codex's `qualification_operations` so AGY NEVER reads,
 * overwrites, or replays Codex qualification rows or receipts. */
export function ensureAgyQualificationSchema(projectDb: Database.Database): void {
  projectDb.exec(`
    CREATE TABLE IF NOT EXISTS adapter_qualification_operations (
      project_id TEXT NOT NULL,
      adapter_id TEXT NOT NULL,
      approval_id TEXT NOT NULL,
      request_digest TEXT NOT NULL,
      qualification_run_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('running','completed','failed')),
      response_json TEXT,
      owner_instance_id TEXT,
      owner_pid INTEGER,
      owner_process_identity_json TEXT,
      heartbeat_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(project_id, adapter_id, approval_id)
    );
  `);
  // Keep the launch fence independent from reversible accounting holds. Backfill
  // earlier candidates conservatively: a released hold is not proof of no launch.
  atomic(projectDb, () => {
    const exists = projectDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agy_qualification_start_slots'").get();
    if (exists) return;
    projectDb.exec(`
      CREATE TABLE agy_qualification_start_slots (
        project_id TEXT NOT NULL,
        reservation_id TEXT NOT NULL,
        PRIMARY KEY (project_id, reservation_id)
      );
    `);
    projectDb.prepare(`
      INSERT INTO agy_qualification_start_slots (project_id, reservation_id)
      SELECT DISTINCT br.project_id, br.reservation_id
      FROM budget_reservations br
      JOIN adapter_qualification_operations op
        ON op.project_id=br.project_id AND op.qualification_run_id=br.run_id
      WHERE op.adapter_id=?
        AND NOT (br.status='released' AND COALESCE(br.blocked_reason, '') GLOB 'account_reservation_failed:*')
    `).run(AGY_QUALIFICATION_ADAPTER_ID);
  });
  projectDb.exec(`
    CREATE TABLE IF NOT EXISTS agy_qualification_budget_grants (
      project_id TEXT NOT NULL,
      grant_approval_id TEXT NOT NULL,
      request_digest TEXT NOT NULL,
      additional_starts INTEGER NOT NULL CHECK(additional_starts >= 1 AND additional_starts <= 4),
      reason TEXT NOT NULL,
      actor_ref TEXT NOT NULL,
      control_session_ref TEXT,
      granted_at TEXT NOT NULL,
      PRIMARY KEY (project_id, grant_approval_id)
    );
  `);
}

/** Count launches and unresolved launch slots across all approvals. */
export function countProjectAgyQualificationStarts(
  projectDb: Database.Database,
  projectId: string,
): number {
  const row = projectDb
    .prepare('SELECT COUNT(*) AS cnt FROM agy_qualification_start_slots WHERE project_id=?')
    .get(projectId) as { cnt: number };
  return row.cnt;
}

/** Count ONLY non-releasable launch slots (excluding provisional in-flight `held` reservations that
 * could still be released on `not_started` or control-DB failure). Used by budget grants so
 * provisional holds can NEVER unlock extra grant headroom above the 4-start unused ceiling. */
export function countNonReleasableProjectAgyQualificationStarts(
  projectDb: Database.Database,
  projectId: string,
): number {
  const row = projectDb
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM agy_qualification_start_slots s
       LEFT JOIN budget_reservations br
         ON br.project_id = s.project_id AND br.reservation_id = s.reservation_id
       WHERE s.project_id = ?
         AND COALESCE(br.status, '') != 'held'`,
    )
    .get(projectId) as { cnt: number };
  return row.cnt;
}

/** Total authorized qualification start allowance for this project.
 * Strictly defaults to `AGY_MAX_QUALIFICATION_MODEL_STARTS` (4); increases ONLY via explicit,
 * audited human browser/control grants recorded in `agy_qualification_budget_grants`. */
export function countProjectAgyQualificationAllowance(
  projectDb: Database.Database,
  projectId: string,
): number {
  const hasTable = Boolean(
    projectDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agy_qualification_budget_grants'").get(),
  );
  if (!hasTable) return AGY_MAX_QUALIFICATION_MODEL_STARTS;
  const row = projectDb
    .prepare('SELECT COALESCE(SUM(additional_starts), 0) AS extra FROM agy_qualification_budget_grants WHERE project_id=?')
    .get(projectId) as { extra: number };
  return AGY_MAX_QUALIFICATION_MODEL_STARTS + (row.extra ?? 0);
}

/** Record an explicit, idempotent, human-authorized additional qualification budget grant (1..4 starts).
 * Never deletes or mutates historical `agy_qualification_start_slots` or `budget_reservations`. */
export function executeAgyQualificationBudgetGrant(input: {
  project_id: string;
  project_db: Database.Database;
  actor_ref: string;
  control_session_ref: string | null;
  grant_approval_id: string;
  additional_starts: number;
  reason: string;
}): Record<string, unknown> {
  const grantId = typeof input.grant_approval_id === 'string' ? input.grant_approval_id.trim() : '';
  if (!grantId) {
    throw new ProtocolError('INVALID_ARGUMENT', 'Explicit grant_approval_id is required to authorize additional AGY qualification starts.');
  }
  if (
    typeof input.additional_starts !== 'number' ||
    !Number.isInteger(input.additional_starts) ||
    input.additional_starts < 1 ||
    input.additional_starts > AGY_MAX_QUALIFICATION_MODEL_STARTS
  ) {
    throw new ProtocolError(
      'INVALID_ARGUMENT',
      `additional_starts must be an integer between 1 and ${AGY_MAX_QUALIFICATION_MODEL_STARTS}.`,
    );
  }
  const cleanReason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!cleanReason) {
    throw new ProtocolError('INVALID_ARGUMENT', 'Non-empty reason is required to authorize additional AGY qualification starts.');
  }

  ensureAgyQualificationSchema(input.project_db);
  const requestDigest = canonicalDigest({
    adapter_id: AGY_QUALIFICATION_ADAPTER_ID,
    grant_approval_id: grantId,
    additional_starts: input.additional_starts,
    reason: cleanReason,
  });
  const now = new Date().toISOString();

  return atomic(input.project_db, () => {
    const existing = input.project_db
      .prepare(
        `SELECT request_digest, additional_starts, reason, actor_ref, granted_at
         FROM agy_qualification_budget_grants
         WHERE project_id=? AND grant_approval_id=?`,
      )
      .get(input.project_id, grantId) as
      | { request_digest: string; additional_starts: number; reason: string; actor_ref: string; granted_at: string }
      | undefined;

    if (existing) {
      if (existing.request_digest !== requestDigest) {
        throw new ProtocolError(
          'IDEMPOTENCY_CONFLICT',
          `AGY qualification grant_approval_id "${grantId}" is already bound to a different grant payload.`,
        );
      }
      const used = countProjectAgyQualificationStarts(input.project_db, input.project_id);
      const allowance = countProjectAgyQualificationAllowance(input.project_db, input.project_id);
      return {
        adapter_id: AGY_QUALIFICATION_ADAPTER_ID,
        project_id: input.project_id,
        grant_approval_id: grantId,
        additional_starts: existing.additional_starts,
        reason: existing.reason,
        actor_ref: existing.actor_ref,
        granted_at: existing.granted_at,
        cumulative_project_model_starts: used,
        project_model_start_allowance: allowance,
        remaining_project_model_starts: Math.max(0, allowance - used),
        replayed: true,
      };
    }

    const nonReleasableUsed = countNonReleasableProjectAgyQualificationStarts(input.project_db, input.project_id);
    const allowanceBefore = countProjectAgyQualificationAllowance(input.project_db, input.project_id);
    const maxRemainingAfterProvisionalRelease = Math.max(0, allowanceBefore - nonReleasableUsed);
    if (maxRemainingAfterProvisionalRelease + input.additional_starts > AGY_MAX_QUALIFICATION_MODEL_STARTS) {
      throw new ProtocolError(
        'INVALID_ARGUMENT',
        `Cannot grant ${input.additional_starts} starts while ${maxRemainingAfterProvisionalRelease} non-releasable starts remain (provisional in-flight holds cannot unlock grant headroom); unused AGY qualification allowance must never exceed ${AGY_MAX_QUALIFICATION_MODEL_STARTS}.`,
      );
    }

    input.project_db
      .prepare(
        `INSERT INTO agy_qualification_budget_grants(
           project_id, grant_approval_id, request_digest, additional_starts, reason, actor_ref, control_session_ref, granted_at)
         VALUES(?,?,?,?,?,?,?,?)`,
      )
      .run(
        input.project_id,
        grantId,
        requestDigest,
        input.additional_starts,
        cleanReason,
        input.actor_ref,
        input.control_session_ref,
        now,
      );

    const used = countProjectAgyQualificationStarts(input.project_db, input.project_id);
    const allowance = countProjectAgyQualificationAllowance(input.project_db, input.project_id);
    return {
      adapter_id: AGY_QUALIFICATION_ADAPTER_ID,
      project_id: input.project_id,
      grant_approval_id: grantId,
      additional_starts: input.additional_starts,
      reason: cleanReason,
      actor_ref: input.actor_ref,
      granted_at: now,
      cumulative_project_model_starts: used,
      project_model_start_allowance: allowance,
      remaining_project_model_starts: Math.max(0, allowance - used),
      replayed: false,
    };
  });
}

/** FIFO-queued async wrapper for human-authorized AGY qualification budget grants. */
export async function executeAgyQualificationBudgetGrantAsync(input: {
  project_id: string;
  project_db: Database.Database;
  control_root?: string | null;
  actor_ref: string;
  control_session_ref: string | null;
  grant_approval_id: string;
  additional_starts: number;
  reason: string;
}): Promise<Record<string, unknown>> {
  return await withControlPlaneWriteLockAsync(input.control_root ?? null, async () =>
    executeAgyQualificationBudgetGrant(input),
  );
}

export interface AgyQualificationOperationInput {
  project_id: string;
  project_db: Database.Database;
  control_db: Database.Database | null;
  control_root: string;
  instance_id: string | null;
  actor_ref: string;
  control_session_ref: string | null;
  approval_id: string;
  executable?: string;
  model?: string;
  worker_mode?: AgyVerifiedWorkerMode;
  allow_auto_fallback?: boolean;
  max_model_starts?: number;
  budget_limit_units?: number;
  account_group_id?: string;
  timeout_ms?: number;
  diagnostic_only?: 'reviewer_readonly';
  expected_executable_sha256?: string;
  expected_isolation_base_sha256?: string;
  isolation_settings_path?: string | null;
  in_flight_map: Map<string, { request_digest: string; promise: Promise<Record<string, unknown>> }>;
  on_before_receipt_write?: () => Promise<void> | void;
  on_after_receipt_write?: () => Promise<void> | void;
  notify_approved?: () => void;
}

/** Execute an authorized, adapter-isolated, strictly bounded (<= 4 actual model starts) AGY qualification.
 * Note on dual-DB durability: `project_db` (`budget_reservations`) and `control_db` (`account_reservations`)
 * are separate SQLite databases and are NOT a single cross-database transaction; paired reservations release
 * on failure and `reconcileQualificationOperations` clears any interrupted `held` rows on crash recovery. */
export async function executeAgyQualificationOperation(
  input: AgyQualificationOperationInput,
): Promise<Record<string, unknown>> {
  const qualApprovalId = input.approval_id.trim();
  if (!qualApprovalId) {
    throw new ProtocolError(
      'INVALID_ARGUMENT',
      'Explicit approval_id (or operation_id / Idempotency-Key header) is required before metered AGY qualification.',
    );
  }

  const isDiagnosticReviewer = input.diagnostic_only === 'reviewer_readonly';
  if (input.diagnostic_only !== undefined && !isDiagnosticReviewer) {
    throw new ProtocolError('INVALID_ARGUMENT', `Unsupported diagnostic_only mode "${String(input.diagnostic_only)}".`);
  }

  const sha256HexRe = /^[a-f0-9]{64}$/;
  const pinScopeLabel = isDiagnosticReviewer ? 'Reviewer diagnostic mode' : 'AGY qualification';
  const pinRequiredCode = isDiagnosticReviewer ? 'DIAGNOSTIC_PIN_REQUIRED' : 'QUALIFICATION_PIN_REQUIRED';
  const pinInvalidCode = isDiagnosticReviewer ? 'DIAGNOSTIC_PIN_INVALID' : 'QUALIFICATION_PIN_INVALID';
  if (typeof input.expected_executable_sha256 !== 'string' || !input.expected_executable_sha256.trim()) {
    throw new ProtocolError(
      'INVALID_ARGUMENT',
      `${pinScopeLabel} requires explicit expected_executable_sha256 (64-char hex SHA-256) before writing state or consuming any slot.`,
      pinRequiredCode,
    );
  }
  const expectedExeSha = input.expected_executable_sha256.trim().toLowerCase().replace(/^sha256:/, '');
  if (!sha256HexRe.test(expectedExeSha)) {
    throw new ProtocolError(
      'INVALID_ARGUMENT',
      'Invalid expected_executable_sha256: expected 64-character hex SHA-256 digest.',
      pinInvalidCode,
    );
  }
  if (typeof input.expected_isolation_base_sha256 !== 'string' || !input.expected_isolation_base_sha256.trim()) {
    throw new ProtocolError(
      'INVALID_ARGUMENT',
      `${pinScopeLabel} requires explicit expected_isolation_base_sha256 (64-char hex SHA-256) before writing state or consuming any slot.`,
      pinRequiredCode,
    );
  }
  const expectedIsoBaseSha = input.expected_isolation_base_sha256.trim().toLowerCase().replace(/^sha256:/, '');
  if (!sha256HexRe.test(expectedIsoBaseSha)) {
    throw new ProtocolError(
      'INVALID_ARGUMENT',
      'Invalid expected_isolation_base_sha256: expected 64-character hex SHA-256 digest.',
      pinInvalidCode,
    );
  }

  let normalizedMaxStarts = isDiagnosticReviewer ? 1 : AGY_MAX_QUALIFICATION_MODEL_STARTS;
  if (input.max_model_starts !== undefined) {
    if (isDiagnosticReviewer) {
      if (input.max_model_starts !== 1) {
        throw new ProtocolError(
          'INVALID_ARGUMENT',
          'Reviewer diagnostic mode strictly enforces max_model_starts = 1 (no retries or multi-start diagnostics).',
          'DIAGNOSTIC_SINGLE_SLOT_ONLY',
        );
      }
      normalizedMaxStarts = 1;
    } else if (
      typeof input.max_model_starts !== 'number' ||
      !Number.isInteger(input.max_model_starts) ||
      input.max_model_starts < 1 ||
      input.max_model_starts > AGY_MAX_QUALIFICATION_MODEL_STARTS
    ) {
      throw new ProtocolError(
        'INVALID_ARGUMENT',
        `max_model_starts must be an integer between 1 and ${AGY_MAX_QUALIFICATION_MODEL_STARTS}.`,
      );
    } else {
      normalizedMaxStarts = input.max_model_starts;
    }
  }

  let normalizedBudgetCap: number | null = null;
  if (input.budget_limit_units !== undefined) {
    if (
      typeof input.budget_limit_units !== 'number' ||
      !Number.isInteger(input.budget_limit_units) ||
      input.budget_limit_units < 0
    ) {
      throw new ProtocolError('INVALID_ARGUMENT', 'budget_limit_units must be a non-negative integer.');
    }
    normalizedBudgetCap = input.budget_limit_units;
  }

  if (input.worker_mode !== undefined && input.worker_mode !== 'accept-edits' && input.worker_mode !== 'auto') {
    throw new ProtocolError('INVALID_ARGUMENT', `Unsupported worker_mode "${String(input.worker_mode)}"; expected "accept-edits" or "auto".`);
  }

  const executable = resolveAgyExecutable(typeof input.executable === 'string' ? input.executable : undefined);
  const normalizedModel =
    typeof input.model === 'string' && input.model.trim() && input.model.trim() !== 'default'
      ? input.model.trim()
      : AGY_DEFAULT_MODEL;
  const normalizedWorkerMode = input.worker_mode ?? null;
  const normalizedAutoFallback =
    typeof input.allow_auto_fallback === 'boolean' ? input.allow_auto_fallback : normalizedWorkerMode === null;
  const normalizedTimeout =
    typeof input.timeout_ms === 'number' && Number.isFinite(input.timeout_ms) ? Math.floor(input.timeout_ms) : null;
  const accountGroupId =
    typeof input.account_group_id === 'string' && input.account_group_id.trim()
      ? input.account_group_id.trim()
      : AGY_DEFAULT_ACCOUNT_GROUP_ID;

  await withControlPlaneWriteLockAsync(input.control_root, async () => {
    ensureAutonomousDeliverySchema(input.project_db, input.control_db);
    ensureAgyQualificationSchema(input.project_db);
  });

  const requestDigest = canonicalDigest(
    isDiagnosticReviewer
      ? {
          adapter_id: AGY_QUALIFICATION_ADAPTER_ID,
          diagnostic_only: 'reviewer_readonly',
          executable,
          model: normalizedModel,
          max_model_starts: 1,
          budget_limit_units: normalizedBudgetCap,
          account_group_id: accountGroupId,
          timeout_ms: normalizedTimeout,
          expected_executable_sha256: expectedExeSha,
          expected_isolation_base_sha256: expectedIsoBaseSha,
        }
      : {
          adapter_id: AGY_QUALIFICATION_ADAPTER_ID,
          executable,
          model: normalizedModel,
          worker_mode: normalizedWorkerMode,
          allow_auto_fallback: normalizedAutoFallback,
          max_model_starts: normalizedMaxStarts,
          budget_limit_units: normalizedBudgetCap,
          account_group_id: accountGroupId,
          timeout_ms: normalizedTimeout,
          expected_executable_sha256: expectedExeSha,
          expected_isolation_base_sha256: expectedIsoBaseSha,
        },
  );

  const inFlightKey = `${input.project_id}:${AGY_QUALIFICATION_ADAPTER_ID}:${qualApprovalId}`;
  const activeInFlight = input.in_flight_map.get(inFlightKey);
  if (activeInFlight) {
    if (activeInFlight.request_digest !== requestDigest) {
      throw new ProtocolError(
        'IDEMPOTENCY_CONFLICT',
        `AGY qualification approval_id "${qualApprovalId}" is already bound to a different request payload.`,
      );
    }
    const res = await activeInFlight.promise;
    return { ...res, replayed: true };
  }

  const qualRunId = randomUUID();
  const qualSnapId = randomUUID();
  const qualScopeId = input.project_id;
  const now = new Date().toISOString();
  const ownerBirth = inspectProcessBirth(process.pid, input.control_root).identity;
  const ownerBirthJson = ownerBirth ? JSON.stringify(ownerBirth) : null;

  // Reconcile any previously interrupted/crashed AGY qualification rows TWO-PHASE:
  // CLI capability probes execute OUTSIDE the write lock; Phase 2 re-verifies identity under FIFO lock!
  await reconcileQualificationOperationsAsync({
    project_db: input.project_db,
    control_db: input.control_db,
    control_root: input.control_root,
    current_instance_id: input.instance_id,
    active_keys: new Set(input.in_flight_map.keys()),
  });

  // Atomically check durable idempotency ledger OR claim this `(project_id, adapter_id, approval_id)`
  // under the shared FIFO control-plane write lock!
  const existingOp = await withControlPlaneWriteLockAsync(input.control_root, async () => {
    return atomic(input.project_db, () => {
      const existing = input.project_db
        .prepare(
          `SELECT request_digest, qualification_run_id, status, response_json
           FROM adapter_qualification_operations
           WHERE project_id=? AND adapter_id=? AND approval_id=?`,
        )
        .get(input.project_id, AGY_QUALIFICATION_ADAPTER_ID, qualApprovalId) as
        | { request_digest: string; qualification_run_id: string; status: string; response_json: string | null }
        | undefined;
      if (existing) return existing;

      input.project_db
        .prepare(
          `INSERT INTO adapter_qualification_operations(
             project_id, adapter_id, approval_id, request_digest, qualification_run_id, status, response_json,
             owner_instance_id, owner_pid, owner_process_identity_json, heartbeat_at, created_at, updated_at)
           VALUES(?,?,?,?,?, 'running', NULL, ?,?,?,?,?,?)`,
        )
        .run(
          input.project_id,
          AGY_QUALIFICATION_ADAPTER_ID,
          qualApprovalId,
          requestDigest,
          qualRunId,
          input.instance_id,
          process.pid,
          ownerBirthJson,
          now,
          now,
          now,
        );
      input.project_db
        .prepare('INSERT OR IGNORE INTO run_identities(run_id, project_id, milestone_id, provenance) VALUES(?,?,?,?)')
        .run(
          qualRunId,
          input.project_id,
          isDiagnosticReviewer ? 'AGY-CLI-DIAGNOSTIC' : 'AGY-CLI-QUALIFICATION',
          JSON.stringify({
            kind: isDiagnosticReviewer ? 'agy_cli_reviewer_diagnostic' : 'agy_cli_qualification',
            adapter_id: AGY_QUALIFICATION_ADAPTER_ID,
            actor_ref: input.actor_ref,
          }),
        );
      input.project_db
        .prepare('INSERT OR IGNORE INTO binding_identities(run_id, generation, control_session_ref, provenance) VALUES(?,1,?,?)')
        .run(qualRunId, input.control_session_ref ?? input.actor_ref, '{}');
      input.project_db
        .prepare(
          `INSERT INTO runs(run_id, project_id, snapshot_id, approval_id, resource_scope_id, maintenance_epoch, intent, wait_reason, frozen_body, created_at)
           VALUES(?,?,?,?,?,1,'running',NULL,?,?)`,
        )
        .run(
          qualRunId,
          input.project_id,
          qualSnapId,
          qualApprovalId,
          qualScopeId,
          JSON.stringify({
            kind: isDiagnosticReviewer ? 'agy_cli_reviewer_diagnostic_v1' : 'agy_cli_qualification_v1',
            adapter_id: AGY_QUALIFICATION_ADAPTER_ID,
            diagnostic_only: isDiagnosticReviewer ? 'reviewer_readonly' : null,
            executable,
            model: normalizedModel,
            worker_mode: normalizedWorkerMode,
            allow_auto_fallback: normalizedAutoFallback,
            max_model_starts: normalizedMaxStarts,
            account_group_id: accountGroupId,
            request_digest: requestDigest,
            actor_ref: input.actor_ref,
            approved_at: now,
          }),
          now,
        );
      return null;
    });
  });

  if (existingOp) {
    if (existingOp.request_digest !== requestDigest) {
      throw new ProtocolError(
        'IDEMPOTENCY_CONFLICT',
        `AGY qualification approval_id "${qualApprovalId}" is already bound to a different request payload.`,
      );
    }
    if ((existingOp.status === 'completed' || existingOp.status === 'failed') && existingOp.response_json) {
      const parsed = JSON.parse(existingOp.response_json) as Record<string, unknown>;
      return { ...parsed, replayed: true };
    }
    throw new ProtocolError(
      'CONFLICT',
      `AGY qualification approval_id "${qualApprovalId}" (run ${existingOp.qualification_run_id}) is already ${existingOp.status}; use a new approval_id to explicitly re-verify.`,
    );
  }

  const executeQualification = (async (): Promise<Record<string, unknown>> => {
    const attemptByRes = new Map<string, { attemptId: string; sessionRef: string; stepLabel: string }>();
    const hasCtrlAcct = Boolean(
      input.control_db &&
        input.control_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='account_reservations'").get(),
    );
    const effectiveCallCap =
      normalizedBudgetCap !== null ? Math.min(normalizedMaxStarts, normalizedBudgetCap) : normalizedMaxStarts;

    function releaseUnlaunchedSlot(reservationId: string, reason: string): void {
      atomic(input.project_db, () => {
        input.project_db.prepare(`UPDATE execution_sessions SET status='closed'
          WHERE execution_session_ref IN (
            SELECT esa.execution_session_ref FROM execution_session_attempts esa
            JOIN budget_reservations br ON br.attempt_id=esa.attempt_id WHERE br.reservation_id=?
          )`).run(reservationId);
        input.project_db.prepare("UPDATE budget_reservations SET status='released', blocked_reason=? WHERE reservation_id=? AND status='held'")
          .run(reason, reservationId);
        input.project_db.prepare('DELETE FROM agy_qualification_start_slots WHERE project_id=? AND reservation_id=?')
          .run(input.project_id, reservationId);
      });
    }

    try {
      const sharedMeter: AgyQualificationMeterHooks = {
        async admitCall(req) {
          return await withControlPlaneWriteLockAsync(input.control_root, async () => {
            const attemptId = randomUUID();
            const sessionRef = randomUUID();
            const reservationId = randomUUID();
            const accountReservationId = hasCtrlAcct ? randomUUID() : null;
            const opId = `agy-qual:${qualRunId}:${attemptId}`;
            const ts = new Date().toISOString();
            const reqBody = JSON.stringify({
              kind: isDiagnosticReviewer ? 'agy_cli_reviewer_diagnostic' : 'agy_cli_qualification',
              adapter_id: AGY_QUALIFICATION_ADAPTER_ID,
              step_label: req.step_label,
              start_index: req.start_index,
              executable_path: req.executable_path,
              executable_sha256: req.executable_sha256,
              observed_version: req.observed_version,
              model: req.model,
            });
            const admBody = JSON.stringify({
              admitted_at: ts,
              role: isDiagnosticReviewer ? 'agy_cli_reviewer_diagnostic' : 'agy_cli_qualification',
              owner_instance_id: input.instance_id,
            });
            const appBody = JSON.stringify({ approval_id: qualApprovalId, adapter_id: AGY_QUALIFICATION_ADAPTER_ID });
            const holdBody = JSON.stringify({ units: 1, held_at: ts });
            const capBasis = JSON.stringify({ account_group_id: accountGroupId, observed_at: ts });
            const amounts = JSON.stringify([{ metric: 'agy_qualification_model_start', amount: 1 }]);
            const resRecs = JSON.stringify([{ scope: qualScopeId, group: accountGroupId }]);

            // Atomically check BOTH project-wide cumulative cap across ALL approval_ids AND per-request cap,
            // then insert the project_db reservation in one IMMEDIATE transaction so concurrent/new approval_ids
            // can NEVER exceed the authorized AGY qualification/diagnostic cap!
            const projectAdmit = atomic(input.project_db, () => {
              const projectCumulativeUsed = countProjectAgyQualificationStarts(input.project_db, input.project_id);
              const projectAllowance = countProjectAgyQualificationAllowance(input.project_db, input.project_id);
              if (projectCumulativeUsed >= projectAllowance) {
                return {
                  ok: false as const,
                  reason: `qualification_project_budget_exhausted:${projectCumulativeUsed}/${projectAllowance}`,
                };
              }
              const currentRunCount = (
                input.project_db
                  .prepare("SELECT COUNT(*) AS cnt FROM budget_reservations WHERE run_id=? AND status IN ('held','settled')")
                  .get(qualRunId) as { cnt: number }
              ).cnt;
              if (currentRunCount >= effectiveCallCap) {
                return {
                  ok: false as const,
                  reason: `qualification_budget_exhausted:${currentRunCount}/${effectiveCallCap}`,
                };
              }
              input.project_db
                .prepare('INSERT OR IGNORE INTO attempt_identities(attempt_id, run_id, logical_step_key, provenance) VALUES(?,?,?,?)')
                .run(attemptId, qualRunId, `agy-qual:${req.step_label}`, reqBody);
              input.project_db
                .prepare(
                  `INSERT OR IGNORE INTO execution_sessions(
                     execution_session_ref, run_id, worker_route_id, execution_environment_id,
                     launch_binding_generation, native_session_id, native_thread_id, native_turn_id,
                     native_request_id, status, evidence)
                   VALUES(?,?,?,'local',1,NULL,NULL,NULL,NULL,'active',?)`,
                )
                .run(sessionRef, qualRunId, AGY_QUALIFICATION_ADAPTER_ID, JSON.stringify([{ step_label: req.step_label }]));
              input.project_db
                .prepare('INSERT OR IGNORE INTO execution_session_attempts(execution_session_ref, run_id, attempt_id, logical_step_key, provenance) VALUES(?,?,?,?,?)')
                .run(sessionRef, qualRunId, attemptId, `agy-qual:${req.step_label}`, reqBody);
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
                  opId,
                  input.project_id,
                  qualRunId,
                  attemptId,
                  accountGroupId,
                  qualScopeId,
                  `agy-qual-res:${reservationId}`,
                  capBasis,
                  reqBody,
                  admBody,
                  appBody,
                  holdBody,
                  amounts,
                  resRecs,
                );
              input.project_db.prepare('INSERT INTO agy_qualification_start_slots (project_id, reservation_id) VALUES (?,?)')
                .run(input.project_id, reservationId);
              return { ok: true as const };
            });

            if (!projectAdmit.ok) {
              return projectAdmit;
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
                      opId,
                      input.project_id,
                      qualRunId,
                      attemptId,
                      accountGroupId,
                      qualScopeId,
                      `agy-qual-res:${reservationId}`,
                      capBasis,
                      reqBody,
                      admBody,
                      appBody,
                      holdBody,
                      amounts,
                      resRecs,
                    );
                });
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                releaseUnlaunchedSlot(reservationId, `account_reservation_failed:${msg}`);
                return { ok: false, reason: `account_reservation_failed:${msg}` };
              }
            }

            attemptByRes.set(reservationId, { attemptId, sessionRef, stepLabel: req.step_label });
            return { ok: true, reservation_id: reservationId, account_reservation_id: accountReservationId };
          });
        },
        async settleCall(res) {
          const meta = attemptByRes.get(res.reservation_id);
          if (!meta) return;
          if (res.launch_disposition === 'not_started') {
            await withControlPlaneWriteLockAsync(input.control_root, async () => {
              // Release control first; if cleanup fails the launch fence is retained.
              if (res.account_reservation_id && input.control_db) {
                atomic(input.control_db, () => {
                  input.control_db!.prepare("UPDATE account_reservations SET status='released', blocked_reason='agy_spawn_not_started' WHERE reservation_id=? AND status='held'")
                    .run(res.account_reservation_id);
                });
              }
              releaseUnlaunchedSlot(res.reservation_id, 'agy_spawn_not_started');
            });
            return;
          }
          await settleAttemptLedgerAsync({
            project_db: input.project_db,
            control_db: input.control_db,
            control_root: input.control_root,
            project_id: input.project_id,
            run_id: qualRunId,
            step_id: `agy-qual:${meta.stepLabel}`,
            attempt_id: meta.attemptId,
            session_ref: meta.sessionRef,
            adapter_id: AGY_QUALIFICATION_ADAPTER_ID,
            model: normalizedModel,
            worker_status: res.status,
            duration_ms: 0,
            native_session_id: res.native_session_id ?? null,
            native_turn_id: meta.attemptId,
            usage: res.usage,
            exit_code: res.status === 'completed' ? 0 : 1,
          });
        },
      };

      if (isDiagnosticReviewer) {
        const diagOut = await diagnoseAgyReviewerExecutable({
          executable,
          qualification_root: input.control_root,
          qualification_run_id: qualRunId,
          approval_id: qualApprovalId,
          model: normalizedModel,
          expected_executable_sha256: expectedExeSha!,
          expected_isolation_base_sha256: expectedIsoBaseSha!,
          ...(normalizedTimeout !== null ? { timeout_ms: normalizedTimeout } : {}),
          ...(input.isolation_settings_path !== undefined ? { isolation_settings_path: input.isolation_settings_path } : {}),
          meter: sharedMeter,
        });
        const cumulativeStarts = countProjectAgyQualificationStarts(input.project_db, input.project_id);
        const projectAllowance = countProjectAgyQualificationAllowance(input.project_db, input.project_id);
        const diagPayload: Record<string, unknown> = {
          adapter_id: AGY_QUALIFICATION_ADAPTER_ID,
          diagnostic_only: true,
          receipt_written: false,
          receipt_path: null,
          receipt: null,
          probe: null,
          qualification_run_id: qualRunId,
          approval_id: qualApprovalId,
          metered_calls: diagOut.metered_calls,
          max_model_starts: 1,
          cumulative_project_model_starts: cumulativeStarts,
          project_model_start_allowance: projectAllowance,
          remaining_project_model_starts: Math.max(0, projectAllowance - cumulativeStarts),
          budget_exhausted: diagOut.budget_exhausted,
          diagnostic: diagOut,
          replayed: false,
        };
        // P3-3: Keep SQLite response_json compact when the 0600 capture file succeeded;
        // retain full redacted arrays in SQLite ONLY if capture_path is null (disk capture failed).
        let persistedDiagPayload: Record<string, unknown> = diagPayload;
        if (diagOut.capture_path !== null) {
          const {
            raw_ndjson_lines_redacted: rawLines,
            stderr_lines_redacted: stderrLines,
            ...compactDiag
          } = diagOut;
          persistedDiagPayload = {
            ...diagPayload,
            diagnostic: {
              ...compactDiag,
              raw_ndjson_lines_count: rawLines.length,
              stderr_lines_count: stderrLines.length,
              raw_ndjson_omitted_stored_at_capture_path: true,
            },
          };
        }
        const finishedAt = new Date().toISOString();
        await withControlPlaneWriteLockAsync(input.control_root, async () => {
          atomic(input.project_db, () => {
            input.project_db
              .prepare(
                "UPDATE adapter_qualification_operations SET status='completed', response_json=?, updated_at=? WHERE project_id=? AND adapter_id=? AND approval_id=?",
              )
              .run(
                JSON.stringify(persistedDiagPayload),
                finishedAt,
                input.project_id,
                AGY_QUALIFICATION_ADAPTER_ID,
                qualApprovalId,
              );
            input.project_db.prepare("UPDATE runs SET intent='completed' WHERE run_id=?").run(qualRunId);
          });
        });
        // Diagnostic-only mode MUST NEVER invoke notify_approved() or authorize dispatch.
        return diagPayload;
      }

      const qualOut = await qualifyAgyExecutable({
        executable,
        qualification_root: input.control_root,
        qualification_run_id: qualRunId,
        approval_id: qualApprovalId,
        model: normalizedModel,
        expected_executable_sha256: expectedExeSha,
        expected_isolation_base_sha256: expectedIsoBaseSha,
        ...(normalizedWorkerMode ? { worker_mode: normalizedWorkerMode } : {}),
        allow_auto_fallback: normalizedAutoFallback,
        max_model_starts: normalizedMaxStarts,
        ...(normalizedTimeout !== null ? { timeout_ms: normalizedTimeout } : {}),
        ...(input.isolation_settings_path !== undefined ? { isolation_settings_path: input.isolation_settings_path } : {}),
        ...(input.on_before_receipt_write ? { on_before_receipt_write: input.on_before_receipt_write } : {}),
        meter: sharedMeter,
      });

      if (input.on_after_receipt_write) {
        await input.on_after_receipt_write();
      }

      const cumulativeStarts = countProjectAgyQualificationStarts(input.project_db, input.project_id);
      const projectAllowance = countProjectAgyQualificationAllowance(input.project_db, input.project_id);
      const payload: Record<string, unknown> = {
        adapter_id: AGY_QUALIFICATION_ADAPTER_ID,
        qualification_run_id: qualRunId,
        approval_id: qualApprovalId,
        metered_calls: qualOut.metered_calls,
        max_model_starts: normalizedMaxStarts,
        cumulative_project_model_starts: cumulativeStarts,
        project_model_start_allowance: projectAllowance,
        remaining_project_model_starts: Math.max(0, projectAllowance - cumulativeStarts),
        budget_exhausted: qualOut.budget_exhausted,
        receipt_path: qualOut.receipt_path,
        receipt: qualOut.receipt,
        probe: qualOut.probe,
        replayed: false,
      };
      const finishedAt = new Date().toISOString();
      await withControlPlaneWriteLockAsync(input.control_root, async () => {
        atomic(input.project_db, () => {
          input.project_db
            .prepare(
              "UPDATE adapter_qualification_operations SET status='completed', response_json=?, updated_at=? WHERE project_id=? AND adapter_id=? AND approval_id=?",
            )
            .run(JSON.stringify(payload), finishedAt, input.project_id, AGY_QUALIFICATION_ADAPTER_ID, qualApprovalId);
          input.project_db.prepare("UPDATE runs SET intent='completed' WHERE run_id=?").run(qualRunId);
        });
      });
      input.notify_approved?.();
      return payload;
    } catch (err) {
      const failedAt = new Date().toISOString();
      await withControlPlaneWriteLockAsync(input.control_root, async () => {
        atomic(input.project_db, () => {
          input.project_db
            .prepare("UPDATE budget_reservations SET status='released', blocked_reason='agy_qualification_failed' WHERE run_id=? AND status='held'")
            .run(qualRunId);
          input.project_db
            .prepare(
              "UPDATE adapter_qualification_operations SET status='failed', updated_at=? WHERE project_id=? AND adapter_id=? AND approval_id=?",
            )
            .run(failedAt, input.project_id, AGY_QUALIFICATION_ADAPTER_ID, qualApprovalId);
          input.project_db
            .prepare("UPDATE runs SET intent='terminated', wait_reason='agy_qualification_failed' WHERE run_id=?")
            .run(qualRunId);
        });
        if (hasCtrlAcct && input.control_db) {
          atomic(input.control_db, () => {
            input.control_db!
              .prepare("UPDATE account_reservations SET status='released', blocked_reason='agy_qualification_failed' WHERE run_id=? AND status='held'")
              .run(qualRunId);
          });
        }
      });
      throw err;
    } finally {
      input.in_flight_map.delete(inFlightKey);
    }
  })();

  input.in_flight_map.set(inFlightKey, { request_digest: requestDigest, promise: executeQualification });
  return await executeQualification;
}

export function mountAgyQualificationRoute(
  app: HttpApp,
  hub: MultiProjectHub,
  getCredential: (request: HttpRequest) => Credential | undefined,
): void {
  const inFlightAgyQualifications = new Map<string, { request_digest: string; promise: Promise<Record<string, unknown>> }>();

  app.post('/api/v1/projects/:projectId/capabilities/qualify-agy', async (request) => {
    const { projectId } = request.params as { projectId: string };
    const cred = await requireProjectPermission(hub, projectId, getCredential(request), 'owner.decision');
    if (cred.actor_kind !== 'browser' && cred.actor_kind !== 'control') {
      throw new ProtocolError('FORBIDDEN', 'Human browser or control session is required to authorize AGY CLI qualification.');
    }
    if (hub.serviceStatus?.().desired_service === 'stopped') {
      throw new ProtocolError('MAINTENANCE_ACTIVE', 'Service stopped.');
    }
    const handle = requireProjectHandle(hub, projectId);
    const ctrlCtx = hub.getControlContext();
    if (!ctrlCtx) {
      throw new ProtocolError('PROJECT_UNAVAILABLE', 'Control context unavailable for AGY qualification.');
    }
    const body = (request.body ?? {}) as {
      executable?: string;
      model?: string;
      worker_mode?: AgyVerifiedWorkerMode;
      allow_auto_fallback?: boolean;
      max_model_starts?: number;
      budget_limit_units?: number;
      account_group_id?: string;
      timeout_ms?: number;
      expected_executable_sha256?: string;
      expected_isolation_base_sha256?: string;
      approval_id?: string;
      operation_id?: string;
    };
    const headerIdemKey = request.headers['idempotency-key'];
    const callerApprovalId =
      (typeof body.approval_id === 'string' && body.approval_id.trim()) ||
      (typeof body.operation_id === 'string' && body.operation_id.trim()) ||
      (typeof headerIdemKey === 'string' && headerIdemKey.trim()) ||
      '';

    const out = await executeAgyQualificationOperation({
      project_id: handle.project_id,
      project_db: handle.project_db,
      control_db: ctrlCtx.control_db,
      control_root: ctrlCtx.control_root,
      instance_id: ctrlCtx.instance_id ?? null,
      actor_ref: cred.actor.actor_ref,
      control_session_ref: cred.actor.control_session_ref ?? null,
      approval_id: callerApprovalId,
      ...(typeof body.executable === 'string' ? { executable: body.executable } : {}),
      ...(typeof body.model === 'string' ? { model: body.model } : {}),
      ...(body.worker_mode !== undefined ? { worker_mode: body.worker_mode } : {}),
      ...(typeof body.allow_auto_fallback === 'boolean' ? { allow_auto_fallback: body.allow_auto_fallback } : {}),
      ...(body.max_model_starts !== undefined ? { max_model_starts: body.max_model_starts } : {}),
      ...(body.budget_limit_units !== undefined ? { budget_limit_units: body.budget_limit_units } : {}),
      ...(typeof body.account_group_id === 'string' ? { account_group_id: body.account_group_id } : {}),
      ...(body.timeout_ms !== undefined ? { timeout_ms: body.timeout_ms } : {}),
      ...(typeof body.expected_executable_sha256 === 'string'
        ? { expected_executable_sha256: body.expected_executable_sha256 }
        : {}),
      ...(typeof body.expected_isolation_base_sha256 === 'string'
        ? { expected_isolation_base_sha256: body.expected_isolation_base_sha256 }
        : {}),
      in_flight_map: inFlightAgyQualifications,
      notify_approved: () => hub.notifyRunApproved(),
    });
    if (out.replayed !== true) {
      try {
        await hub.probeAdapters('agy-cli');
        await hub.probeAdapters('agy-cli-reviewer');
      } catch {
        // Non-fatal: receipt is persisted; subsequent probe refreshes readiness cache.
      }
    }
    return out;
  });

  app.post('/api/v1/projects/:projectId/capabilities/qualify-agy/diagnose-reviewer', async (request) => {
    const { projectId } = request.params as { projectId: string };
    const cred = await requireProjectPermission(hub, projectId, getCredential(request), 'owner.decision');
    if (cred.actor_kind !== 'browser' && cred.actor_kind !== 'control') {
      throw new ProtocolError('FORBIDDEN', 'Human browser or control session is required to authorize AGY Reviewer diagnostic capture.');
    }
    if (hub.serviceStatus?.().desired_service === 'stopped') {
      throw new ProtocolError('MAINTENANCE_ACTIVE', 'Service stopped.');
    }
    const handle = requireProjectHandle(hub, projectId);
    const ctrlCtx = hub.getControlContext();
    if (!ctrlCtx) {
      throw new ProtocolError('PROJECT_UNAVAILABLE', 'Control context unavailable for AGY Reviewer diagnostic.');
    }
    const body = (request.body ?? {}) as {
      executable?: string;
      model?: string;
      max_model_starts?: number;
      budget_limit_units?: number;
      account_group_id?: string;
      timeout_ms?: number;
      expected_executable_sha256?: string;
      expected_isolation_base_sha256?: string;
      approval_id?: string;
      operation_id?: string;
    };
    const headerIdemKey = request.headers['idempotency-key'];
    const callerApprovalId =
      (typeof body.approval_id === 'string' && body.approval_id.trim()) ||
      (typeof body.operation_id === 'string' && body.operation_id.trim()) ||
      (typeof headerIdemKey === 'string' && headerIdemKey.trim()) ||
      '';

    return await executeAgyQualificationOperation({
      project_id: handle.project_id,
      project_db: handle.project_db,
      control_db: ctrlCtx.control_db,
      control_root: ctrlCtx.control_root,
      instance_id: ctrlCtx.instance_id ?? null,
      actor_ref: cred.actor.actor_ref,
      control_session_ref: cred.actor.control_session_ref ?? null,
      approval_id: callerApprovalId,
      diagnostic_only: 'reviewer_readonly',
      max_model_starts: body.max_model_starts ?? 1,
      ...(typeof body.executable === 'string' ? { executable: body.executable } : {}),
      ...(typeof body.model === 'string' ? { model: body.model } : {}),
      ...(typeof body.expected_executable_sha256 === 'string'
        ? { expected_executable_sha256: body.expected_executable_sha256 }
        : {}),
      ...(typeof body.expected_isolation_base_sha256 === 'string'
        ? { expected_isolation_base_sha256: body.expected_isolation_base_sha256 }
        : {}),
      ...(body.budget_limit_units !== undefined ? { budget_limit_units: body.budget_limit_units } : {}),
      ...(typeof body.account_group_id === 'string' ? { account_group_id: body.account_group_id } : {}),
      ...(body.timeout_ms !== undefined ? { timeout_ms: body.timeout_ms } : {}),
      in_flight_map: inFlightAgyQualifications,
    });
  });

  app.post('/api/v1/projects/:projectId/capabilities/qualify-agy/grant', async (request) => {
    const { projectId } = request.params as { projectId: string };
    const cred = await requireProjectPermission(hub, projectId, getCredential(request), 'owner.decision');
    if (cred.actor_kind !== 'browser' && cred.actor_kind !== 'control') {
      throw new ProtocolError('FORBIDDEN', 'Human browser or control session is required to grant additional AGY qualification starts.');
    }
    if (hub.serviceStatus?.().desired_service === 'stopped') {
      throw new ProtocolError('MAINTENANCE_ACTIVE', 'Service stopped.');
    }
    const handle = requireProjectHandle(hub, projectId);
    const body = (request.body ?? {}) as {
      grant_approval_id?: string;
      approval_id?: string;
      operation_id?: string;
      additional_starts?: number;
      reason?: string;
    };
    const headerIdemKey = request.headers['idempotency-key'];
    const grantApprovalId =
      (typeof body.grant_approval_id === 'string' && body.grant_approval_id.trim()) ||
      (typeof body.approval_id === 'string' && body.approval_id.trim()) ||
      (typeof body.operation_id === 'string' && body.operation_id.trim()) ||
      (typeof headerIdemKey === 'string' && headerIdemKey.trim()) ||
      '';
    return await executeAgyQualificationBudgetGrantAsync({
      project_id: handle.project_id,
      project_db: handle.project_db,
      control_root: hub.getControlContext()?.control_root ?? null,
      actor_ref: cred.actor.actor_ref,
      control_session_ref: cred.actor.control_session_ref ?? null,
      grant_approval_id: grantApprovalId,
      additional_starts: body.additional_starts as number,
      reason: body.reason as string,
    });
  });
}
