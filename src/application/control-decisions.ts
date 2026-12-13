import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { terminateProcessTree } from '../adapters/codex/codex-worker-parsing.ts';
import type { Command } from '../protocol/commands.ts';
import { ProtocolError } from '../protocol/errors.ts';
import { list, nullable, object, oneOf, text, uuid, version } from '../protocol/schemas.ts';
import type { ActorContext, ProjectSql, ProjectTransition } from '../storage/command-results.ts';
import { atomic } from '../storage/project-store.ts';
import { liveAttemptHandles } from './control-bindings.ts';
import {
  inspectProcessBirth,
  isProcessGroupAlive,
  isValidPersistedProcessIdentity,
  matchesPersistedProcessIdentity,
  type PersistedProcessIdentity,
  type ProcessBirthInspection,
} from './process-identity.ts';

export type ControlDecisionScope = 'binding_recovery' | 'revision_decision' | 'run_terminate_recovery';

export interface ControlDecisionReceipt {
  receipt_id: string;
  scope_kind: ControlDecisionScope;
  run_id: string;
  target_id: string;
  expected_generation: number | null;
  decision: string;
  verified_actor_ref: string;
  verified_session_ref: string;
  issued_at: string;
  expires_at: string;
}

export interface BindingState {
  run_id: string;
  generation: number;
  control_session_ref: string;
  status: 'active' | 'released' | 'superseded';
}

export interface PauseResult {
  run_id: string;
  intent: 'paused';
  lifecycle: 'paused' | 'draining';
  draining_attempt_ids: string[];
  already_paused: boolean;
  wait_reason: string | null;
}

export interface ResumeResult {
  run_id: string;
  intent: 'running';
  binding_generation: number;
}

export interface TerminateResult {
  run_id: string;
  intent: 'terminated';
  retired_pending_attempts: string[];
  draining_attempt_ids: string[];
  obligation_ids: string[];
}

/** Trusted service-side helper: mints a single-use, time-bounded Owner decision receipt for
 * privileged recovery or revision decisions. `binding_recovery` strictly binds `expected_generation`
 * so an unspent receipt for an older binding can NEVER release a later holder! */
export function issueControlDecisionReceipt(input: {
  project_db: Database.Database;
  scope_kind: ControlDecisionScope;
  run_id: string;
  target_id: string;
  decision: string;
  verified_actor_ref: string;
  verified_session_ref: string;
  expected_generation?: number | null;
  ttl_seconds?: number;
}): ControlDecisionReceipt {
  if (!input.verified_actor_ref?.trim() || !input.verified_session_ref?.trim()) {
    throw new ProtocolError('FORBIDDEN', 'Verified owner actor and session references are required.');
  }
  const expectedGen = input.expected_generation ?? null;
  if (
    (input.scope_kind === 'binding_recovery' || input.scope_kind === 'run_terminate_recovery') &&
    (expectedGen === null || !Number.isSafeInteger(expectedGen) || expectedGen < 1)
  ) {
    throw new ProtocolError('INVALID_ARGUMENT', `${input.scope_kind} decision receipt must bind expected_generation.`);
  }
  const receiptId = randomUUID();
  const nowMs = Date.now();
  const issuedAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + Math.max(60, input.ttl_seconds ?? 600) * 1000).toISOString();

  atomic(input.project_db, () => {
    input.project_db
      .prepare(
        `INSERT INTO control_decision_receipts(
           receipt_id, scope_kind, run_id, target_id, expected_generation, decision,
           verified_actor_ref, verified_session_ref, issued_at, expires_at, consumed_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,NULL)`,
      )
      .run(
        receiptId,
        input.scope_kind,
        input.run_id,
        input.target_id,
        expectedGen,
        input.decision,
        input.verified_actor_ref,
        input.verified_session_ref,
        issuedAt,
        expiresAt,
      );
  });

  return {
    receipt_id: receiptId,
    scope_kind: input.scope_kind,
    run_id: input.run_id,
    target_id: input.target_id,
    expected_generation: expectedGen,
    decision: input.decision,
    verified_actor_ref: input.verified_actor_ref,
    verified_session_ref: input.verified_session_ref,
    issued_at: issuedAt,
    expires_at: expiresAt,
  };
}

/** Verify and atomically consume a single-use service-issued ControlDecisionReceipt inside an open transaction.
 * Enforces scope, target, decision, expiry, generation binding (for recovery), AND redeemer identity! */
export function consumeControlDecisionReceiptInTx(
  sql: Pick<ProjectSql, 'get' | 'run'>,
  input: {
    receipt_id: string | null | undefined;
    scope_kind: ControlDecisionScope;
    run_id: string;
    target_id: string;
    expected_decision?: string;
    expected_generation?: number;
    redeemer_actor_ref?: string;
  },
): ControlDecisionReceipt {
  if (!input.receipt_id?.trim()) {
    throw new ProtocolError('FORBIDDEN', `Service-issued ${input.scope_kind} decision receipt is required.`);
  }
  const row = sql.get(
    `SELECT receipt_id, scope_kind, run_id, target_id, expected_generation, decision,
            verified_actor_ref, verified_session_ref, issued_at, expires_at, consumed_at
     FROM control_decision_receipts WHERE receipt_id=?`,
    input.receipt_id,
  ) as (ControlDecisionReceipt & { consumed_at: string | null }) | undefined;

  if (!row) {
    throw new ProtocolError('FORBIDDEN', `Unknown ${input.scope_kind} decision receipt.`);
  }
  if (row.consumed_at !== null) {
    throw new ProtocolError('CONFLICT', 'Decision receipt has already been consumed.');
  }
  if (row.scope_kind !== input.scope_kind || row.run_id !== input.run_id || row.target_id !== input.target_id) {
    throw new ProtocolError('FORBIDDEN', 'Decision receipt does not match target run or scope.');
  }
  if (input.expected_decision !== undefined && row.decision !== input.expected_decision) {
    throw new ProtocolError('FORBIDDEN', `Decision receipt is bound to "${row.decision}", not "${input.expected_decision}".`);
  }
  if (input.expected_generation !== undefined && row.expected_generation !== input.expected_generation) {
    throw new ProtocolError('STALE_BINDING', `Decision receipt generation (${row.expected_generation}) does not match active binding generation (${input.expected_generation}).`);
  }
  if (input.redeemer_actor_ref !== undefined && row.verified_actor_ref !== input.redeemer_actor_ref) {
    throw new ProtocolError('FORBIDDEN', 'Authenticated redeemer does not match verified_actor_ref on decision receipt.');
  }
  if (Date.parse(row.expires_at) <= Date.now()) {
    throw new ProtocolError('APPROVAL_REQUIRED', 'Decision receipt has expired.');
  }

  const consumedAt = new Date().toISOString();
  const up = sql.run(
    'UPDATE control_decision_receipts SET consumed_at=? WHERE receipt_id=? AND consumed_at IS NULL',
    consumedAt,
    input.receipt_id,
  );
  if (up.changes !== 1) {
    throw new ProtocolError('CONFLICT', 'Decision receipt could not be consumed exclusively.');
  }
  return {
    receipt_id: row.receipt_id,
    scope_kind: row.scope_kind,
    run_id: row.run_id,
    target_id: row.target_id,
    expected_generation: row.expected_generation,
    decision: row.decision,
    verified_actor_ref: row.verified_actor_ref,
    verified_session_ref: row.verified_session_ref,
    issued_at: row.issued_at,
    expires_at: row.expires_at,
  };
}

export function dbSql(db: Database.Database): ProjectSql {
  return {
    run: (sql, ...params) => db.prepare(sql).run(...params),
    get: (sql, ...params) => db.prepare(sql).get(...params) as Record<string, unknown> | undefined,
    all: (sql, ...params) => db.prepare(sql).all(...params) as Record<string, unknown>[],
  };
}

export function tableExistsInTx(sql: ProjectSql, name: string): boolean {
  return Boolean(sql.get("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?", name));
}

export function queryLiveInFlightAttemptsInTx(
  sql: ProjectSql,
  run_id: string,
): {
  attempt_id: string;
  step_id: string;
  delivery: string;
  native_session_id: string | null;
  native_turn_id: string | null;
  native_request_id: string | null;
  guard_evidence: string | null;
}[] {
  return sql.all(
    `SELECT o.attempt_id, a.step_id, o.delivery, o.native_session_id, o.native_turn_id, o.native_request_id, o.guard_evidence
     FROM outbox o
     JOIN attempts a ON a.attempt_id = o.attempt_id
     WHERE o.run_id = ?
       AND a.status IN ('prepared','active')
       AND o.delivery IN ('sending','acknowledged','unknown_delivery')
     ORDER BY o.attempt_id`,
    run_id,
  ) as {
    attempt_id: string;
    step_id: string;
    delivery: string;
    native_session_id: string | null;
    native_turn_id: string | null;
    native_request_id: string | null;
    guard_evidence: string | null;
  }[];
}

export function countPendingPromotionsInTx(sql: ProjectSql, run_id: string): number {
  if (!tableExistsInTx(sql, 'promotions')) return 0;
  const row = sql.get(
    "SELECT COUNT(*) AS cnt FROM promotions WHERE run_id=? AND phase IN ('prepared','applying')",
    run_id,
  ) as { cnt: number } | undefined;
  return row?.cnt ?? 0;
}

export function countUnresolvedObligationsInTx(sql: ProjectSql, run_id: string): number {
  if (!tableExistsInTx(sql, 'external_effect_obligations')) return 0;
  const row = sql.get(
    "SELECT COUNT(*) AS cnt FROM external_effect_obligations WHERE run_id=? AND status='unresolved'",
    run_id,
  ) as { cnt: number } | undefined;
  return row?.cnt ?? 0;
}

export function requireActiveBindingInTx(
  sql: ProjectSql,
  run_id: string,
  control_session_ref: string,
  binding_generation: number,
): BindingState {
  const active = sql.get(
    "SELECT run_id, generation, control_session_ref, status FROM bindings WHERE run_id=? AND status='active' ORDER BY generation DESC LIMIT 1",
    run_id,
  ) as BindingState | undefined;
  if (!active || active.generation !== binding_generation || active.control_session_ref !== control_session_ref) {
    throw new ProtocolError('STALE_BINDING', 'Caller does not hold the current active control binding for this run.');
  }
  return active;
}

export function pauseRunInTx(
  sql: ProjectSql,
  input: { run_id: string; control_session_ref: string; binding_generation: number; reason?: string },
): PauseResult {
  requireActiveBindingInTx(sql, input.run_id, input.control_session_ref, input.binding_generation);
  const run = sql.get('SELECT intent, wait_reason FROM runs WHERE run_id=?', input.run_id) as
    | { intent: string; wait_reason: string | null }
    | undefined;
  if (!run) throw new ProtocolError('INVALID_ARGUMENT', 'Run not found.');
  if (run.intent === 'completed' || run.intent === 'terminated') {
    throw new ProtocolError('CONFLICT', `Cannot pause terminal run (${run.intent}).`);
  }
  const alreadyPaused = run.intent === 'paused';
  const waitReason = alreadyPaused ? run.wait_reason : (input.reason ?? 'user_paused');
  if (!alreadyPaused) {
    sql.run("UPDATE runs SET intent='paused', wait_reason=? WHERE run_id=? AND intent='running'", waitReason, input.run_id);
  }
  const liveInFlight = queryLiveInFlightAttemptsInTx(sql, input.run_id);
  const activePromos = countPendingPromotionsInTx(sql, input.run_id);
  const lifecycle: 'paused' | 'draining' = liveInFlight.length > 0 || activePromos > 0 ? 'draining' : 'paused';
  return {
    run_id: input.run_id,
    intent: 'paused',
    lifecycle,
    draining_attempt_ids: liveInFlight.map((r) => r.attempt_id),
    already_paused: alreadyPaused,
    wait_reason: waitReason,
  };
}

/** Persist paused intent immediately (blocking all NEW sends and promotions) while letting
 * already-dispatched normal worker turns drain naturally to their deadline! */
export function pauseRun(input: {
  project_db: Database.Database;
  run_id: string;
  control_session_ref: string;
  binding_generation: number;
  reason?: string;
}): PauseResult {
  return atomic(input.project_db, () => pauseRunInTx(dbSql(input.project_db), input));
}

export function resumeRunInTx(
  sql: ProjectSql,
  input: { run_id: string; control_session_ref: string; binding_generation: number },
): ResumeResult {
  const active = requireActiveBindingInTx(sql, input.run_id, input.control_session_ref, input.binding_generation);
  const run = sql.get('SELECT intent FROM runs WHERE run_id=?', input.run_id) as { intent: string } | undefined;
  if (!run) throw new ProtocolError('INVALID_ARGUMENT', 'Run not found.');
  if (run.intent === 'completed' || run.intent === 'terminated') {
    throw new ProtocolError('CONFLICT', `Cannot resume terminal run (${run.intent}).`);
  }
  sql.run("UPDATE runs SET intent='running', wait_reason=NULL WHERE run_id=?", input.run_id);
  return {
    run_id: input.run_id,
    intent: 'running',
    binding_generation: active.generation,
  };
}

/** Resume a paused run strictly under the current active control binding. */
export function resumeRun(input: {
  project_db: Database.Database;
  run_id: string;
  control_session_ref: string;
  binding_generation: number;
}): ResumeResult {
  return atomic(input.project_db, () => resumeRunInTx(dbSql(input.project_db), input));
}

export function terminateRunInTx(
  sql: ProjectSql,
  input: {
    run_id: string;
    control_session_ref?: string | null;
    binding_generation?: number | null;
    recovery_decision_receipt_id?: string | null;
    redeemer_actor_ref?: string | null;
    reason?: string;
  },
): TerminateResult {
  const now = new Date().toISOString();
  if (input.recovery_decision_receipt_id) {
    if (!input.redeemer_actor_ref?.trim()) {
      throw new ProtocolError('FORBIDDEN', 'Authenticated redeemer_actor_ref is required to consume a termination recovery receipt.');
    }
    const latestBinding = sql.get(
      'SELECT generation FROM bindings WHERE run_id=? ORDER BY generation DESC LIMIT 1',
      input.run_id,
    ) as { generation: number } | undefined;
    if (!latestBinding) {
      throw new ProtocolError('CONFLICT', 'No binding generation exists for run termination recovery.');
    }
    consumeControlDecisionReceiptInTx(sql, {
      receipt_id: input.recovery_decision_receipt_id,
      scope_kind: 'run_terminate_recovery',
      run_id: input.run_id,
      target_id: input.run_id,
      expected_decision: 'terminate',
      expected_generation: latestBinding.generation,
      redeemer_actor_ref: input.redeemer_actor_ref,
    });
  } else {
    if (!input.control_session_ref || input.binding_generation == null) {
      throw new ProtocolError('STALE_BINDING', 'Active control binding or recovery decision receipt is required to terminate run.');
    }
    requireActiveBindingInTx(sql, input.run_id, input.control_session_ref, input.binding_generation);
  }

  const run = sql.get('SELECT intent FROM runs WHERE run_id=?', input.run_id) as { intent: string } | undefined;
  if (!run) throw new ProtocolError('INVALID_ARGUMENT', 'Run not found.');
  if (run.intent === 'completed') {
    throw new ProtocolError('CONFLICT', 'Cannot terminate an already completed run.');
  }

  // Require the recovery schema before committing termination if any live worker needs a cancellation obligation!
  const liveInFlight = queryLiveInFlightAttemptsInTx(sql, input.run_id);
  const hasObligationsTable = tableExistsInTx(sql, 'external_effect_obligations');
  if (liveInFlight.length > 0 && !hasObligationsTable) {
    throw new ProtocolError(
      'PROJECT_UNAVAILABLE',
      'Recovery schema (external_effect_obligations) is required to persist termination cancellation obligations for live workers.',
    );
  }

  if (run.intent !== 'terminated') {
    sql.run("UPDATE runs SET intent='terminated', wait_reason=? WHERE run_id=? AND intent <> 'completed'", input.reason ?? 'user_terminated', input.run_id);
  }

  // Retire unsent attempts AND clear their step ownership cleanly!
  const unsent = sql.all(
    `SELECT o.attempt_id, a.step_id
     FROM outbox o
     JOIN attempts a ON a.attempt_id = o.attempt_id
     WHERE o.run_id=? AND o.delivery IN ('prepared','dispatchable')`,
    input.run_id,
  ) as { attempt_id: string; step_id: string }[];
  for (const row of unsent) {
    sql.run("UPDATE outbox SET delivery='retired', wait_reason='run_terminated', updated_at=? WHERE attempt_id=?", now, row.attempt_id);
    sql.run("UPDATE attempts SET status='retired' WHERE attempt_id=? AND status IN ('prepared','active')", row.attempt_id);
    sql.run(
      "UPDATE steps SET lifecycle='blocked', active_attempt_id=NULL, disposition='run_terminated' WHERE run_id=? AND node_id=? AND active_attempt_id=?",
      input.run_id,
      row.step_id,
      row.attempt_id,
    );
  }

  // Block remaining pending/ready steps so nothing schedules under a terminated run.
  sql.run(
    "UPDATE steps SET lifecycle='blocked', disposition='run_terminated' WHERE run_id=? AND lifecycle IN ('pending','ready')",
    input.run_id,
  );

  // Record a durable cancellation/containment obligation for EVERY live in-flight native worker attempt!
  if (hasObligationsTable) {
    for (const live of liveInFlight) {
      const targetKey = `cancel_attempt:${live.attempt_id}`;
      const existing = sql.get(
        "SELECT obligation_id FROM external_effect_obligations WHERE run_id=? AND attempt_id=? AND target_key=? AND status='unresolved'",
        input.run_id,
        live.attempt_id,
        targetKey,
      );
      if (!existing) {
        let guardObj: Record<string, unknown> = {};
        if (live.guard_evidence) {
          try {
            const parsed = JSON.parse(live.guard_evidence) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              guardObj = parsed as Record<string, unknown>;
            }
          } catch { /* ignore malformed */ }
        }
        const inMem = liveAttemptHandles.get(live.attempt_id);
        const persistedIdentity = isValidPersistedProcessIdentity(guardObj.process_identity)
          ? guardObj.process_identity
          : isValidPersistedProcessIdentity(inMem?.process_identity)
            ? inMem!.process_identity
            : null;
        const recordedPid =
          persistedIdentity?.pid ??
          (typeof guardObj.pid === 'number' && Number.isSafeInteger(guardObj.pid) ? guardObj.pid : null) ??
          (typeof inMem?.pid === 'number' && Number.isSafeInteger(inMem.pid) ? inMem.pid : null);

        sql.run(
          `INSERT INTO external_effect_obligations(obligation_id, run_id, attempt_id, step_id, target_key, effect_kind, status, evidence_json, created_at, resolved_at)
           VALUES(?,?,?,?,?,'local_write','unresolved',?,?,NULL)`,
          randomUUID(),
          input.run_id,
          live.attempt_id,
          live.step_id,
          targetKey,
          JSON.stringify({
            reason: 'run_terminated_cancellation_intent',
            delivery: live.delivery,
            native_session_id: live.native_session_id,
            native_turn_id: live.native_turn_id,
            native_request_id: live.native_request_id,
            pid: recordedPid,
            process_identity: persistedIdentity,
          }),
          now,
        );
      }
    }
  }

  const obligations = hasObligationsTable
    ? (sql.all(
        "SELECT obligation_id FROM external_effect_obligations WHERE run_id=? AND status='unresolved' ORDER BY obligation_id",
        input.run_id,
      ) as { obligation_id: string }[]).map((r) => r.obligation_id)
    : [];

  return {
    run_id: input.run_id,
    intent: 'terminated',
    retired_pending_attempts: unsent.map((r) => r.attempt_id),
    draining_attempt_ids: liveInFlight.map((r) => r.attempt_id),
    obligation_ids: obligations,
  };
}

/** Permanently terminate a non-completed run under the active control binding (or verified recovery receipt).
 * Retires unsent attempts (clearing step ownership) and persists durable cancellation obligations for every live worker! */
export function terminateRun(input: {
  project_db: Database.Database;
  run_id: string;
  control_session_ref?: string | null;
  binding_generation?: number | null;
  recovery_decision_receipt_id?: string | null;
  redeemer_actor_ref?: string;
  reason?: string;
}): TerminateResult {
  return atomic(input.project_db, () => terminateRunInTx(dbSql(input.project_db), input));
}

/** Frontend chat/window disconnect NEVER pauses running work, NEVER increments generation,
 * and NEVER transfers control authority! Returns current durable state unchanged. */
export function observeFrontendDisconnect(input: {
  project_db: Database.Database;
  run_id: string;
  control_session_ref: string;
}): { run_intent: string; active_binding: BindingState | null; control_transferred: false; paused: false } {
  const run = input.project_db.prepare('SELECT intent FROM runs WHERE run_id=?').get(input.run_id) as { intent: string } | undefined;
  if (!run) throw new ProtocolError('INVALID_ARGUMENT', 'Run not found.');
  const active = input.project_db
    .prepare("SELECT run_id, generation, control_session_ref, status FROM bindings WHERE run_id=? AND status='active' ORDER BY generation DESC LIMIT 1")
    .get(input.run_id) as BindingState | undefined;
  return {
    run_id: input.run_id,
    run_intent: run.intent,
    active_binding: active ?? null,
    control_transferred: false,
    paused: false,
  } as { run_intent: string; active_binding: BindingState | null; control_transferred: false; paused: false };
}

