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

import {
  recomputeStepLifecycleAfterUnblockInTx,
  recordInterruptedWriteObligationsInTx,
  resolveAttemptWriteTargetsInTx,
} from './recovery-obligations.ts';

export function reconcileOrphanedBudgetHolds(
  project_db: Database.Database,
  control_db?: Database.Database | null,
  options?: { is_startup?: boolean; current_instance_id?: string | null },
): string[] {
  const hasBudget = Boolean(
    project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='budget_reservations'").get(),
  );
  if (!hasBudget) return [];
  const hasAcct = Boolean(
    control_db &&
    control_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='account_reservations'").get(),
  );
  const hasOutbox = Boolean(
    project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbox'").get(),
  );
  const hasReviewOutbox = Boolean(
    project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_outbox'").get(),
  );
  const hasAttempts = Boolean(
    project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='attempts'").get(),
  );
  const hasExecSessions = Boolean(
    project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='execution_sessions'").get(),
  );
  const hasUsageEntries = Boolean(
    project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_entries'").get(),
  );

  const projectIdRow = Boolean(
    project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_meta'").get(),
  )
    ? (project_db.prepare('SELECT project_id FROM project_meta WHERE singleton=1').get() as { project_id: string } | undefined)
    : undefined;
  const projectId = projectIdRow?.project_id ?? null;

  const isOwnedByOtherOrStartup = (admissionBodyJson: string | null, explicitOwner?: string | null): boolean => {
    if (options?.is_startup) return true;
    if (!options?.current_instance_id) return false;
    if (typeof explicitOwner === 'string' && explicitOwner.length > 0) {
      return explicitOwner !== options.current_instance_id;
    }
    if (!admissionBodyJson) return false;
    try {
      const body = JSON.parse(admissionBodyJson) as { owner_instance_id?: unknown };
      return typeof body.owner_instance_id === 'string' && body.owner_instance_id !== options.current_instance_id;
    } catch {
      return false;
    }
  };

  /** Atomically settle an already-dispatched or acknowledged independent review hold ONCE across BOTH DBs
   * (NEVER releasing/refunding quota for a review call that was already sent!).
   * C1-RECOVERY-COMMIT + C2-ISOLATION-ON-REOPEN: executes `execution_sessions` update (preserving native_session_id
   * & isolation_evidence), `budget_reservations` settlement, `usage_entries` insert, `review_receipts` insert (WITH
   * full verdict_json!), and `review_outbox` retirement ALL inside ONE single atomic project SQLite transaction! */
  const settleDispatchedReviewOnce = (args: {
    reservation_id: string;
    attempt_id: string;
    run_id: string;
    project_id: string;
    step_id: string;
    card_id: string;
    stage: 'internal_independent' | 'external_reviewer';
    implementer_attempt_id: string;
    implementer_session_ref: string | null;
    candidate_digest: string | null;
    reviewer_adapter_id: string;
    reviewer_session_ref: string;
    model: string;
    worker_status: 'completed' | 'failed' | 'timed_out' | 'cancelled' | 'error';
    outcome: 'passed' | 'changes_required' | 'insufficient_evidence' | 'unavailable' | 'timed_out' | 'invalid_output' | 'error';
    duration_ms: number;
    usage: {
      input_tokens?: number | null;
      output_tokens?: number | null;
      cached_input_tokens?: number | null;
      total_tokens?: number | null;
      meter_source?: string;
    } | null;
    summary: string | null;
    native_session_id?: string | null;
    native_turn_id?: string | null;
    isolation_evidence?: Record<string, unknown> | null;
    verdict_json?: string | null;
    persist_receipt: boolean;
  }): boolean => {
    if (args.persist_receipt && args.candidate_digest) {
      ensureReviewDurabilityTables(project_db);
    }
    const now = new Date().toISOString();
    const usageRecord = args.usage
      ? {
          input_tokens: args.usage.input_tokens ?? null,
          output_tokens: args.usage.output_tokens ?? null,
          cached_input_tokens: args.usage.cached_input_tokens ?? null,
          total_tokens: args.usage.total_tokens ?? null,
          meter_source: args.usage.meter_source ?? 'unknown',
        }
      : {
          input_tokens: null,
          output_tokens: null,
          cached_input_tokens: null,
          total_tokens: null,
          meter_source: 'unknown',
        };
    const settlementObj = {
      attempt_id: args.attempt_id,
      run_id: args.run_id,
      step_id: `${args.step_id}:${args.stage}`,
      session_ref: args.reviewer_session_ref,
      adapter_id: args.reviewer_adapter_id,
      model: args.model,
      worker_status: args.worker_status,
      exit_code: args.worker_status === 'completed' ? 0 : null,
      duration_ms: Math.max(0, Math.floor(args.duration_ms)),
      native_session_id: args.native_session_id ?? null,
      native_turn_id: args.native_turn_id ?? null,
      predecessor_attempt_id: args.implementer_attempt_id,
      usage: usageRecord,
      ...(args.isolation_evidence && typeof args.isolation_evidence === 'object'
        ? { isolation_evidence: args.isolation_evidence }
        : {}),
      settled_at: now,
    };
    const settlementBody = JSON.stringify(settlementObj);
    const settlementResult = JSON.stringify({
      status: 'settled',
      worker_status: args.worker_status,
      duration_ms: settlementObj.duration_ms,
      total_tokens: usageRecord.total_tokens,
      meter_source: usageRecord.meter_source,
    });
    const usageDigest = canonicalDigest({
      kind: 'attempt_meter_settlement',
      project_id: args.project_id,
      run_id: args.run_id,
      attempt_id: args.attempt_id,
    });

    const changedProj = atomic(project_db, () => {
      if (hasExecSessions) {
        const existsSess = project_db
          .prepare('SELECT 1 FROM execution_sessions WHERE execution_session_ref=? LIMIT 1')
          .get(args.reviewer_session_ref);
        if (existsSess) {
          project_db
            .prepare(
              `UPDATE execution_sessions
               SET status='closed',
                   native_session_id=COALESCE(?, native_session_id),
                   native_turn_id=COALESCE(?, native_turn_id),
                   evidence=?
               WHERE execution_session_ref=?`,
            )
            .run(
              args.native_session_id ?? null,
              args.native_turn_id ?? args.attempt_id,
              JSON.stringify([settlementObj]),
              args.reviewer_session_ref,
            );
        } else {
          project_db
            .prepare(
              `INSERT OR IGNORE INTO execution_sessions(
                 execution_session_ref, run_id, worker_route_id, execution_environment_id,
                 launch_binding_generation, native_session_id, native_thread_id, native_turn_id,
                 native_request_id, status, evidence)
               VALUES(?,?,?,'local',1,?,NULL,?,NULL,'closed',?)`,
            )
            .run(
              args.reviewer_session_ref,
              args.run_id,
              args.reviewer_adapter_id,
              args.native_session_id ?? null,
              args.native_turn_id ?? args.attempt_id,
              JSON.stringify([settlementObj]),
            );
        }
      }
      const up = project_db
        .prepare(
          `UPDATE budget_reservations
           SET status='settled', phase='confirmed', settlement_body=?, settlement_result=?, blocked_reason=NULL
           WHERE reservation_id=? AND status='held'`,
        )
        .run(settlementBody, settlementResult, args.reservation_id);
      if (hasUsageEntries) {
        const exists = project_db
          .prepare("SELECT 1 FROM usage_entries WHERE kind='meter' AND original_digest=?")
          .get(usageDigest);
        if (!exists) {
          project_db
            .prepare(
              `INSERT INTO usage_entries(entry_id, kind, original_digest, original_receipt, collected_attempt_id, native_key, observation, raw_data, details, validation_reason, observed_by, recorded_at)
               VALUES(?,'meter',?,?,?,?,?,?,?,NULL,?,?)`,
            )
            .run(
              randomUUID(),
              usageDigest,
              JSON.stringify({ digest: usageDigest, byte_length: String(settlementBody.length), media_type: 'application/json' }),
              args.attempt_id,
              args.native_turn_id ?? args.native_session_id ?? args.attempt_id,
              JSON.stringify(usageRecord),
              settlementBody,
              JSON.stringify({
                model: args.model,
                duration_ms: settlementObj.duration_ms,
                worker_status: args.worker_status,
                meter_source: usageRecord.meter_source,
                unknown_fields: usageRecord.total_tokens === null ? ['total_tokens'] : [],
              }),
              args.reviewer_adapter_id,
              now,
            );
        }
      }
      if (args.persist_receipt && args.candidate_digest) {
        recordReviewReceiptInTx(project_db, {
          review_id: args.attempt_id,
          project_id: args.project_id,
          run_id: args.run_id,
          card_id: args.card_id,
          step_id: args.step_id,
          implementer_attempt_id: args.implementer_attempt_id,
          implementer_session_ref: args.implementer_session_ref,
          candidate_digest: args.candidate_digest,
          stage: args.stage,
          reviewer_adapter_id: args.reviewer_adapter_id,
          reviewer_session_ref: args.reviewer_session_ref,
          outcome: args.outcome,
          summary: args.summary,
          verdict_json: args.verdict_json ?? null,
        });
      }
      if (hasReviewOutbox) {
        project_db
          .prepare("UPDATE review_outbox SET delivery='retired', updated_at=? WHERE review_id=?")
          .run(now, args.attempt_id);
      }
      return up.changes === 1;
    });

    if (hasAcct && control_db) {
      atomic(control_db, () => {
        control_db
          .prepare(
            `UPDATE account_reservations
             SET status='settled', phase='confirmed', settlement_body=?, settlement_result=?, blocked_reason=NULL
             WHERE attempt_id=? AND status='held'`,
          )
          .run(settlementBody, settlementResult, args.attempt_id);
      });
    }

    return changedProj;
  };

  const reconciled: string[] = [];

  // 1 & 4: Scan `project_db` rows currently `status='held'`.
  const heldRows = project_db
    .prepare("SELECT reservation_id, project_id, run_id, attempt_id, class, request_body, admission_body FROM budget_reservations WHERE status='held'")
    .all() as Array<{
    reservation_id: string;
    project_id: string;
    run_id: string;
    attempt_id: string;
    class: string;
    request_body: string | null;
    admission_body: string | null;
  }>;

  const hasReviewOutboxVerDigest =
    hasReviewOutbox &&
    (project_db.prepare('PRAGMA table_info(review_outbox)').all() as Array<{ name: string }>).some(
      (c) => c.name === 'verification_input_digest',
    );
  const revOutboxVerCol = hasReviewOutboxVerDigest ? 'verification_input_digest' : 'NULL AS verification_input_digest';

  for (const row of heldRows) {
    const revRow = hasReviewOutbox
      ? (project_db
          .prepare(
            `SELECT review_id, project_id, run_id, card_id, step_id, stage,
                    implementer_attempt_id, implementer_session_ref,
                    reviewer_adapter_id, reviewer_session_ref, candidate_digest,
                    ${revOutboxVerCol},
                    model, delivery, owner_instance_id, response_json
             FROM review_outbox
             WHERE review_id=? LIMIT 1`,
          )
          .get(row.attempt_id) as {
          review_id: string;
          project_id: string;
          run_id: string;
          card_id: string;
          step_id: string;
          stage: 'internal_independent' | 'external_reviewer';
          implementer_attempt_id: string;
          implementer_session_ref: string | null;
          reviewer_adapter_id: string;
          reviewer_session_ref: string;
          candidate_digest: string;
          verification_input_digest: string | null;
          model: string;
          delivery: string;
          owner_instance_id: string | null;
          response_json: string | null;
        } | undefined)
      : undefined;

    const hasPairedAccount = hasAcct && control_db
      ? Boolean(control_db.prepare('SELECT 1 FROM account_reservations WHERE attempt_id=? LIMIT 1').get(row.attempt_id))
      : false;

    // Track C (old 04): 3-window independent review reconciliation (NEVER refund an already-sent review!).
    if (revRow || row.class === 'overhead') {
      // Family Q: CLI qualification reservations are owned and reconciled exclusively by
      // `reconcileQualificationOperations` (with live owner-process checks and dual-DB release).
      if (!revRow) {
        let isCliQual = false;
        try {
          const req = row.request_body ? (JSON.parse(row.request_body) as { kind?: unknown }) : null;
          if (req?.kind === 'cli_qualification' || req?.kind === 'agy_cli_qualification') isCliQual = true;
        } catch { /* ignore */ }
        if (!isCliQual) {
          try {
            const adm = row.admission_body ? (JSON.parse(row.admission_body) as { role?: unknown }) : null;
            if (adm?.role === 'cli_qualification' || adm?.role === 'agy_cli_qualification') isCliQual = true;
          } catch { /* ignore */ }
        }
        if (isCliQual) {
          continue;
        }
      }

      const deadOrStartup = isOwnedByOtherOrStartup(row.admission_body, revRow?.owner_instance_id ?? null);
      if (!deadOrStartup) {
        // Active review owned by current running instance — leave held!
        continue;
      }

      // Case 1 (reserve split-DB gap before send): project=held, missing in control_db, and NOT sent!
      const isSentOrAck = revRow && (revRow.delivery === 'sending' || revRow.delivery === 'unknown_delivery' || revRow.delivery === 'acknowledged');
      if (hasAcct && control_db && !hasPairedAccount && !isSentOrAck) {
        const changed = atomic(project_db, () => {
          const up = project_db
            .prepare("UPDATE budget_reservations SET status='released', blocked_reason='reconciled_missing_account_reservation' WHERE reservation_id=? AND status='held'")
            .run(row.reservation_id);
          if (hasReviewOutbox && revRow) {
            project_db.prepare("UPDATE review_outbox SET delivery='retired', updated_at=? WHERE review_id=?").run(new Date().toISOString(), revRow.review_id);
          }
          return up.changes === 1;
        });
        if (changed) reconciled.push(row.reservation_id);
        continue;
      }

      // Window 1: Proven UNSENT (`delivery === 'dispatchable'`) -> safe to release BOTH DBs,
      // EXCEPT live queued MCP review requests awaiting consumption by the formal daemon runner
      // (preserved across BOTH live ticks AND cold restarts so queued reviews complete end-to-end!).
      if (revRow && revRow.delivery === 'dispatchable') {
        const hasMcpSubs = Boolean(
          project_db
            .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mcp_candidate_submissions'")
            .get(),
        );
        const hasPairedHeldAccount =
          !hasAcct ||
          !control_db ||
          Boolean(
            control_db
              .prepare("SELECT 1 FROM account_reservations WHERE attempt_id=? AND status='held' LIMIT 1")
              .get(row.attempt_id),
          );
        if (hasMcpSubs && hasAttempts && hasPairedHeldAccount) {
          const hasSubVerCol = (
            project_db.prepare('PRAGMA table_info(mcp_candidate_submissions)').all() as Array<{ name: string }>
          ).some((c) => c.name === 'verification_input_digest');
          const liveMcpQueued = Boolean(
            hasSubVerCol && revRow.verification_input_digest
              ? project_db
                  .prepare(
                    `SELECT 1
                     FROM mcp_candidate_submissions s
                     JOIN attempts a ON a.attempt_id = s.attempt_id
                     JOIN runs r ON r.run_id = s.run_id
                     WHERE s.run_id = ? AND s.attempt_id = ? AND s.candidate_digest = ?
                       AND s.verification_input_digest = ?
                       AND a.status = 'active' AND r.intent = 'running'
                     LIMIT 1`,
                  )
                  .get(revRow.run_id, revRow.implementer_attempt_id, revRow.candidate_digest, revRow.verification_input_digest)
              : project_db
                  .prepare(
                    `SELECT 1
                     FROM mcp_candidate_submissions s
                     JOIN attempts a ON a.attempt_id = s.attempt_id
                     JOIN runs r ON r.run_id = s.run_id
                     WHERE s.run_id = ? AND s.attempt_id = ? AND s.candidate_digest = ?
                       AND a.status = 'active' AND r.intent = 'running'
                     LIMIT 1`,
                  )
                  .get(revRow.run_id, revRow.implementer_attempt_id, revRow.candidate_digest),
          );
          if (liveMcpQueued) {
            continue;
          }
        }
        const reason = 'reconciled_unsent_review_hold';
        const changedProj = atomic(project_db, () => {
          const up = project_db
            .prepare("UPDATE budget_reservations SET status='released', blocked_reason=? WHERE reservation_id=? AND status='held'")
            .run(reason, row.reservation_id);
          project_db.prepare("UPDATE review_outbox SET delivery='retired', updated_at=? WHERE review_id=?").run(new Date().toISOString(), revRow.review_id);
          return up.changes === 1;
        });
        if (hasAcct && control_db) {
          atomic(control_db, () => {
            control_db
              .prepare("UPDATE account_reservations SET status='released', blocked_reason=? WHERE attempt_id=? AND status='held'")
              .run(reason, row.attempt_id);
          });
        }
        if (changedProj) reconciled.push(row.reservation_id);
        continue;
      }

      // Window 3: Response received BEFORE settlement (`delivery === 'acknowledged'`) -> settle ONCE atomically with persisted response!
      if (revRow && revRow.delivery === 'acknowledged') {
        let parsedResp: {
          outcome?: 'passed' | 'changes_required' | 'insufficient_evidence' | 'unavailable' | 'timed_out' | 'invalid_output' | 'error';
          duration_ms?: number;
          usage?: {
            input_tokens?: number | null;
            output_tokens?: number | null;
            cached_input_tokens?: number | null;
            total_tokens?: number | null;
            meter_source?: string;
          } | null;
          summary?: string | null;
          fault_classification?: string | null;
          findings?: unknown[] | null;
          localized?: unknown;
          raw_output_excerpt?: string | null;
          observed_cli_version?: string | null;
          native_session_id?: string | null;
          native_turn_id?: string | null;
          isolation_evidence?: Record<string, unknown> | null;
          adapter_evidence_declaration?: unknown;
          verification_input_digest?: string | null;
        } = {};
        if (revRow.response_json) {
          try { parsedResp = JSON.parse(revRow.response_json); } catch { /* fallback unknown */ }
        }
        const outcome = parsedResp.outcome ?? 'error';
        const workerStatus =
          outcome === 'passed' || outcome === 'changes_required' || outcome === 'insufficient_evidence'
            ? 'completed'
            : outcome === 'timed_out'
              ? 'timed_out'
              : outcome === 'error'
                ? 'error'
                : 'failed';
        const verdictJson = JSON.stringify({
          outcome,
          fault_classification: parsedResp.fault_classification ?? (outcome === 'passed' ? 'none' : 'execution_fault'),
          summary: parsedResp.summary ?? null,
          findings: Array.isArray(parsedResp.findings) ? parsedResp.findings : [],
          ...(parsedResp.localized && typeof parsedResp.localized === 'object' ? { localized: parsedResp.localized } : {}),
          raw_output_excerpt: parsedResp.raw_output_excerpt ?? null,
          observed_cli_version: parsedResp.observed_cli_version ?? null,
          usage: parsedResp.usage ?? null,
          duration_ms: parsedResp.duration_ms ?? 0,
          native_session_id: parsedResp.native_session_id ?? null,
          native_turn_id: parsedResp.native_turn_id ?? null,
          isolation_evidence: parsedResp.isolation_evidence ?? null,
          adapter_evidence_declaration: parsedResp.adapter_evidence_declaration ?? null,
          ...(typeof parsedResp.verification_input_digest === 'string'
            ? { verification_input_digest: parsedResp.verification_input_digest }
            : typeof revRow.verification_input_digest === 'string'
              ? { verification_input_digest: revRow.verification_input_digest }
              : {}),
        });
        const settled = settleDispatchedReviewOnce({
          reservation_id: row.reservation_id,
          attempt_id: row.attempt_id,
          run_id: revRow.run_id,
          project_id: revRow.project_id,
          step_id: revRow.step_id,
          card_id: revRow.card_id,
          stage: revRow.stage,
          implementer_attempt_id: revRow.implementer_attempt_id,
          implementer_session_ref: revRow.implementer_session_ref,
          candidate_digest: revRow.candidate_digest,
          reviewer_adapter_id: revRow.reviewer_adapter_id,
          reviewer_session_ref: revRow.reviewer_session_ref,
          model: revRow.model,
          worker_status: workerStatus,
          outcome,
          duration_ms: parsedResp.duration_ms ?? 0,
          usage: parsedResp.usage ?? null,
          summary: parsedResp.summary ?? null,
          native_session_id: parsedResp.native_session_id ?? null,
          native_turn_id: parsedResp.native_turn_id ?? null,
          isolation_evidence: parsedResp.isolation_evidence ?? null,
          verdict_json: verdictJson,
          persist_receipt: true,
        });
        if (settled) reconciled.push(row.reservation_id);
        continue;
      }

      // Window 2: Dispatched awaiting response (`sending` / `unknown_delivery`), OR legacy `overhead` hold without
      // `review_outbox` proof that it was unsent -> NEVER release/refund! Retain obligation & settle ONCE with unknown usage!
      if (revRow && revRow.delivery === 'sending') {
        atomic(project_db, () => {
          project_db
            .prepare("UPDATE review_outbox SET delivery='unknown_delivery', updated_at=? WHERE review_id=? AND delivery='sending'")
            .run(new Date().toISOString(), revRow.review_id);
        });
      }
      let reqParsed: Record<string, unknown> = {};
      if (row.request_body) {
        try { reqParsed = JSON.parse(row.request_body) as Record<string, unknown>; } catch { /* ignore */ }
      }
      const settledUnknown = settleDispatchedReviewOnce({
        reservation_id: row.reservation_id,
        attempt_id: row.attempt_id,
        run_id: revRow?.run_id ?? row.run_id,
        project_id: revRow?.project_id ?? row.project_id,
        step_id: revRow?.step_id ?? (typeof reqParsed.step_id === 'string' ? reqParsed.step_id : 'review'),
        card_id: revRow?.card_id ?? (typeof reqParsed.step_id === 'string' ? reqParsed.step_id : 'review'),
        stage: revRow?.stage ?? (reqParsed.stage === 'external_reviewer' ? 'external_reviewer' : 'internal_independent'),
        implementer_attempt_id:
          revRow?.implementer_attempt_id ??
          (typeof reqParsed.implementer_attempt_id === 'string' ? reqParsed.implementer_attempt_id : row.attempt_id),
        implementer_session_ref: revRow?.implementer_session_ref ?? null,
        candidate_digest: revRow?.candidate_digest ?? (typeof reqParsed.candidate_digest === 'string' ? reqParsed.candidate_digest : null),
        reviewer_adapter_id: revRow?.reviewer_adapter_id ?? 'unknown-reviewer',
        reviewer_session_ref: revRow?.reviewer_session_ref ?? randomUUID(),
        model: revRow?.model ?? 'unknown',
        worker_status: 'cancelled',
        outcome: 'unavailable',
        duration_ms: 0,
        usage: null,
        summary: 'reconciled_in_flight_review_unknown_usage',
        persist_receipt: false,
      });
      if (settledUnknown) reconciled.push(row.reservation_id);
      continue;
    }

    const hasPromotions = Boolean(
      project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='promotions'").get(),
    );
    const completedPromotedAttempt =
      hasAttempts &&
      hasPromotions &&
      Boolean(
        project_db
          .prepare(
            `SELECT 1
             FROM attempts a
             JOIN promotions p ON p.attempt_id = a.attempt_id
             WHERE a.attempt_id = ? AND a.status = 'completed' AND p.phase = 'committed'
             LIMIT 1`,
          )
          .get(row.attempt_id),
      );

    // Case 0 (completed & promoted implementer settlement gap): If promotion already committed and
    // attempt is marked `completed` while reservation is still `held` (even if an `outbox` row stayed
    // `acknowledged`), settle BOTH DBs idempotently ONCE (never double-charging on subsequent runs)!
    if (completedPromotedAttempt) {
      const attMeta = project_db
        .prepare('SELECT step_id, execution_session_ref FROM attempts WHERE attempt_id=? LIMIT 1')
        .get(row.attempt_id) as { step_id: string; execution_session_ref: string | null } | undefined;
      const nowIso = new Date().toISOString();
      const usageRecord = {
        input_tokens: null,
        output_tokens: null,
        cached_input_tokens: null,
        total_tokens: null,
        meter_source: 'unknown',
      };
      const settlementObj = {
        attempt_id: row.attempt_id,
        run_id: row.run_id,
        step_id: attMeta?.step_id ?? 'promoted',
        session_ref: attMeta?.execution_session_ref ?? null,
        adapter_id: 'reconciled_completed_promotion',
        model: 'unknown',
        worker_status: 'completed',
        exit_code: 0,
        duration_ms: 0,
        usage: usageRecord,
        settled_at: nowIso,
      };
      const settlementBody = JSON.stringify(settlementObj);
      const settlementResult = JSON.stringify({
        status: 'settled',
        worker_status: 'completed',
        duration_ms: 0,
        total_tokens: null,
        meter_source: 'unknown',
      });
      const usageDigest = canonicalDigest({
        kind: 'attempt_meter_settlement',
        project_id: row.project_id,
        run_id: row.run_id,
        attempt_id: row.attempt_id,
      });

      const changedProj = atomic(project_db, () => {
        const up = project_db
          .prepare(
            `UPDATE budget_reservations
             SET status='settled', phase='confirmed', settlement_body=?, settlement_result=?, blocked_reason=NULL
             WHERE reservation_id=? AND status='held'`,
          )
          .run(settlementBody, settlementResult, row.reservation_id);
        if (attMeta?.execution_session_ref && hasExecSessions) {
          project_db
            .prepare("UPDATE execution_sessions SET status='closed' WHERE execution_session_ref=?")
            .run(attMeta.execution_session_ref);
        }
        if (hasOutbox) {
          project_db
            .prepare("UPDATE outbox SET delivery='retired', updated_at=? WHERE attempt_id=? AND delivery <> 'retired'")
            .run(nowIso, row.attempt_id);
        }
        if (hasUsageEntries) {
          const exists = project_db
            .prepare("SELECT 1 FROM usage_entries WHERE kind='meter' AND original_digest=?")
            .get(usageDigest);
          if (!exists) {
            project_db
              .prepare(
                `INSERT INTO usage_entries(entry_id, kind, original_digest, original_receipt, collected_attempt_id, native_key, observation, raw_data, details, validation_reason, observed_by, recorded_at)
                 VALUES(?,'meter',?,?,?,?,?,?,?,NULL,'reconciled_completed_promotion',?)`,
              )
              .run(
                randomUUID(),
                usageDigest,
                JSON.stringify({
                  digest: usageDigest,
                  byte_length: String(settlementBody.length),
                  media_type: 'application/json',
                }),
                row.attempt_id,
                row.attempt_id,
                JSON.stringify(usageRecord),
                settlementBody,
                JSON.stringify({
                  model: 'unknown',
                  duration_ms: 0,
                  worker_status: 'completed',
                  meter_source: 'unknown',
                  unknown_fields: ['total_tokens'],
                }),
                nowIso,
              );
          }
        }
        return up.changes === 1;
      });
      if (hasAcct && control_db) {
        atomic(control_db, () => {
          control_db
            .prepare(
              `UPDATE account_reservations
               SET status='settled', phase='confirmed', settlement_body=?, settlement_result=?, blocked_reason=NULL
               WHERE attempt_id=? AND status='held'`,
            )
            .run(settlementBody, settlementResult, row.attempt_id);
        });
      }
      if (changedProj) reconciled.push(row.reservation_id);
      continue;
    }

    const activeOutbox = hasOutbox && Boolean(
      project_db
        .prepare("SELECT 1 FROM outbox WHERE attempt_id=? AND delivery IN ('sending','acknowledged','unknown_delivery') LIMIT 1")
        .get(row.attempt_id),
    );

    // Case 1 (normal attempt): Reserve gap — `project=held`, missing in `control_db`!
    if (hasAcct && control_db && !hasPairedAccount && !activeOutbox) {
      const changed = atomic(project_db, () => {
        const up = project_db
          .prepare("UPDATE budget_reservations SET status='released', blocked_reason='reconciled_missing_account_reservation' WHERE reservation_id=? AND status='held'")
          .run(row.reservation_id);
        return up.changes === 1;
      });
      if (changed) reconciled.push(row.reservation_id);
      continue;
    }

    // Case 4 (normal attempt): Pre-send crash gap — reserved before `outbox` commit
    // from a dead/prior instance (at startup, NO attempts are active in-process!).
    if (!activeOutbox && isOwnedByOtherOrStartup(row.admission_body)) {
      const activeAttempt = hasAttempts && Boolean(
        project_db.prepare("SELECT 1 FROM attempts WHERE attempt_id=? AND status IN ('prepared','active') LIMIT 1").get(row.attempt_id),
      );
      if (!activeAttempt) {
        const reason = 'reconciled_pre_send_crash_hold';
        const changedProj = atomic(project_db, () => {
          const up = project_db
            .prepare("UPDATE budget_reservations SET status='released', blocked_reason=? WHERE reservation_id=? AND status='held'")
            .run(reason, row.reservation_id);
          return up.changes === 1;
        });
        if (hasAcct && control_db) {
          atomic(control_db, () => {
            control_db
              .prepare("UPDATE account_reservations SET status='released', blocked_reason=? WHERE attempt_id=? AND status='held'")
              .run(reason, row.attempt_id);
          });
        }
        if (changedProj) reconciled.push(row.reservation_id);
      }
    }
  }

  if (hasAcct && control_db) {
    // 2: Settlement/release propagation gap — `project_db` already `settled`/`released` while paired `control_db` is still `held`!
    const heldCtrlRows = projectId
      ? (control_db
          .prepare("SELECT reservation_id, attempt_id, project_id FROM account_reservations WHERE status='held' AND project_id=?")
          .all(projectId) as Array<{ reservation_id: string; attempt_id: string; project_id: string }>)
      : (control_db
          .prepare("SELECT reservation_id, attempt_id, project_id FROM account_reservations WHERE status='held'")
          .all() as Array<{ reservation_id: string; attempt_id: string; project_id: string }>);

    for (const ctrlRow of heldCtrlRows) {
      const projRow = project_db
        .prepare('SELECT reservation_id, status, phase, settlement_body, settlement_result, blocked_reason FROM budget_reservations WHERE attempt_id=? LIMIT 1')
        .get(ctrlRow.attempt_id) as {
        reservation_id: string;
        status: string;
        phase: string;
        settlement_body: string | null;
        settlement_result: string | null;
        blocked_reason: string | null;
      } | undefined;

      if (projRow && (projRow.status === 'settled' || projRow.status === 'released')) {
        const changed = atomic(control_db, () => {
          const up = control_db
            .prepare(
              `UPDATE account_reservations
               SET status=?, phase=?, settlement_body=?, settlement_result=?, blocked_reason=?
               WHERE reservation_id=? AND status='held'`,
            )
            .run(
              projRow.status,
              projRow.phase,
              projRow.settlement_body,
              projRow.settlement_result,
              projRow.blocked_reason,
              ctrlRow.reservation_id,
            );
          return up.changes === 1;
        });
        if (changed) reconciled.push(ctrlRow.reservation_id);
        continue;
      }

      // 3: Reverse orphan — `control_db=held` for this project, completely missing from `project_db` and not in active outbox/review_outbox!
      if (!projRow && projectId && ctrlRow.project_id === projectId) {
        const activeOutbox =
          (hasOutbox &&
            Boolean(
              project_db
                .prepare("SELECT 1 FROM outbox WHERE attempt_id=? AND delivery IN ('sending','acknowledged','unknown_delivery') LIMIT 1")
                .get(ctrlRow.attempt_id),
            )) ||
          (hasReviewOutbox &&
            Boolean(
              project_db
                .prepare("SELECT 1 FROM review_outbox WHERE review_id=? AND delivery IN ('sending','acknowledged','unknown_delivery') LIMIT 1")
                .get(ctrlRow.attempt_id),
            ));
        if (!activeOutbox) {
          const changed = atomic(control_db, () => {
            const up = control_db
              .prepare("UPDATE account_reservations SET status='released', blocked_reason='reconciled_missing_project_reservation' WHERE reservation_id=? AND status='held'")
              .run(ctrlRow.reservation_id);
            return up.changes === 1;
          });
          if (changed) reconciled.push(ctrlRow.reservation_id);
        }
      }
    }
  }

  // 5 (C1 P1): Unconditional replay of ANY `review_outbox` rows left in `delivery='acknowledged'` EVEN IF
  // `budget_reservations` AND `account_reservations` ALREADY settled before crash!
  // Materializes the unique durable `review_receipts` row, updates `execution_sessions`, retires `review_outbox`,
  // and ensures dual-DB settlement happened strictly ONCE with ZERO double-charging!
  if (hasReviewOutbox) {
    const ackedReviews = project_db
      .prepare(
        `SELECT review_id, project_id, run_id, card_id, step_id, stage,
                implementer_attempt_id, implementer_session_ref,
                reviewer_adapter_id, reviewer_session_ref, candidate_digest,
                reservation_id, account_reservation_id, model, owner_instance_id, response_json
         FROM review_outbox
         WHERE delivery='acknowledged'`,
      )
      .all() as Array<{
      review_id: string;
      project_id: string;
      run_id: string;
      card_id: string;
      step_id: string;
      stage: 'internal_independent' | 'external_reviewer';
      implementer_attempt_id: string;
      implementer_session_ref: string | null;
      reviewer_adapter_id: string;
      reviewer_session_ref: string;
      candidate_digest: string;
      reservation_id: string | null;
      account_reservation_id: string | null;
      model: string;
      owner_instance_id: string | null;
      response_json: string | null;
    }>;

    for (const revRow of ackedReviews) {
      // Skip an active in-process review currently owned by THIS live service instance (only replay on startup or other owner!)
      if (!options?.is_startup && !isOwnedByOtherOrStartup(null, revRow.owner_instance_id)) {
        continue;
      }
      let parsedResp: {
        outcome?: string;
        duration_ms?: number;
        usage?: {
          input_tokens?: number | null;
          output_tokens?: number | null;
          cached_input_tokens?: number | null;
          total_tokens?: number | null;
          meter_source?: 'native' | 'unknown';
        } | null;
        summary?: string | null;
        fault_classification?: string | null;
        findings?: unknown[] | null;
        localized?: unknown;
        raw_output_excerpt?: string | null;
        observed_cli_version?: string | null;
        native_session_id?: string | null;
        native_turn_id?: string | null;
        isolation_evidence?: Record<string, unknown> | null;
        adapter_evidence_declaration?: unknown;
        verification_input_digest?: string | null;
      } = {};
      if (revRow.response_json) {
        try {
          parsedResp = JSON.parse(revRow.response_json) as typeof parsedResp;
        } catch { /* ignore */ }
      }
      const outcome = (
        parsedResp.outcome === 'passed' ||
        parsedResp.outcome === 'changes_required' ||
        parsedResp.outcome === 'insufficient_evidence' ||
        parsedResp.outcome === 'unavailable' ||
        parsedResp.outcome === 'timed_out' ||
        parsedResp.outcome === 'invalid_output' ||
        parsedResp.outcome === 'error'
          ? parsedResp.outcome
          : 'error'
      ) as 'passed' | 'changes_required' | 'insufficient_evidence' | 'unavailable' | 'timed_out' | 'invalid_output' | 'error';

      const verdictJson = JSON.stringify({
        outcome,
        fault_classification: parsedResp.fault_classification ?? (outcome === 'passed' ? 'none' : 'execution_fault'),
        summary: parsedResp.summary ?? null,
        findings: Array.isArray(parsedResp.findings) ? parsedResp.findings : [],
        ...(parsedResp.localized && typeof parsedResp.localized === 'object' ? { localized: parsedResp.localized } : {}),
        raw_output_excerpt: parsedResp.raw_output_excerpt ?? null,
        observed_cli_version: parsedResp.observed_cli_version ?? null,
        usage: parsedResp.usage ?? null,
        duration_ms: parsedResp.duration_ms ?? 0,
        native_session_id: parsedResp.native_session_id ?? null,
        native_turn_id: parsedResp.native_turn_id ?? null,
        isolation_evidence: parsedResp.isolation_evidence ?? null,
        adapter_evidence_declaration: parsedResp.adapter_evidence_declaration ?? null,
        ...(typeof parsedResp.verification_input_digest === 'string'
          ? { verification_input_digest: parsedResp.verification_input_digest }
          : {}),
      });

      const heldBud = project_db
        .prepare("SELECT reservation_id FROM budget_reservations WHERE attempt_id=? AND status='held' LIMIT 1")
        .get(revRow.review_id) as { reservation_id: string } | undefined;

      if (heldBud) {
        // Still-held branch: settle budget_reservations + execution_sessions + review_receipts + review_outbox='retired'
        // ALL inside ONE single atomic project SQLite transaction (then settle account_reservations)!
        const workerStatus =
          outcome === 'passed' || outcome === 'changes_required' || outcome === 'insufficient_evidence'
            ? 'completed'
            : outcome === 'timed_out'
              ? 'timed_out'
              : outcome === 'error'
                ? 'error'
                : 'failed';
        settleDispatchedReviewOnce({
          reservation_id: heldBud.reservation_id,
          attempt_id: revRow.review_id,
          run_id: revRow.run_id,
          project_id: revRow.project_id,
          step_id: revRow.step_id,
          card_id: revRow.card_id,
          stage: revRow.stage,
          implementer_attempt_id: revRow.implementer_attempt_id,
          implementer_session_ref: revRow.implementer_session_ref,
          candidate_digest: revRow.candidate_digest,
          reviewer_adapter_id: revRow.reviewer_adapter_id,
          reviewer_session_ref: revRow.reviewer_session_ref,
          model: revRow.model,
          worker_status: workerStatus,
          outcome,
          duration_ms: parsedResp.duration_ms ?? 0,
          usage: parsedResp.usage ?? null,
          summary: parsedResp.summary ?? null,
          native_session_id: parsedResp.native_session_id ?? null,
          native_turn_id: parsedResp.native_turn_id ?? null,
          isolation_evidence: parsedResp.isolation_evidence ?? null,
          verdict_json: verdictJson,
          persist_receipt: true,
        });
      } else {
        // Already-settled dual DBs branch: atomically upsert execution_sessions (preserving native_session_id &
        // explicit isolation_evidence), insert review_receipts (WITH verdict_json!), and retire review_outbox in ONE tx!
        ensureReviewDurabilityTables(project_db);
        const now = new Date().toISOString();
        atomic(project_db, () => {
          if (hasExecSessions) {
            const existsSess = project_db
              .prepare('SELECT 1 FROM execution_sessions WHERE execution_session_ref=? LIMIT 1')
              .get(revRow.reviewer_session_ref);
            const evPayload = JSON.stringify([
              {
                role: revRow.stage,
                reviewer_adapter_id: revRow.reviewer_adapter_id,
                implementer_attempt_id: revRow.implementer_attempt_id,
                native_session_id: parsedResp.native_session_id ?? null,
                native_turn_id: parsedResp.native_turn_id ?? null,
                ...(parsedResp.isolation_evidence && typeof parsedResp.isolation_evidence === 'object'
                  ? { isolation_evidence: parsedResp.isolation_evidence }
                  : {}),
                ...(parsedResp.adapter_evidence_declaration
                  ? { adapter_evidence_declaration: parsedResp.adapter_evidence_declaration }
                  : {}),
                reconciled_at: now,
              },
            ]);
            if (existsSess) {
              project_db
                .prepare(
                  `UPDATE execution_sessions
                   SET status='closed',
                       native_session_id=COALESCE(?, native_session_id),
                       native_turn_id=COALESCE(?, native_turn_id),
                       evidence=CASE
                         WHEN ? IS NOT NULL THEN ?
                         WHEN evidence IS NULL OR evidence='' OR evidence='[]' THEN ?
                         ELSE evidence
                       END
                   WHERE execution_session_ref=?`,
                )
                .run(
                  parsedResp.native_session_id ?? null,
                  parsedResp.native_turn_id ?? null,
                  parsedResp.isolation_evidence ? 1 : null,
                  evPayload,
                  evPayload,
                  revRow.reviewer_session_ref,
                );
            } else {
              project_db
                .prepare(
                  `INSERT OR IGNORE INTO execution_sessions(
                     execution_session_ref, run_id, worker_route_id, execution_environment_id,
                     launch_binding_generation, native_session_id, native_thread_id, native_turn_id,
                     native_request_id, status, evidence)
                   VALUES(?,?,?,'local',1,?,NULL,?,NULL,'closed',?)`,
                )
                .run(
                  revRow.reviewer_session_ref,
                  revRow.run_id,
                  revRow.reviewer_adapter_id,
                  parsedResp.native_session_id ?? null,
                  parsedResp.native_turn_id ?? revRow.review_id,
                  evPayload,
                );
            }
          }
          recordReviewReceiptInTx(project_db, {
            review_id: revRow.review_id,
            project_id: revRow.project_id,
            run_id: revRow.run_id,
            card_id: revRow.card_id,
            step_id: revRow.step_id,
            implementer_attempt_id: revRow.implementer_attempt_id,
            implementer_session_ref: revRow.implementer_session_ref,
            candidate_digest: revRow.candidate_digest,
            stage: revRow.stage,
            reviewer_adapter_id: revRow.reviewer_adapter_id,
            reviewer_session_ref: revRow.reviewer_session_ref,
            outcome,
            summary: parsedResp.summary ?? null,
            verdict_json: verdictJson,
          });
          project_db
            .prepare("UPDATE review_outbox SET delivery='retired', updated_at=? WHERE review_id=? AND delivery='acknowledged'")
            .run(now, revRow.review_id);
        });
      }
      reconciled.push(revRow.review_id);
    }
  }

  return reconciled;
}

/** Reconcile any `qualification_operations` rows left in `status='running'` across a service crash/restart (B2-RETRY):
 * - If the durable bound behavior receipt for that qualification run already persisted on disk (turns completed & settled,
 *   crashed right before publishing `qualification_operations='completed'`), promotes the operation to `status='completed'`
 *   with its exact original payload so retrying with the same `approval_id` replays cleanly with 0 duplicate charges!
 * - If it crashed mid-flight before a receipt was written, settles/reconciles any held reservations and marks the operation
 *   with an explicit durable terminal interrupted disposition so it is NEVER stranded in `'running'`! */
