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
import type { WorkerObservation, WorkerTarget } from '../domain/ports.ts';
import { canonicalDigest } from '../protocol/canonical-json.ts';
import { ProtocolError } from '../protocol/errors.ts';
import { atomic } from '../storage/project-store.ts';
import {
  ensureReviewDurabilityTables,
  recordReviewReceiptInTx,
} from './closeout.ts';
import { consumeTerminationObligations, type TerminationConsumptionResult } from './control.ts';
import { isValidPersistedProcessIdentity } from './process-identity.ts';
import { evaluatePendingStepPreconditionsInTx, recoverPendingPromotions } from './promotion.ts';

export interface ExternalEffectObligation {
  obligation_id: string;
  run_id: string;
  attempt_id: string;
  step_id: string;
  target_key: string;
  effect_kind: 'local_write' | 'remote_mutation' | 'promotion';
  status: 'unresolved' | 'verified_applied' | 'verified_absent' | 'resolved_manual';
}

export interface StartupReconciliationReport {
  run_id: string;
  promotions_completed: string[];
  promotions_conflicted: string[];
  promotions_rolled_back: string[];
  outbox_resolved: string[];
  outbox_unknown_held: string[];
  unresolved_effect_obligations: string[];
  discarded_reopened_steps: string[];
  windows_resumed: string[];
}

export function stepHasActiveWindowHold(project_db: Database.Database, run_id: string, step_id: string): boolean {
  const activeHolds = project_db
    .prepare("SELECT affected_step_ids_json FROM account_window_holds WHERE run_id=? AND status='waiting'")
    .all(run_id) as { affected_step_ids_json: string }[];
  for (const hold of activeHolds) {
    const steps = JSON.parse(hold.affected_step_ids_json) as string[];
    if (steps.includes(step_id)) return true;
  }
  return false;
}

export function stepHasRepeatedFaultBlock(project_db: Database.Database, run_id: string, step_id: string): boolean {
  const row = project_db
    .prepare('SELECT 1 AS ok FROM fault_counters WHERE run_id=? AND logical_node_id=? AND consecutive_no_progress >= 2 LIMIT 1')
    .get(run_id, step_id);
  return Boolean(row);
}

export function stepHasLiveAttempt(project_db: Database.Database, run_id: string, step_id: string): boolean {
  // Check ALL attempts belonging to (run_id, step_id), not only steps.active_attempt_id,
  // so a fault-stopped or cleared pointer can NEVER hide a still-live or unknown_delivery worker!
  const row = project_db
    .prepare(
      `SELECT 1 AS ok
       FROM attempts a
       LEFT JOIN outbox o ON o.attempt_id = a.attempt_id
       WHERE a.run_id = ? AND a.step_id = ?
         AND (a.status IN ('prepared','active') OR o.delivery IN ('sending','acknowledged','unknown_delivery'))
       LIMIT 1`,
    )
    .get(run_id, step_id);
  return Boolean(row);
}

export function isTransientRecoverableDisposition(disposition: string | null): boolean {
  if (disposition === null) return true;
  if (disposition.startsWith('waiting:')) return true;
  if (disposition.startsWith('reconciled_')) return true;
  return (
    disposition === 'effect_unresolved' ||
    disposition === 'repeated_fault_stopped' ||
    disposition === 'discarded_replay_ready' ||
    disposition === 'revision_adopted' ||
    disposition === 'effect_reconciled' ||
    disposition === 'drained_during_pause'
  );
}

/** Authoritative step-unblock evaluator used by EVERY recovery/hold/revision path so a step:
 * 1. NEVER unblocks while the run is terminal (`completed`/`terminated`).
 * 2. NEVER clears unrelated manual/business blockers (e.g. `path_conflict`, `effect_verified_applied_awaiting_continuation`, `changes_requested`).
 * 3. NEVER unblocks while any unresolved external effect, active account-window hold, repeated-fault stop,
 *    or live active/unknown attempt still fences it.
 * 4. NEVER strands permanently when multiple transient blockers (e.g. effect obligation + window hold) clear in any order!
 * 5. NEVER becomes `ready` prematurely if its dependency/promotion checkpoints aren't satisfied (transitions to `pending` instead!). */
export function recomputeStepLifecycleAfterUnblockInTx(
  project_db: Database.Database,
  run_id: string,
  step_id: string,
  resolvedDisposition: string | null,
): { unblocked: boolean; lifecycle: string } {
  const run = project_db.prepare('SELECT intent FROM runs WHERE run_id=?').get(run_id) as { intent: string } | undefined;
  const step = project_db
    .prepare('SELECT lifecycle, dependencies, promotions, active_attempt_id, disposition FROM steps WHERE run_id=? AND node_id=?')
    .get(run_id, step_id) as
    | { lifecycle: string; dependencies: string; promotions: string; active_attempt_id: string | null; disposition: string | null }
    | undefined;
  if (!run || !step) return { unblocked: false, lifecycle: step?.lifecycle ?? 'missing' };
  if (step.lifecycle === 'completed') return { unblocked: false, lifecycle: 'completed' };
  if (run.intent === 'completed' || run.intent === 'terminated') {
    return { unblocked: false, lifecycle: step.lifecycle };
  }

  // NEVER clear an unrelated persistent blocker (e.g. path_conflict, verified_applied continuation hold, manual_hold)!
  if (step.lifecycle === 'blocked' && !isTransientRecoverableDisposition(step.disposition)) {
    return { unblocked: false, lifecycle: step.lifecycle };
  }

  // Re-evaluate every independent blocker deterministically (never relies on fragile disposition string matching!).
  const hasUnresolvedEffect = Boolean(
    project_db
      .prepare("SELECT 1 AS ok FROM external_effect_obligations WHERE run_id=? AND step_id=? AND status='unresolved' LIMIT 1")
      .get(run_id, step_id),
  );
  if (hasUnresolvedEffect) {
    project_db
      .prepare("UPDATE steps SET lifecycle='blocked', disposition='effect_unresolved' WHERE run_id=? AND node_id=?")
      .run(run_id, step_id);
    return { unblocked: false, lifecycle: 'blocked' };
  }

  if (stepHasRepeatedFaultBlock(project_db, run_id, step_id)) {
    project_db
      .prepare("UPDATE steps SET lifecycle='blocked', disposition='repeated_fault_stopped' WHERE run_id=? AND node_id=?")
      .run(run_id, step_id);
    return { unblocked: false, lifecycle: 'blocked' };
  }

  if (stepHasActiveWindowHold(project_db, run_id, step_id)) {
    project_db
      .prepare("UPDATE steps SET lifecycle='blocked', disposition='waiting:account_window' WHERE run_id=? AND node_id=?")
      .run(run_id, step_id);
    return { unblocked: false, lifecycle: 'blocked' };
  }

  if (stepHasLiveAttempt(project_db, run_id, step_id)) {
    return { unblocked: false, lifecycle: step.lifecycle };
  }

  // Verify dependency & promotion checkpoints before deciding between 'ready' vs 'pending'!
  const depsList = JSON.parse(step.dependencies) as string[];
  const promosList = JSON.parse(step.promotions) as string[];
  const checkpoints = project_db
    .prepare('SELECT node_id, kind FROM step_checkpoints WHERE run_id=?')
    .all(run_id) as { node_id: string; kind: 'completion' | 'promotion' }[];
  const completed = new Set(checkpoints.filter((c) => c.kind === 'completion').map((c) => c.node_id));
  const promoted = new Set(checkpoints.filter((c) => c.kind === 'promotion').map((c) => c.node_id));
  const eligibleNow = depsList.every((d) => completed.has(d)) && promosList.every((p) => promoted.has(p));
  const nextLifecycle = eligibleNow ? 'ready' : 'pending';

  project_db
    .prepare('UPDATE steps SET lifecycle=?, active_attempt_id=NULL, disposition=? WHERE run_id=? AND node_id=?')
    .run(nextLifecycle, resolvedDisposition, run_id, step_id);
  return { unblocked: true, lifecycle: nextLifecycle };
}

export function recordExternalEffectObligationInTx(
  project_db: Database.Database,
  input: {
    run_id: string;
    attempt_id: string;
    step_id: string;
    target_key: string;
    effect_kind: 'local_write' | 'remote_mutation' | 'promotion';
    evidence: Record<string, unknown>;
  },
): ExternalEffectObligation {
  const obligationId = randomUUID();
  const now = new Date().toISOString();
  project_db
    .prepare(
      `INSERT INTO external_effect_obligations(obligation_id, run_id, attempt_id, step_id, target_key, effect_kind, status, evidence_json, created_at, resolved_at)
       VALUES(?,?,?,?,?,?,'unresolved',?,?,NULL)`,
    )
    .run(obligationId, input.run_id, input.attempt_id, input.step_id, input.target_key, input.effect_kind, JSON.stringify(input.evidence), now);

  // Fence the step immediately in the same atomic transaction so unsafe blind replay is blocked until reconciled!
  project_db
    .prepare("UPDATE steps SET lifecycle='blocked', disposition='effect_unresolved' WHERE run_id=? AND node_id=?")
    .run(input.run_id, input.step_id);

  return {
    obligation_id: obligationId,
    run_id: input.run_id,
    attempt_id: input.attempt_id,
    step_id: input.step_id,
    target_key: input.target_key,
    effect_kind: input.effect_kind,
    status: 'unresolved',
  };
}

export function recordExternalEffectObligation(input: {
  project_db: Database.Database;
  run_id: string;
  attempt_id: string;
  step_id: string;
  target_key: string;
  effect_kind: 'local_write' | 'remote_mutation' | 'promotion';
  evidence: Record<string, unknown>;
}): ExternalEffectObligation {
  return atomic(input.project_db, () => recordExternalEffectObligationInTx(input.project_db, input));
}

export function resolveExternalEffectObligation(input: {
  project_db: Database.Database;
  obligation_id: string;
  resolution: 'verified_applied' | 'verified_absent' | 'resolved_manual';
  evidence: Record<string, unknown>;
}): ExternalEffectObligation {
  const now = new Date().toISOString();
  return atomic(input.project_db, () => {
    const row = input.project_db
      .prepare('SELECT * FROM external_effect_obligations WHERE obligation_id=?')
      .get(input.obligation_id) as ExternalEffectObligation | undefined;
    if (!row) throw new ProtocolError('INVALID_ARGUMENT', 'External effect obligation not found.');
    if (row.status !== 'unresolved') {
      throw new ProtocolError('CONFLICT', `External effect obligation is already ${row.status}.`);
    }
    input.project_db
      .prepare('UPDATE external_effect_obligations SET status=?, evidence_json=?, resolved_at=? WHERE obligation_id=?')
      .run(input.resolution, JSON.stringify(input.evidence), now, input.obligation_id);

    // CRITICAL REPLAY-SAFETY INVARIANT:
    // - If `verified_applied`: the external side effect ALREADY HAPPENED! Retain a replay fence on the step
    //   (`effect_verified_applied_awaiting_continuation`) so a fresh replacement attempt CANNOT repeat the mutation!
    // - Only `verified_absent` or `resolved_manual` permits retiring the uncertain attempt and recomputing unblock!
    if (input.resolution === 'verified_applied') {
      input.project_db
        .prepare("UPDATE steps SET lifecycle='blocked', disposition='effect_verified_applied_awaiting_continuation' WHERE run_id=? AND node_id=?")
        .run(row.run_id, row.step_id);
      return { ...row, status: input.resolution };
    }

    const remainingForAttempt = (input.project_db
      .prepare("SELECT COUNT(*) AS cnt FROM external_effect_obligations WHERE run_id=? AND attempt_id=? AND status='unresolved'")
      .get(row.run_id, row.attempt_id) as { cnt: number }).cnt;
    if (remainingForAttempt === 0) {
      input.project_db
        .prepare("UPDATE outbox SET delivery='retired', wait_reason=?, updated_at=? WHERE attempt_id=? AND delivery='unknown_delivery'")
        .run(`effect_${input.resolution}`, now, row.attempt_id);
      input.project_db
        .prepare("UPDATE attempts SET status='failed' WHERE attempt_id=? AND status='active' AND NOT EXISTS (SELECT 1 FROM outbox WHERE attempt_id=attempts.attempt_id AND delivery IN ('sending','acknowledged'))")
        .run(row.attempt_id);
    }

    recomputeStepLifecycleAfterUnblockInTx(input.project_db, row.run_id, row.step_id, 'effect_reconciled');
    return { ...row, status: input.resolution };
  });
}

function normalizeEffectTarget(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+/g, '/')
    .replace(/\/+$/, '');
}

/** True when two write/effect target keys match exactly or stand in a parent/child path containment relationship. */
export function targetsOverlap(a: string, b: string): boolean {
  const na = normalizeEffectTarget(a);
  const nb = normalizeEffectTarget(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  return na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

/** Find ALL unresolved external-effect obligations across the ENTIRE project (same run OR predecessor runs!)
 * whose target overlaps any of `candidate_targets` (excluding termination `cancel_attempt:*` obligations). */
export function findConflictingUnresolvedEffects(
  project_db: Database.Database,
  candidate_targets: readonly string[],
): Array<{ obligation_id: string; run_id: string; step_id: string; target_key: string; effect_kind: string }> {
  if (candidate_targets.length === 0) return [];
  const hasTbl = Boolean(
    project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='external_effect_obligations'").get(),
  );
  if (!hasTbl) return [];
  const allUnresolved = project_db
    .prepare(
      `SELECT obligation_id, run_id, step_id, target_key, effect_kind
       FROM external_effect_obligations
       WHERE status='unresolved' AND target_key NOT LIKE 'cancel_attempt:%'`,
    )
    .all() as Array<{ obligation_id: string; run_id: string; step_id: string; target_key: string; effect_kind: string }>;

  return allUnresolved.filter((ob) => candidate_targets.some((t) => targetsOverlap(ob.target_key, t)));
}

/** Enforce EFFECT_UNRESOLVED fence before any replay or fresh attempt on a step, across:
 * 1. Direct unresolved obligations on `(run_id, step_id)`, AND
 * 2. Overlapping (exact / parent / child) unresolved target obligations from ANY step or predecessor run!
 * Unrelated targets remain free to proceed! */
export function assertNoUnresolvedEffects(
  project_db: Database.Database,
  run_id: string,
  step_id: string,
  candidate_targets: readonly string[] = [],
): void {
  const hasTbl = Boolean(
    project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='external_effect_obligations'").get(),
  );
  if (!hasTbl) return;
  const direct = project_db
    .prepare(
      `SELECT obligation_id, target_key
       FROM external_effect_obligations
       WHERE run_id=? AND step_id=? AND status='unresolved'`,
    )
    .all(run_id, step_id) as { obligation_id: string; target_key: string }[];
  const overlapping = findConflictingUnresolvedEffects(project_db, candidate_targets);
  const combined = new Map<string, string>();
  for (const d of direct) combined.set(d.obligation_id, d.target_key);
  for (const o of overlapping) combined.set(o.obligation_id, o.target_key);
  if (combined.size > 0) {
    throw new ProtocolError(
      'EFFECT_UNRESOLVED',
      `Step "${step_id}" is fenced by ${combined.size} unresolved external effect obligation(s): ${[...combined.values()].join(', ')}`,
    );
  }
}

/** Schedule a dependency-aware account quota/outage wait (e.g. fixed 5-hour account window).
 * Blocks ONLY the specified non-completed steps using that account; independent steps stay runnable! */
export function scheduleAccountWindowWait(input: {
  project_db: Database.Database;
  run_id: string;
  account_group_id: string;
  reason: 'quota_5h_window' | 'network_outage' | 'rate_limited' | 'service_unavailable';
  window_reset_at: string;
  affected_step_ids: readonly string[];
}): { hold_id: string; held_steps: string[]; window_reset_at: string } {
  if (!Number.isFinite(Date.parse(input.window_reset_at))) {
    throw new ProtocolError('INVALID_ARGUMENT', 'window_reset_at must be a valid ISO timestamp.');
  }
  const holdId = randomUUID();
  const now = new Date().toISOString();
  const stepIds = [...new Set(input.affected_step_ids)].sort();

  atomic(input.project_db, () => {
    input.project_db
      .prepare(
        `INSERT INTO account_window_holds(hold_id, run_id, account_group_id, reason, window_reset_at, affected_step_ids_json, status, created_at, resumed_at)
         VALUES(?,?,?,?,?,?,'waiting',?,NULL)`,
      )
      .run(holdId, input.run_id, input.account_group_id, input.reason, input.window_reset_at, JSON.stringify(stepIds), now);

    for (const stepId of stepIds) {
      input.project_db
        .prepare("UPDATE steps SET lifecycle='blocked', disposition=? WHERE run_id=? AND node_id=? AND lifecycle IN ('ready','pending')")
        .run(`waiting:${input.reason}:${input.window_reset_at}`, input.run_id, stepId);
    }
  });

  return { hold_id: holdId, held_steps: stepIds, window_reset_at: input.window_reset_at };
}

/** Automatically resume steps whose 5-hour account window / outage backoff has elapsed!
 * Uses shared `recomputeStepLifecycleAfterUnblockInTx` so steps NEVER strand when multiple blockers
 * clear in any order AND NEVER jump from `pending` to `ready` before predecessors complete! */
export function resumeExpiredAccountWindows(input: {
  project_db: Database.Database;
  run_id: string;
  now_iso?: string;
}): { resumed_hold_ids: string[]; resumed_steps: string[] } {
  const nowIso = input.now_iso ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const activeHolds = input.project_db
    .prepare("SELECT hold_id, window_reset_at, affected_step_ids_json FROM account_window_holds WHERE run_id=? AND status='waiting'")
    .all(input.run_id) as { hold_id: string; window_reset_at: string; affected_step_ids_json: string }[];

  const resumedHoldIds: string[] = [];
  const resumedSteps: string[] = [];

  atomic(input.project_db, () => {
    const candidateSteps = new Set<string>();
    for (const hold of activeHolds) {
      if (Date.parse(hold.window_reset_at) > nowMs) continue;
      input.project_db
        .prepare("UPDATE account_window_holds SET status='resumed', resumed_at=? WHERE hold_id=? AND status='waiting'")
        .run(nowIso, hold.hold_id);
      resumedHoldIds.push(hold.hold_id);
      const steps = JSON.parse(hold.affected_step_ids_json) as string[];
      for (const stepId of steps) candidateSteps.add(stepId);
    }

    for (const stepId of candidateSteps) {
      const res = recomputeStepLifecycleAfterUnblockInTx(input.project_db, input.run_id, stepId, null);
      if (res.unblocked) resumedSteps.push(stepId);
    }
  });

  return { resumed_hold_ids: resumedHoldIds, resumed_steps: [...new Set(resumedSteps)].sort() };
}

/** Resolve concrete file write targets for an interrupted attempt from durable project records
 * (`attempts.input_manifest`, `attempts.task_packet`, `runs.frozen_body`, `promotions`, `definition_revisions`)
 * so successor-run conflict checks match exact, parent, and child paths instead of only an attempt ID (Item 07)! */
export function resolveAttemptWriteTargetsInTx(
  db: Database.Database,
  runId: string,
  attemptId: string,
  stepId: string,
): string[] {
  const targets = new Set<string>();
  const addList = (val: unknown): void => {
    if (!Array.isArray(val)) return;
    for (const item of val) {
      if (typeof item === 'string') {
        const norm = normalizeEffectTarget(item);
        if (norm) targets.add(norm);
      }
    }
  };

  const attRow = db
    .prepare('SELECT input_manifest, task_packet FROM attempts WHERE attempt_id=?')
    .get(attemptId) as { input_manifest: string; task_packet: string } | undefined;
  if (attRow) {
    for (const raw of [attRow.input_manifest, attRow.task_packet]) {
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        addList(parsed.allowed_paths);
        addList(parsed.write_paths);
        addList(parsed.target_paths);
        addList(parsed.targets);
      } catch { /* ignore */ }
    }
  }

  const runRow = db
    .prepare('SELECT frozen_body FROM runs WHERE run_id=?')
    .get(runId) as { frozen_body: string } | undefined;
  if (runRow) {
    try {
      const frozen = JSON.parse(runRow.frozen_body) as {
        cards?: Array<{ step_id?: string; card_id?: string; allowed_paths?: unknown }>;
        steps?: Array<{ id?: string; step_id?: string; node_id?: string; allowed_paths?: unknown }>;
      };
      if (Array.isArray(frozen.cards)) {
        for (const c of frozen.cards) {
          if (c.step_id === stepId || c.card_id === stepId) addList(c.allowed_paths);
        }
      }
      if (Array.isArray(frozen.steps)) {
        for (const s of frozen.steps) {
          if (s.id === stepId || s.step_id === stepId || s.node_id === stepId) addList(s.allowed_paths);
        }
      }
    } catch { /* ignore */ }
  }

  const hasPromos = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='promotions'").get(),
  );
  if (hasPromos) {
    const promoRows = db
      .prepare('SELECT payload_json, applied_paths_json FROM promotions WHERE run_id=? AND attempt_id=?')
      .all(runId, attemptId) as Array<{ payload_json: string; applied_paths_json: string }>;
    for (const pr of promoRows) {
      try {
        addList(JSON.parse(pr.applied_paths_json));
      } catch { /* ignore */ }
      try {
        const payload = JSON.parse(pr.payload_json) as { entries?: Array<{ path?: string }> };
        if (Array.isArray(payload.entries)) {
          addList(payload.entries.map((e) => e.path));
        }
      } catch { /* ignore */ }
    }
  }

  const hasDefs = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='definition_revisions'").get(),
  );
  if (hasDefs && targets.size === 0) {
    // Only read `definition_revisions` pinned to this run's approved snapshot/approval state_version (never unapproved latest!)
    const runMeta = db
      .prepare('SELECT snapshot_id, approval_id FROM runs WHERE run_id=?')
      .get(runId) as { snapshot_id: string; approval_id: string } | undefined;
    let boundStateVersion: number | null = null;
    if (runMeta) {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='approvals'").get()) {
        const a = db.prepare('SELECT state_version FROM approvals WHERE approval_id=? LIMIT 1').get(runMeta.approval_id) as { state_version: number } | undefined;
        if (a && a.state_version > 0) boundStateVersion = a.state_version;
      }
      if (boundStateVersion === null && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='plan_snapshots'").get()) {
        const s = db.prepare('SELECT state_version FROM plan_snapshots WHERE snapshot_id=? LIMIT 1').get(runMeta.snapshot_id) as { state_version: number } | undefined;
        if (s && s.state_version > 0) boundStateVersion = s.state_version;
      }
      if (boundStateVersion === null && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='design_bundles'").get()) {
        const b = db.prepare('SELECT state_version FROM design_bundles WHERE bundle_id=? OR digest=? LIMIT 1').get(runMeta.snapshot_id, runMeta.snapshot_id) as { state_version: number } | undefined;
        if (b && b.state_version > 0) boundStateVersion = b.state_version;
      }
    }
    if (boundStateVersion !== null) {
      const defRow = db
        .prepare('SELECT body FROM definition_revisions WHERE entity_id=? AND state_version <= ? ORDER BY state_version DESC, revision DESC LIMIT 1')
        .get(stepId, boundStateVersion) as { body: string } | undefined;
      if (defRow) {
        try {
          const parsed = JSON.parse(defRow.body) as { allowed_paths?: unknown };
          addList(parsed.allowed_paths);
        } catch { /* ignore */ }
      }
    }
  }

  return [...targets].sort();
}

export function recordInterruptedWriteObligationsInTx(
  db: Database.Database,
  input: {
    run_id: string;
    attempt_id: string;
    step_id: string;
    fallback_target_key: string;
    reason: string;
  },
): string[] {
  const concreteTargets = resolveAttemptWriteTargetsInTx(db, input.run_id, input.attempt_id, input.step_id);
  const targetsToRecord = concreteTargets.length > 0 ? concreteTargets : [input.fallback_target_key];
  const effectKind: 'local_write' | 'remote_mutation' = concreteTargets.length > 0 ? 'local_write' : 'remote_mutation';
  const ids: string[] = [];

  for (const targetKey of targetsToRecord) {
    const existing = db
      .prepare("SELECT obligation_id FROM external_effect_obligations WHERE run_id=? AND attempt_id=? AND target_key=? AND status='unresolved'")
      .get(input.run_id, input.attempt_id, targetKey) as { obligation_id: string } | undefined;
    if (existing) {
      ids.push(existing.obligation_id);
    } else {
      const ob = recordExternalEffectObligationInTx(db, {
        run_id: input.run_id,
        attempt_id: input.attempt_id,
        step_id: input.step_id,
        target_key: targetKey,
        effect_kind: effectKind,
        evidence: {
          reason: input.reason,
          attempt_id: input.attempt_id,
          step_id: input.step_id,
          resolved_write_targets: concreteTargets,
        },
      });
      ids.push(ob.obligation_id);
    }
  }
  return ids;
}

/** Real installed-service side-effect risk detector (Item 07):
 * Evaluates an interrupted in-flight attempt from durable SQLite state without requiring a test callback.
 * - Read-only steps (`steps.mode === 'read'`) carry no formal write risk (`false`).
 * - Write steps (`steps.mode === 'write'`) carry side-effect risk (`true`) UNLESS durable `outbox.guard_evidence`
 *   proves BOTH strict isolated-workspace containment (`execution_mode === 'isolated_local_workspace'`) AND either
 *   `launch_stage === 'not_sent'` OR a verified persisted OS `process_identity` (so formal root was never written directly
 *   and the isolated worker tree is safely trackable!). */
export function inferInterruptedAttemptExternalEffect(
  project_db: Database.Database,
  run_id: string,
  _attempt_id: string,
  step_id: string,
  guard_evidence_json: string | null,
): boolean {
  const stepRow = project_db
    .prepare('SELECT mode FROM steps WHERE run_id=? AND node_id=?')
    .get(run_id, step_id) as { mode: string } | undefined;
  if (stepRow?.mode === 'read') return false;

  if (guard_evidence_json) {
    try {
      const guard = JSON.parse(guard_evidence_json) as Record<string, unknown>;
      if (guard.has_external_effect === true) return true;
      if (guard.execution_mode === 'isolated_local_workspace') {
        if (guard.launch_stage === 'not_sent') return false;
        if (
          typeof guard.owner_instance_id === 'string' &&
          guard.owner_instance_id.length > 0 &&
          isValidPersistedProcessIdentity(guard.process_identity)
        ) {
          return false;
        }
      }
    } catch {
      return true;
    }
  }
  return true;
}

/** Unified crash/restart reconciliation orchestrator across send, promotion, discard, and account-window boundaries:
 * 1. Recovers interrupted promotions atomically (preserving intervening edits & restoring card/step/checkpoint state).
 * 2. Transitions in-flight 'sending' outbox rows to 'unknown_delivery' atomically and queries worker instead of resending.
 * 3. Creates EFFECT_UNRESOLVED obligations when uncertain or failed delivery involves side-effecting writes
 *    (using real SQLite-backed detection by default in the installed service, with optional override for tests).
 * 4. Reopens discarded attempts ONLY when no unresolved effect/hold/fault blocks that step AND predecessors are satisfied.
 * 5. Resumes any elapsed 5-hour account-window holds. */
