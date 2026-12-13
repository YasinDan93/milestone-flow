import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { terminateProcessTree } from '../adapters/codex/codex-worker-parsing.ts';
import type { Command } from '../protocol/commands.ts';
import { ProtocolError } from '../protocol/errors.ts';
import { list, nullable, object, oneOf, text, uuid, version } from '../protocol/schemas.ts';
import type { ActorContext, ProjectSql, ProjectTransition } from '../storage/command-results.ts';
import { atomic } from '../storage/project-store.ts';
import { withControlPlaneWriteLockAsync } from './write-coordinator.ts';
import {
  inspectProcessBirth,
  isProcessGroupAlive,
  isValidPersistedProcessIdentity,
  matchesPersistedProcessIdentity,
  type PersistedProcessIdentity,
  type ProcessBirthInspection,
} from './process-identity.ts';

import {
  consumeControlDecisionReceiptInTx,
  countPendingPromotionsInTx,
  countUnresolvedObligationsInTx,
  dbSql,
  pauseRunInTx,
  queryLiveInFlightAttemptsInTx,
  requireActiveBindingInTx,
  resumeRunInTx,
  tableExistsInTx,
  terminateRunInTx,
  type BindingState,
} from './control-decisions.ts';

export function releaseBindingInTx(
  sql: ProjectSql,
  input: {
    run_id: string;
    mode?: 'normal' | 'recovery';
    control_session_ref?: string | null;
    binding_generation?: number | null;
    decision_receipt_id?: string | null;
    redeemer_actor_ref?: string;
  },
): BindingState {
  const mode = input.mode ?? 'normal';
  const run = sql.get('SELECT intent FROM runs WHERE run_id=?', input.run_id) as { intent: string } | undefined;
  if (!run) throw new ProtocolError('INVALID_ARGUMENT', 'Run not found.');

  if (mode === 'recovery') {
    if (run.intent === 'completed' || run.intent === 'terminated') {
      throw new ProtocolError('CONFLICT', `Cannot release binding on terminal run (${run.intent}).`);
    }
    if (!input.redeemer_actor_ref?.trim()) {
      throw new ProtocolError('FORBIDDEN', 'Authenticated redeemer_actor_ref is required to consume a recovery binding release receipt.');
    }
    const active = sql.get(
      "SELECT run_id, generation, control_session_ref, status FROM bindings WHERE run_id=? AND status='active' ORDER BY generation DESC LIMIT 1",
      input.run_id,
    ) as BindingState | undefined;
    if (!active) {
      throw new ProtocolError('CONFLICT', 'No active binding exists to release in recovery mode.');
    }
    consumeControlDecisionReceiptInTx(sql, {
      receipt_id: input.decision_receipt_id,
      scope_kind: 'binding_recovery',
      run_id: input.run_id,
      target_id: input.run_id,
      expected_decision: 'release',
      expected_generation: active.generation,
      redeemer_actor_ref: input.redeemer_actor_ref,
    });
    // Advance generation atomically at release so old holder carrying `active.generation` is immediately fenced!
    const releaseGen = active.generation + 1;
    sql.run("UPDATE bindings SET status='superseded' WHERE run_id=? AND generation=? AND status='active'", input.run_id, active.generation);
    sql.run(
      'INSERT INTO binding_identities(run_id, generation, control_session_ref, provenance) VALUES(?,?,?,?)',
      input.run_id,
      releaseGen,
      active.control_session_ref,
      JSON.stringify({ released_from: active.generation, mode: 'recovery', receipt_id: input.decision_receipt_id }),
    );
    sql.run("INSERT INTO bindings(run_id, generation, control_session_ref, status) VALUES(?,?,?,'released')", input.run_id, releaseGen, active.control_session_ref);
    return { run_id: input.run_id, generation: releaseGen, control_session_ref: active.control_session_ref, status: 'released' };
  }

  // Normal release: requires non-terminal paused run + zero live/unsent active attempts, promotions, or obligations!
  if (run.intent === 'completed' || run.intent === 'terminated') {
    throw new ProtocolError('CONFLICT', `Cannot release binding on terminal run (${run.intent}).`);
  }
  if (!input.control_session_ref || input.binding_generation == null) {
    throw new ProtocolError('STALE_BINDING', 'Normal binding release requires active control_session_ref and binding_generation.');
  }
  const active = requireActiveBindingInTx(sql, input.run_id, input.control_session_ref, input.binding_generation);
  if (run.intent !== 'paused') {
    throw new ProtocolError('CONFLICT', 'Normal binding release requires the run to be paused and drained first.');
  }
  const liveInFlight = queryLiveInFlightAttemptsInTx(sql, input.run_id);
  const unsentOwners = (sql.get(
    `SELECT COUNT(*) AS cnt FROM attempts a
     LEFT JOIN outbox o ON o.attempt_id = a.attempt_id
     WHERE a.run_id=? AND (a.status IN ('prepared','active') OR o.delivery IN ('prepared','dispatchable'))`,
    input.run_id,
  ) as { cnt: number } | undefined)?.cnt ?? 0;
  const activePromos = countPendingPromotionsInTx(sql, input.run_id);
  const unresolvedObs = countUnresolvedObligationsInTx(sql, input.run_id);
  if (liveInFlight.length > 0 || unsentOwners > 0 || activePromos > 0 || unresolvedObs > 0) {
    throw new ProtocolError(
      'CONFLICT',
      `Cannot complete normal binding release while attempts or obligations remain open (live=${liveInFlight.length}, unsent_owners=${unsentOwners}, promotions=${activePromos}, obligations=${unresolvedObs}).`,
    );
  }

  const releaseGen = active.generation + 1;
  sql.run("UPDATE bindings SET status='superseded' WHERE run_id=? AND generation=? AND status='active'", input.run_id, active.generation);
  sql.run(
    'INSERT INTO binding_identities(run_id, generation, control_session_ref, provenance) VALUES(?,?,?,?)',
    input.run_id,
    releaseGen,
    active.control_session_ref,
    JSON.stringify({ released_from: active.generation, mode: 'normal' }),
  );
  sql.run("INSERT INTO bindings(run_id, generation, control_session_ref, status) VALUES(?,?,?,'released')", input.run_id, releaseGen, active.control_session_ref);
  return { run_id: input.run_id, generation: releaseGen, control_session_ref: active.control_session_ref, status: 'released' };
}

/** Explicitly release the current active control binding (normal requires paused & drained;
 * recovery requires verified Owner decision receipt bound to the exact active generation).
 * Atomically advances binding generation at release! */
export function releaseBinding(input: {
  project_db: Database.Database;
  run_id: string;
  mode?: 'normal' | 'recovery';
  control_session_ref?: string | null;
  binding_generation?: number | null;
  decision_receipt_id?: string | null;
  redeemer_actor_ref?: string;
}): BindingState {
  return atomic(input.project_db, () => releaseBindingInTx(dbSql(input.project_db), input));
}

export function acquireBindingInTx(
  sql: ProjectSql,
  input: {
    run_id: string;
    control_session_ref: string;
    expected_generation: number;
    resume?: boolean;
    provenance?: Record<string, unknown>;
  },
): { binding: BindingState; reconnected: boolean } {
  if (!input.control_session_ref?.trim()) {
    throw new ProtocolError('INVALID_ARGUMENT', 'control_session_ref is required.');
  }
  const run = sql.get('SELECT intent FROM runs WHERE run_id=?', input.run_id) as { intent: string } | undefined;
  if (!run) throw new ProtocolError('INVALID_ARGUMENT', 'Run not found.');
  if (run.intent === 'completed' || run.intent === 'terminated') {
    throw new ProtocolError('CONFLICT', `Cannot acquire control binding on terminal run (${run.intent}).`);
  }

  const latest = sql.get(
    'SELECT run_id, generation, control_session_ref, status FROM bindings WHERE run_id=? ORDER BY generation DESC LIMIT 1',
    input.run_id,
  ) as BindingState | undefined;
  if (!latest) {
    throw new ProtocolError('INVALID_ARGUMENT', 'No existing run binding found.');
  }
  if (latest.generation !== input.expected_generation) {
    throw new ProtocolError(
      'STALE_BINDING',
      `Binding generation conflict: expected ${input.expected_generation}, current is ${latest.generation}.`,
    );
  }

  // Proven same-session reconnect preserves existing generation without churning bindings!
  if (latest.status === 'active' && latest.control_session_ref === input.control_session_ref) {
    if (input.resume && run.intent === 'paused') {
      sql.run("UPDATE runs SET intent='running', wait_reason=NULL WHERE run_id=?", input.run_id);
    }
    return { binding: latest, reconnected: true };
  }

  // CRITICAL SECURITY INVARIANT: A different session CANNOT displace an active controller!
  // Transfer requires the prior binding to be explicitly `released` (normal or verified recovery release).
  if (latest.status !== 'released') {
    throw new ProtocolError(
      'STALE_BINDING',
      'Active control binding cannot be displaced without an explicit normal or verified recovery release.',
    );
  }

  const nextGeneration = latest.generation + 1;
  sql.run(
    'INSERT INTO binding_identities(run_id, generation, control_session_ref, provenance) VALUES(?,?,?,?)',
    input.run_id,
    nextGeneration,
    input.control_session_ref,
    JSON.stringify(input.provenance ?? { handoff_from: latest.generation }),
  );
  sql.run(
    "INSERT INTO bindings(run_id, generation, control_session_ref, status) VALUES(?,?,?,'active')",
    input.run_id,
    nextGeneration,
    input.control_session_ref,
  );
  if (input.resume && run.intent === 'paused') {
    sql.run("UPDATE runs SET intent='running', wait_reason=NULL WHERE run_id=?", input.run_id);
  }

  return {
    binding: {
      run_id: input.run_id,
      generation: nextGeneration,
      control_session_ref: input.control_session_ref,
      status: 'active',
    },
    reconnected: false,
  };
}

/** Atomic project-control binding acquire / reconnect:
 * - Rejects terminal (completed / terminated) runs.
 * - Proven reconnect by the SAME `control_session_ref` while already active preserves the current generation!
 * - Transfer to a DIFFERENT `control_session_ref` strictly requires prior `released` status (NEVER displaces an active holder!)
 *   and uses atomic CAS on `expected_generation` inside BEGIN IMMEDIATE so two competing windows have exactly ONE winner. */
export function acquireBinding(input: {
  project_db: Database.Database;
  run_id: string;
  control_session_ref: string;
  expected_generation: number;
  resume?: boolean;
  provenance?: Record<string, unknown>;
}): { binding: BindingState; reconnected: boolean } {
  return atomic(input.project_db, () => acquireBindingInTx(dbSql(input.project_db), input));
}

const pauseEventPayload = object({
  run_id: uuid,
  intent: oneOf('paused'),
  lifecycle: oneOf('paused', 'draining'),
  wait_reason: nullable(text),
  in_flight_attempt_ids: list(uuid),
});
const resumeEventPayload = object({
  run_id: uuid,
  intent: oneOf('running'),
  binding_generation: version,
});
const terminateEventPayload = object({
  run_id: uuid,
  intent: oneOf('terminated'),
  obligation_ids: list(uuid),
});
const bindingReleaseEventPayload = object({
  run_id: uuid,
  generation: version,
  mode: oneOf('normal', 'recovery'),
});
const bindingAcquireEventPayload = object({
  run_id: uuid,
  generation: version,
  control_session_ref: uuid,
  reconnected: oneOf('true', 'false'),
});

/** Build a synchronous ProjectTransition for the 5 operational control commands so HTTP/MCP/UI
 * execute through `stores.executeOnce` with full idempotency, version check, and typed events. */
export function buildControlCommandTransition(
  command: Command,
  actor: ActorContext,
): ProjectTransition | undefined {
  if (
    command.operation !== 'run.pause' &&
    command.operation !== 'run.resume' &&
    command.operation !== 'run.terminate' &&
    command.operation !== 'binding.release' &&
    command.operation !== 'binding.acquire'
  ) {
    return undefined;
  }

  return (tx) => {
    if (!command.run_id) {
      throw new ProtocolError('INVALID_ARGUMENT', `${command.operation} requires run_id.`);
    }
    const runId = command.run_id;

    if (command.operation === 'run.pause') {
      if (!actor.control_session_ref || command.binding_generation === null) {
        throw new ProtocolError('STALE_BINDING', 'run.pause requires an active control session and binding_generation.');
      }
      const res = pauseRunInTx(tx.sql, {
        run_id: runId,
        control_session_ref: actor.control_session_ref,
        binding_generation: command.binding_generation,
      });
      tx.events.append(
        'run.paused',
        pauseEventPayload,
        {
          run_id: res.run_id,
          intent: 'paused',
          lifecycle: res.lifecycle,
          wait_reason: res.wait_reason,
          in_flight_attempt_ids: res.draining_attempt_ids,
        },
        { reason_code: res.wait_reason ?? 'user_paused' },
      );
      return {
        run_id: res.run_id,
        intent: 'paused',
        lifecycle: res.lifecycle,
        wait_reason: res.wait_reason,
        in_flight_attempt_ids: res.draining_attempt_ids,
      };
    }

    if (command.operation === 'run.resume') {
      if (!actor.control_session_ref || command.binding_generation === null) {
        throw new ProtocolError('STALE_BINDING', 'run.resume requires an active control session and binding_generation.');
      }
      const res = resumeRunInTx(tx.sql, {
        run_id: runId,
        control_session_ref: actor.control_session_ref,
        binding_generation: command.binding_generation,
      });
      tx.events.append(
        'run.resumed',
        resumeEventPayload,
        {
          run_id: res.run_id,
          intent: 'running',
          binding_generation: res.binding_generation,
        },
      );
      return {
        run_id: res.run_id,
        intent: 'running',
        lifecycle: 'running',
        wait_reason: null,
      };
    }

    if (command.operation === 'run.terminate') {
      const args = command.arguments as {
        reason: { artifact: { digest: string; media_type: string; byte_length: string }; language: string | null };
        recovery_decision_receipt_id: string | null;
      };
      const reasonText = `user_terminated:${args.reason.artifact.digest}`;
      const res = terminateRunInTx(tx.sql, {
        run_id: runId,
        control_session_ref: actor.control_session_ref,
        binding_generation: command.binding_generation,
        recovery_decision_receipt_id: args.recovery_decision_receipt_id,
        redeemer_actor_ref: actor.actor_ref,
        reason: reasonText,
      });
      tx.events.append(
        'run.terminated',
        terminateEventPayload,
        {
          run_id: res.run_id,
          intent: 'terminated',
          obligation_ids: res.obligation_ids,
        },
        { reason_code: 'user_terminated', evidence: [args.reason.artifact] },
      );
      return {
        run_id: res.run_id,
        obligation_ids: res.obligation_ids,
      };
    }

    if (command.operation === 'binding.release') {
      const args = command.arguments as { mode: 'normal' | 'recovery'; decision_receipt_id: string | null };
      const res = releaseBindingInTx(tx.sql, {
        run_id: runId,
        mode: args.mode,
        control_session_ref: actor.control_session_ref,
        binding_generation: command.binding_generation,
        decision_receipt_id: args.decision_receipt_id,
        redeemer_actor_ref: actor.actor_ref,
      });
      tx.events.append(
        'binding.released',
        bindingReleaseEventPayload,
        {
          run_id: runId,
          generation: res.generation,
          mode: args.mode,
        },
      );
      return {
        generation: res.generation,
        status: 'released' as const,
      };
    }

    // binding.acquire — strictly requires authenticated control_session_ref matching args.control_session_ref!
    const args = command.arguments as { control_session_ref: string; resume: boolean };
    if (command.binding_generation === null) {
      throw new ProtocolError('STALE_BINDING', 'binding.acquire requires expected binding_generation.');
    }
    if (!actor.control_session_ref || actor.control_session_ref !== args.control_session_ref) {
      throw new ProtocolError('FORBIDDEN', 'binding.acquire requires an authenticated control_session_ref matching the requested session.');
    }
    const res = acquireBindingInTx(tx.sql, {
      run_id: runId,
      control_session_ref: args.control_session_ref,
      expected_generation: command.binding_generation,
      resume: args.resume,
    });
    tx.events.append(
      'binding.acquired',
      bindingAcquireEventPayload,
      {
        run_id: runId,
        generation: res.binding.generation,
        control_session_ref: res.binding.control_session_ref,
        reconnected: res.reconnected ? 'true' : 'false',
      },
    );
    return {
      generation: res.binding.generation,
      status: 'bound' as const,
    };
  };
}

export interface LiveAttemptProcessHandle {
  pid?: number | null;
  process_identity?: PersistedProcessIdentity | null;
  cancel?: () => Promise<{ cancelled: boolean; reason: string } | void>;
}

export const liveAttemptHandles = new Map<string, LiveAttemptProcessHandle>();

/** Register a live spawned attempt process/handle (capturing OS birth identity when available)
 * so termination obligations can safely kill its real process tree! */
export function registerLiveAttemptHandle(attemptId: string, handle: LiveAttemptProcessHandle): void {
  let processIdentity = handle.process_identity;
  if (processIdentity === undefined && typeof handle.pid === 'number' && Number.isSafeInteger(handle.pid) && handle.pid > 1) {
    processIdentity = inspectProcessBirth(handle.pid).identity;
  }
  liveAttemptHandles.set(attemptId, {
    ...handle,
    ...(processIdentity !== undefined ? { process_identity: processIdentity } : {}),
  });
}

export function unregisterLiveAttemptHandle(attemptId: string): void {
  liveAttemptHandles.delete(attemptId);
}

/** Test/restart helper: clears all in-memory live attempt handles (simulating service restart). */
export function clearLiveAttemptHandles(): void {
  liveAttemptHandles.clear();
}

export interface TerminationConsumptionResult {
  closed_obligation_ids: string[];
  still_open_obligation_ids: string[];
  terminated_attempt_ids: string[];
  settled_reservation_ids: string[];
}

/** Real consumer for durable termination cancellation obligations (`cancel_attempt:<attempt_id>`):
 * 1. Verifies exact OS process birth identity BEFORE signaling any PID (Item 06)!
 *    - Matching birth identity -> kills entire managed process tree & re-verifies absence before closing.
 *    - Missing process identity (and no live in-memory handle) -> FAILS CLOSED (stays unresolved, never blindly closes!).
 *    - Mismatched birth identity (PID reused by unrelated process) -> NEVER signals unrelated process; keeps obligation unresolved!
 * 2. Transitions `attempts`, `outbox`, and `execution_sessions` to terminal states ONLY after verified tree exit.
 * 3. Settles held `budget_reservations` (project_db) AND `account_reservations` (control_db) with terminal evidence! */
export async function consumeTerminationObligations(input: {
  project_db: Database.Database;
  control_db?: Database.Database | null;
  run_id?: string;
  control_root?: string | null;
  inspect_process?: (pid: number, controlRoot?: string | null) => ProcessBirthInspection;
  /** Optional commit wrapper (e.g. formal stdio MCP `withFormalServiceWriteFence`) invoked
   * ONLY around short post-cancel DB state updates so cancel/process-tree waits remain unlocked. */
  commit_under_write_lock?: <T>(fn: () => T) => Promise<T>;
}): Promise<TerminationConsumptionResult> {
  const commitUnderLock = <T>(fn: () => T): Promise<T> =>
    input.commit_under_write_lock
      ? input.commit_under_write_lock(fn)
      : withControlPlaneWriteLockAsync(input.control_root, async () => fn());
  const hasObs = Boolean(
    input.project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='external_effect_obligations'").get(),
  );
  if (!hasObs) {
    return { closed_obligation_ids: [], still_open_obligation_ids: [], terminated_attempt_ids: [], settled_reservation_ids: [] };
  }
  const inspectFn = input.inspect_process ?? inspectProcessBirth;

  const rows = (input.run_id
    ? input.project_db
        .prepare(
          `SELECT obligation_id, run_id, attempt_id, step_id, target_key, evidence_json
           FROM external_effect_obligations
           WHERE run_id=? AND status='unresolved' AND target_key LIKE 'cancel_attempt:%'`,
        )
        .all(input.run_id)
    : input.project_db
        .prepare(
          `SELECT obligation_id, run_id, attempt_id, step_id, target_key, evidence_json
           FROM external_effect_obligations
           WHERE status='unresolved' AND target_key LIKE 'cancel_attempt:%'`,
        )
        .all()) as Array<{
    obligation_id: string;
    run_id: string;
    attempt_id: string;
    step_id: string;
    target_key: string;
    evidence_json: string;
  }>;

  const closedIds: string[] = [];
  const stillOpenIds: string[] = [];
  const terminatedAttempts: string[] = [];
  const settledReservations: string[] = [];
  const hasOutbox = Boolean(
    input.project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbox'").get(),
  );

  for (const ob of rows) {
    let evidence: Record<string, unknown> = {};
    try { evidence = JSON.parse(ob.evidence_json) as Record<string, unknown>; } catch { /* ignore */ }
    const handle = liveAttemptHandles.get(ob.attempt_id);

    // Resolve persisted birth identity from obligation evidence -> outbox.guard_evidence -> live in-memory handle.
    let savedIdentity: PersistedProcessIdentity | null = isValidPersistedProcessIdentity(evidence.process_identity)
      ? evidence.process_identity
      : null;
    if (!savedIdentity && hasOutbox) {
      const outRow = input.project_db
        .prepare('SELECT guard_evidence FROM outbox WHERE attempt_id=?')
        .get(ob.attempt_id) as { guard_evidence: string | null } | undefined;
      if (outRow?.guard_evidence) {
        try {
          const g = JSON.parse(outRow.guard_evidence) as Record<string, unknown>;
          if (isValidPersistedProcessIdentity(g.process_identity)) {
            savedIdentity = g.process_identity;
          }
        } catch { /* ignore */ }
      }
    }
    if (!savedIdentity && isValidPersistedProcessIdentity(handle?.process_identity)) {
      savedIdentity = handle!.process_identity;
    }

    const pid =
      savedIdentity?.pid ??
      (typeof handle?.pid === 'number' && Number.isSafeInteger(handle.pid) ? handle.pid : null) ??
      (typeof evidence.pid === 'number' && Number.isSafeInteger(evidence.pid) ? evidence.pid : null);

    let cancelOutcome = 'no_live_handle';

    if (!handle && !savedIdentity) {
      // Case B (Item 06): No live in-memory handle AND missing persisted process birth identity ->
      // NEVER blindly signal an unverified PID or falsely mark verified_absent! Leave obligation unresolved.
      const checkedAt = new Date().toISOString();
      const stillOpen = await commitUnderLock(() =>
        atomic(input.project_db, () => {
          const upd = input.project_db
            .prepare("UPDATE external_effect_obligations SET evidence_json=? WHERE obligation_id=? AND status='unresolved'")
            .run(
              JSON.stringify({
                ...evidence,
                pid,
                last_check_outcome: 'unresolved_missing_process_identity',
                verified_process_absent: false,
                last_checked_at: checkedAt,
              }),
              ob.obligation_id,
            );
          return upd.changes === 1;
        }),
      );
      if (stillOpen) stillOpenIds.push(ob.obligation_id);
      continue;
    }

    if (handle?.cancel) {
      try {
        const res = await handle.cancel();
        cancelOutcome = res && 'reason' in res ? `handle_cancelled:${res.reason}` : 'handle_cancelled';
      } catch (err) {
        cancelOutcome = `handle_cancel_error:${err instanceof Error ? err.message : String(err)}`;
      }
    }

    if (savedIdentity) {
      const observed = inspectFn(savedIdentity.pid, input.control_root);
      if (observed.unverified) {
        const checkedAt = new Date().toISOString();
        const stillOpen = await commitUnderLock(() =>
          atomic(input.project_db, () => {
            const upd = input.project_db
              .prepare("UPDATE external_effect_obligations SET evidence_json=? WHERE obligation_id=? AND status='unresolved'")
              .run(
                JSON.stringify({
                  ...evidence,
                  pid: savedIdentity!.pid,
                  process_identity: savedIdentity,
                  last_check_outcome: 'unresolved_process_inspection_failed',
                  verified_process_absent: false,
                  last_checked_at: checkedAt,
                }),
                ob.obligation_id,
              );
            return upd.changes === 1;
          }),
        );
        if (stillOpen) stillOpenIds.push(ob.obligation_id);
        continue;
      }

      if (observed.identity && !matchesPersistedProcessIdentity(observed.identity, savedIdentity)) {
        // Case C (Item 06): PID now belongs to a DIFFERENT process birth identity!
        // NEVER signal the unrelated process; preserve obligation as `unresolved` with explicit mismatch evidence!
        const checkedAt = new Date().toISOString();
        const stillOpen = await commitUnderLock(() =>
          atomic(input.project_db, () => {
            const upd = input.project_db
              .prepare("UPDATE external_effect_obligations SET evidence_json=? WHERE obligation_id=? AND status='unresolved'")
              .run(
                JSON.stringify({
                  ...evidence,
                  pid: savedIdentity!.pid,
                  process_identity: savedIdentity,
                  observed_identity: observed.identity,
                  last_check_outcome: 'unresolved_process_identity_mismatch',
                  unrelated_process_spared: true,
                  verified_process_absent: false,
                  last_checked_at: checkedAt,
                }),
                ob.obligation_id,
              );
            return upd.changes === 1;
          }),
        );
        if (stillOpen) stillOpenIds.push(ob.obligation_id);
        continue;
      }

      if (observed.identity && matchesPersistedProcessIdentity(observed.identity, savedIdentity)) {
        // Case A (Item 06): Exact birth identity match -> kill ENTIRE managed process tree!
        await terminateProcessTree(savedIdentity.pid, 1500);
        if (savedIdentity.pgid > 1 && savedIdentity.pgid !== savedIdentity.pid && isProcessGroupAlive(savedIdentity.pgid)) {
          await terminateProcessTree(savedIdentity.pgid, 1000);
        }
        cancelOutcome = `${cancelOutcome};verified_identity_tree_killed:${savedIdentity.pid}`;
      } else if (observed.absent) {
        // Leader already exited; if it was its own detached process group leader (`pgid === pid`), reap any surviving children!
        if (savedIdentity.pgid === savedIdentity.pid && isProcessGroupAlive(savedIdentity.pgid)) {
          await terminateProcessTree(savedIdentity.pgid, 1500);
          cancelOutcome = `${cancelOutcome};reaped_orphaned_pgid:${savedIdentity.pgid}`;
        } else {
          cancelOutcome = `${cancelOutcome};verified_already_absent:${savedIdentity.pid}`;
        }
      }

      // Mandatory post-kill re-verification: BOTH leader identity AND detached process group MUST be absent!
      const after = inspectFn(savedIdentity.pid, input.control_root);
      const leaderStillSame = Boolean(after.identity && matchesPersistedProcessIdentity(after.identity, savedIdentity));
      const pgStillLive = savedIdentity.pgid === savedIdentity.pid && isProcessGroupAlive(savedIdentity.pgid);
      if (after.unverified || leaderStillSame || pgStillLive) {
        stillOpenIds.push(ob.obligation_id);
        continue;
      }
    } else if (pid !== null && handle) {
      // Live in-memory handle without native birth identity (fallback): inspect or fail closed if still running!
      await terminateProcessTree(pid, 1500);
      cancelOutcome = `${cancelOutcome};handle_tree_killed:${pid}`;
      if (isProcessGroupAlive(pid)) {
        stillOpenIds.push(ob.obligation_id);
        continue;
      }
    }

    const now = new Date().toISOString();
    const settlementBody = JSON.stringify({
      reason: 'run_terminated_cancelled',
      obligation_id: ob.obligation_id,
      attempt_id: ob.attempt_id,
      pid,
      cancel_outcome: cancelOutcome,
      verified_process_absent: true,
      settled_at: now,
    });
    const settlementResult = JSON.stringify({ status: 'settled', outcome: 'cancelled', verified_absent: true });

    const committed = await commitUnderLock(() => {
      const updated = atomic(input.project_db, () => {
        // Re-verify obligation is still unresolved under the write lock before mutating state
        // (another writer may have resolved or modified it while cancel/process-tree wait ran unlocked).
        const obUp = input.project_db
          .prepare("UPDATE external_effect_obligations SET status='verified_absent', evidence_json=?, resolved_at=? WHERE obligation_id=? AND status='unresolved'")
          .run(
            JSON.stringify({ ...evidence, cancel_outcome: cancelOutcome, pid, verified_process_absent: true, closed_at: now }),
            now,
            ob.obligation_id,
          );
        if (obUp.changes !== 1) return false;
        input.project_db
          .prepare("UPDATE attempts SET status='failed' WHERE attempt_id=? AND status IN ('prepared','active')")
          .run(ob.attempt_id);
        input.project_db
          .prepare("UPDATE outbox SET delivery='retired', wait_reason='terminated_cancelled', updated_at=? WHERE attempt_id=? AND delivery <> 'retired'")
          .run(now, ob.attempt_id);
        const attRow = input.project_db
          .prepare('SELECT execution_session_ref FROM attempts WHERE attempt_id=?')
          .get(ob.attempt_id) as { execution_session_ref: string } | undefined;
        if (attRow) {
          input.project_db
            .prepare("UPDATE execution_sessions SET status='closed' WHERE execution_session_ref=? AND status IN ('active','waiting','unknown')")
            .run(attRow.execution_session_ref);
        }
        input.project_db
          .prepare("UPDATE steps SET lifecycle='blocked', active_attempt_id=NULL, disposition='run_terminated' WHERE run_id=? AND node_id=? AND active_attempt_id=?")
          .run(ob.run_id, ob.step_id, ob.attempt_id);

        const hasBudget = Boolean(
          input.project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='budget_reservations'").get(),
        );
        if (hasBudget) {
          const resRows = input.project_db
            .prepare("SELECT reservation_id FROM budget_reservations WHERE attempt_id=? AND status='held'")
            .all(ob.attempt_id) as { reservation_id: string }[];
          for (const r of resRows) {
            input.project_db
              .prepare("UPDATE budget_reservations SET status='settled', phase='confirmed', settlement_body=?, settlement_result=? WHERE reservation_id=? AND status='held'")
              .run(settlementBody, settlementResult, r.reservation_id);
            settledReservations.push(r.reservation_id);
          }
        }
        return true;
      });
      if (!updated) return false;

      if (input.control_db) {
        const hasAcct = Boolean(
          input.control_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='account_reservations'").get(),
        );
        if (hasAcct) {
          atomic(input.control_db, () => {
            const resRows = input.control_db!
              .prepare("SELECT reservation_id FROM account_reservations WHERE attempt_id=? AND status='held'")
              .all(ob.attempt_id) as { reservation_id: string }[];
            for (const r of resRows) {
              input.control_db!
                .prepare("UPDATE account_reservations SET status='settled', phase='confirmed', settlement_body=?, settlement_result=? WHERE reservation_id=? AND status='held'")
                .run(settlementBody, settlementResult, r.reservation_id);
              if (!settledReservations.includes(r.reservation_id)) settledReservations.push(r.reservation_id);
            }
          });
        }
      }
      return true;
    });

    if (committed) {
      liveAttemptHandles.delete(ob.attempt_id);
      closedIds.push(ob.obligation_id);
      terminatedAttempts.push(ob.attempt_id);
    }
  }

  return {
    closed_obligation_ids: closedIds,
    still_open_obligation_ids: stillOpenIds,
    terminated_attempt_ids: terminatedAttempts,
    settled_reservation_ids: settledReservations,
  };
}

