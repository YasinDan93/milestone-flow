import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { resolveExistingPathPosixOrder } from '../host/shared/trusted-paths.ts';
import {
  type AdapterDirectory,
  type AdapterEnvironmentProbeOptions,
  type ReviewEvidenceDeclaration,
  type ReviewerAdapter,
  type ReviewVerdict,
} from '../domain/execution/adapters.ts';
import { canonicalDigest } from '../protocol/canonical-json.ts';
import { atomic } from '../storage/project-store.ts';
import {
  appendProjectDomainEvent,
  ensureAutonomousDeliverySchema,
  tableExists,
  type AdapterCapabilityCheckRecord,
  type StoredAutonomousPlanBody,
} from './autonomous-runner-plan.ts';
import {
  ensureReviewDurabilityTables,
  recordCloseoutFact,
  recordReviewReceiptInTx,
} from './closeout.ts';
import {
  captureFullVerificationInputSnapshot,
  isMaterializedSnapshotUnmodified,
  materializeVerificationSnapshotFromMemory,
  verificationSnapshotsMatchExact,
  type FullMcpVerificationSnapshot,
} from './mcp-verification-snapshot.ts';
import {
  evaluatePendingStepPreconditionsInTx,
  recordVerificationReceipt,
} from './promotion.ts';
import {
  evaluateReviewReceiptEvidence,
  isValidReviewEvidenceDeclaration,
  resolveEffectiveRequiredReviewStages,
} from './review-evidence.ts';
import {
  composeIndependentReviewPrompt,
  runDeterministicCheck,
  validateVerdictBinding,
  type CheckRunResult,
  type CheckSandboxOptions,
} from './verification.ts';
import { withControlPlaneWriteLockAsync } from './write-coordinator.ts';

const REQUIRED_REVIEWER_CAPABILITIES = ['execution.readonly_review'] as const;

export interface ConsumeMcpReviewsContext {
  readonly instanceId: string;
  readonly controlRoot: string;
  readonly controlDb: Database.Database | null;
  readonly adapters: AdapterDirectory;
  readonly checkSandbox?: CheckSandboxOptions;
  readonly isAborted: () => boolean;
  readonly probeAdapterReadiness: (
    adapter: ReviewerAdapter,
    caps: readonly string[],
    probeOptions?: AdapterEnvironmentProbeOptions,
  ) => Promise<AdapterCapabilityCheckRecord>;
}

export interface ConsumeMcpReviewsProject {
  readonly project_id: string;
  readonly project_root: string;
  readonly project_db: Database.Database;
}

export interface ConsumedMcpReviewSummary {
  readonly review_id: string;
  readonly step_id: string;
  readonly card_id: string;
  readonly stage: 'internal_independent' | 'external_reviewer' | 'resumed_promotion';
  readonly outcome:
    | 'passed'
    | 'changes_required'
    | 'insufficient_evidence'
    | 'unavailable'
    | 'timed_out'
    | 'invalid_output'
    | 'error'
    | 'aborted_drift'
    | 'aborted_checks_failed'
    | 'deferred_seat_unavailable';
  readonly promoted: boolean;
}

interface QueuedMcpReviewRow {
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
  reservation_id: string;
  account_reservation_id: string | null;
  model: string;
  scope_paths_json: string;
  submission_summary: string | null;
}

function collectImplementerIdentitiesForRun(
  projectDb: Database.Database,
  runId: string,
  stepId: string,
): {
  readonly sessions: ReadonlySet<string>;
  readonly attemptIds: ReadonlySet<string>;
  readonly nativeSessions: ReadonlySet<string>;
  readonly nativeThreads: ReadonlySet<string>;
} {
  const sessions = new Set<string>();
  const attemptIds = new Set<string>();
  const nativeSessions = new Set<string>();
  const nativeThreads = new Set<string>();

  if (tableExists(projectDb, 'attempts')) {
    const attRows = projectDb
      .prepare('SELECT attempt_id, execution_session_ref FROM attempts WHERE run_id=? AND step_id=?')
      .all(runId, stepId) as Array<{ attempt_id: string; execution_session_ref: string | null }>;
    for (const a of attRows) {
      attemptIds.add(a.attempt_id);
      if (a.execution_session_ref) sessions.add(a.execution_session_ref);
    }
  }
  if (sessions.size > 0 && tableExists(projectDb, 'execution_sessions')) {
    for (const sessRef of sessions) {
      const sRow = projectDb
        .prepare('SELECT native_session_id, native_thread_id FROM execution_sessions WHERE execution_session_ref=? LIMIT 1')
        .get(sessRef) as { native_session_id: string | null; native_thread_id: string | null } | undefined;
      if (sRow?.native_session_id) nativeSessions.add(sRow.native_session_id);
      if (sRow?.native_thread_id) nativeThreads.add(sRow.native_thread_id);
    }
  }
  return { sessions, attemptIds, nativeSessions, nativeThreads };
}

/** Re-verify strict D13 independence & isolation evidence across EVERY required review stage receipt
 * before allowing candidate promotion (NEVER trusts bare `outcome='passed'`!). */
function verifyAllRequiredStagesD13(input: {
  project_db: Database.Database;
  adapters: AdapterDirectory;
  project_id: string;
  run_id: string;
  step_id: string;
  candidate_digest: string;
  expected_verification_input_digest: string;
  required_stages: readonly ('internal_independent' | 'external_reviewer')[];
  expected_stage_adapters?: Readonly<Partial<Record<'internal_independent' | 'external_reviewer', string | null>>>;
}): boolean {
  if (!tableExists(input.project_db, 'review_receipts') || input.required_stages.length === 0) {
    return false;
  }
  const impIds = collectImplementerIdentitiesForRun(input.project_db, input.run_id, input.step_id);

  for (const stageName of input.required_stages) {
    const expectedAdapter = input.expected_stage_adapters?.[stageName] ?? null;
    const rows = input.project_db
      .prepare(
        `SELECT review_id, implementer_attempt_id, implementer_session_ref,
                reviewer_adapter_id, reviewer_session_ref, verdict_json
         FROM review_receipts
         WHERE project_id=? AND run_id=? AND step_id=? AND candidate_digest=? AND stage=? AND outcome='passed'
         ORDER BY recorded_at DESC, rowid DESC`,
      )
      .all(
        input.project_id,
        input.run_id,
        input.step_id,
        input.candidate_digest,
        stageName,
      ) as Array<{
      review_id: string;
      implementer_attempt_id: string;
      implementer_session_ref: string | null;
      reviewer_adapter_id: string;
      reviewer_session_ref: string;
      verdict_json: string | null;
    }>;

    let stageVerified = false;
    for (const r of rows) {
      if (expectedAdapter && r.reviewer_adapter_id !== expectedAdapter) continue;
      if (!r.verdict_json) continue;
      let parsedVerdict: Record<string, unknown>;
      try {
        const raw = JSON.parse(r.verdict_json) as unknown;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        parsedVerdict = raw as Record<string, unknown>;
      } catch {
        continue;
      }
      // Every stage receipt MUST be bound to the EXACT same full verification_input_digest
      // (candidate files + non-candidate context files)!
      if (parsedVerdict.verification_input_digest !== input.expected_verification_input_digest) {
        continue;
      }

      let declaration: ReviewEvidenceDeclaration | null = null;
      try {
        const reg = input.adapters.getReviewer(r.reviewer_adapter_id);
        if (isValidReviewEvidenceDeclaration(reg.manifest.review_evidence)) {
          declaration = reg.manifest.review_evidence;
        }
      } catch {
        // Fallback only to a strictly valid persisted declaration when adapter is not currently registered.
      }
      if (!declaration && isValidReviewEvidenceDeclaration(parsedVerdict.adapter_evidence_declaration)) {
        declaration = parsedVerdict.adapter_evidence_declaration;
      }

      const d13 = evaluateReviewReceiptEvidence({
        reviewer_adapter_id: r.reviewer_adapter_id,
        reviewer_session_ref: r.reviewer_session_ref,
        implementer_session_ref: r.implementer_session_ref,
        review_id: r.review_id,
        implementer_attempt_id: r.implementer_attempt_id,
        implementer_sessions: impIds.sessions,
        implementer_attempt_ids: impIds.attemptIds,
        implementer_native_sessions: impIds.nativeSessions,
        implementer_native_threads: impIds.nativeThreads,
        declaration,
        verdict_json_present: true,
        native_session_id:
          typeof parsedVerdict.native_session_id === 'string' ? parsedVerdict.native_session_id : null,
        native_thread_id:
          typeof parsedVerdict.native_thread_id === 'string' ? parsedVerdict.native_thread_id : null,
        isolation_evidence:
          parsedVerdict.isolation_evidence &&
          typeof parsedVerdict.isolation_evidence === 'object' &&
          !Array.isArray(parsedVerdict.isolation_evidence)
            ? (parsedVerdict.isolation_evidence as Record<string, unknown>)
            : null,
      });
      if (d13.sufficient) {
        stageVerified = true;
        break;
      }
    }
    if (!stageVerified) {
      return false;
    }
  }
  return true;
}

function releaseUnusedDualHold(
  projectDb: Database.Database,
  controlDb: Database.Database | null,
  reservationId: string,
  accountReservationId: string | null,
  reviewId: string,
  reason: string,
): void {
  const nowIso = new Date().toISOString();
  atomic(projectDb, () => {
    projectDb
      .prepare(
        "UPDATE budget_reservations SET status='released', blocked_reason=? WHERE reservation_id=? AND status='held'",
      )
      .run(reason, reservationId);
    projectDb
      .prepare("UPDATE review_outbox SET delivery='retired', updated_at=? WHERE review_id=?")
      .run(nowIso, reviewId);
  });
  if (controlDb && tableExists(controlDb, 'account_reservations')) {
    atomic(controlDb, () => {
      if (accountReservationId) {
        controlDb
          .prepare(
            "UPDATE account_reservations SET status='released', blocked_reason=? WHERE reservation_id=? AND status='held'",
          )
          .run(reason, accountReservationId);
      } else {
        controlDb
          .prepare(
            "UPDATE account_reservations SET status='released', blocked_reason=? WHERE attempt_id=? AND status='held'",
          )
          .run(reason, reviewId);
      }
    });
  }
}

function buildImplementerSettlementPayload(input: {
  project_id: string;
  run_id: string;
  step_id: string;
  attempt_id: string;
  session_ref: string | null;
  model: string;
  nowIso: string;
}) {
  const usageRecord = {
    input_tokens: null,
    output_tokens: null,
    cached_input_tokens: null,
    total_tokens: null,
    meter_source: 'host_mcp',
  };
  const settlementObj = {
    attempt_id: input.attempt_id,
    run_id: input.run_id,
    step_id: input.step_id,
    session_ref: input.session_ref,
    adapter_id: 'milestone-flow-mcp',
    model: input.model,
    worker_status: 'completed',
    exit_code: 0,
    duration_ms: 0,
    usage: usageRecord,
    settled_at: input.nowIso,
  };
  const settlementBody = JSON.stringify(settlementObj);
  const settlementResult = JSON.stringify({
    status: 'settled',
    worker_status: 'completed',
    duration_ms: 0,
    total_tokens: null,
    meter_source: 'host_mcp',
  });
  const usageDigest = canonicalDigest({
    kind: 'attempt_meter_settlement',
    project_id: input.project_id,
    run_id: input.run_id,
    attempt_id: input.attempt_id,
  });
  return { usageRecord, settlementBody, settlementResult, usageDigest };
}

function settleImplementerProjectSideInTx(input: {
  project_db: Database.Database;
  attempt_id: string;
  session_ref: string | null;
  model: string;
  nowIso: string;
  payload: ReturnType<typeof buildImplementerSettlementPayload>;
}): void {
  const { usageRecord, settlementBody, settlementResult, usageDigest } = input.payload;
  input.project_db
    .prepare(
      `UPDATE budget_reservations
       SET status='settled', phase='confirmed', settlement_body=?, settlement_result=?, blocked_reason=NULL
       WHERE attempt_id=? AND status='held'`,
    )
    .run(settlementBody, settlementResult, input.attempt_id);
  if (input.session_ref && tableExists(input.project_db, 'execution_sessions')) {
    input.project_db
      .prepare("UPDATE execution_sessions SET status='closed' WHERE execution_session_ref=?")
      .run(input.session_ref);
  }
  if (tableExists(input.project_db, 'outbox')) {
    input.project_db
      .prepare("UPDATE outbox SET delivery='retired', updated_at=? WHERE attempt_id=? AND delivery <> 'retired'")
      .run(input.nowIso, input.attempt_id);
  }
  if (tableExists(input.project_db, 'usage_entries')) {
    const exists = input.project_db
      .prepare("SELECT 1 FROM usage_entries WHERE kind='meter' AND original_digest=?")
      .get(usageDigest);
    if (!exists) {
      input.project_db
        .prepare(
          `INSERT INTO usage_entries(entry_id, kind, original_digest, original_receipt, collected_attempt_id, native_key, observation, raw_data, details, validation_reason, observed_by, recorded_at)
           VALUES(?,'meter',?,?,?,?,?,?,?,NULL,'milestone-flow-mcp',?)`,
        )
        .run(
          randomUUID(),
          usageDigest,
          JSON.stringify({
            digest: usageDigest,
            byte_length: String(settlementBody.length),
            media_type: 'application/json',
          }),
          input.attempt_id,
          input.attempt_id,
          JSON.stringify(usageRecord),
          settlementBody,
          JSON.stringify({
            model: input.model,
            duration_ms: 0,
            worker_status: 'completed',
            meter_source: 'host_mcp',
            unknown_fields: ['total_tokens'],
          }),
          input.nowIso,
        );
    }
  }
}

function settleImplementerControlSide(input: {
  control_db: Database.Database | null;
  attempt_id: string;
  payload: ReturnType<typeof buildImplementerSettlementPayload>;
}): void {
  if (input.control_db && tableExists(input.control_db, 'account_reservations')) {
    atomic(input.control_db, () => {
      input.control_db!
        .prepare(
          `UPDATE account_reservations
           SET status='settled', phase='confirmed', settlement_body=?, settlement_result=?, blocked_reason=NULL
           WHERE attempt_id=? AND status='held'`,
        )
        .run(input.payload.settlementBody, input.payload.settlementResult, input.attempt_id);
    });
  }
}

async function runChecksOnSnapshot(
  ctx: ConsumeMcpReviewsContext,
  formalRoot: string,
  snapshotDir: string,
  checks: StoredAutonomousPlanBody['cards'][number]['checks'],
): Promise<{ readonly passed: boolean; readonly failedReason: string | null }> {
  const formalReal = resolveExistingPathPosixOrder(formalRoot);
  const failedIds: string[] = [];
  for (const chk of checks) {
    try {
      const res: CheckRunResult = await runDeterministicCheck(snapshotDir, chk, {
        ...(ctx.checkSandbox ?? {}),
        mode: 'readOnly',
        control_root: ctx.controlRoot,
        denied_read_paths: [formalReal, ...(ctx.checkSandbox?.denied_read_paths ?? [])],
      });
      if (!res.passed) {
        failedIds.push(res.check_id);
        return { passed: false, failedReason: failedIds.join(',') };
      }
    } catch (err) {
      return {
        passed: false,
        failedReason: `${chk.id || 'invalid_check'}:${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  return { passed: true, failedReason: null };
}

async function tryPromoteVerifiedMcpCandidate(input: {
  ctx: ConsumeMcpReviewsContext;
  project: ConsumeMcpReviewsProject;
  run_id: string;
  card_id: string;
  step_id: string;
  package_id: string;
  model: string;
  implementer_attempt_id: string;
  implementer_session_ref: string | null;
  scope_paths: readonly string[];
  frozen_snapshot: FullMcpVerificationSnapshot;
  stages_to_check: readonly ('internal_independent' | 'external_reviewer')[];
  expected_stage_adapters?: Readonly<Partial<Record<'internal_independent' | 'external_reviewer', string | null>>>;
}): Promise<{ readonly promoted: boolean; readonly drifted: boolean }> {
  return await withControlPlaneWriteLockAsync(input.ctx.controlRoot, async () => {
    return tryPromoteVerifiedMcpCandidateLocked(input);
  });
}

function tryPromoteVerifiedMcpCandidateLocked(input: {
  ctx: ConsumeMcpReviewsContext;
  project: ConsumeMcpReviewsProject;
  run_id: string;
  card_id: string;
  step_id: string;
  package_id: string;
  model: string;
  implementer_attempt_id: string;
  implementer_session_ref: string | null;
  scope_paths: readonly string[];
  frozen_snapshot: FullMcpVerificationSnapshot;
  stages_to_check: readonly ('internal_independent' | 'external_reviewer')[];
  expected_stage_adapters?: Readonly<Partial<Record<'internal_independent' | 'external_reviewer', string | null>>>;
}): { readonly promoted: boolean; readonly drifted: boolean } {
  // 1. Re-verify strict D13 + full verification_input_digest across EVERY required stage receipt before committing promotion!
  const allD13Verified = verifyAllRequiredStagesD13({
    project_db: input.project.project_db,
    adapters: input.ctx.adapters,
    project_id: input.project.project_id,
    run_id: input.run_id,
    step_id: input.step_id,
    candidate_digest: input.frozen_snapshot.candidate_digest,
    expected_verification_input_digest: input.frozen_snapshot.verification_input_digest,
    required_stages: input.stages_to_check,
    ...(input.expected_stage_adapters ? { expected_stage_adapters: input.expected_stage_adapters } : {}),
  });
  if (!allD13Verified) {
    return { promoted: false, drifted: false };
  }

  // 2. Single-read anti-TOCTOU check binding formal workspace (candidate + non-candidate context) strictly to `frozen_snapshot`!
  let liveNow: FullMcpVerificationSnapshot | null = null;
  try {
    liveNow = captureFullVerificationInputSnapshot(input.project.project_root, input.scope_paths);
  } catch {
    liveNow = null;
  }
  if (!liveNow || !verificationSnapshotsMatchExact(liveNow, input.frozen_snapshot)) {
    recordVerificationReceipt(input.project.project_db, {
      verification_id: randomUUID(),
      run_id: input.run_id,
      attempt_id: input.implementer_attempt_id,
      candidate_digest: input.frozen_snapshot.candidate_digest,
      passed: false,
      summary: 'mcp_candidate_drifted_before_promotion',
    });
    atomic(input.project.project_db, () => {
      input.project.project_db
        .prepare("UPDATE steps SET disposition='mcp_candidate_drifted_before_promotion' WHERE run_id=? AND node_id=? AND active_attempt_id=?")
        .run(input.run_id, input.step_id, input.implementer_attempt_id);
    });
    return { promoted: false, drifted: true };
  }

  // 3. Atomically commit verification_receipt + promotion + card_acceptance + step/attempt completion +
  //    checkpoints + project-side implementer settlement ALL inside ONE single project_db transaction!
  const verificationId = randomUUID();
  const promotionId = randomUUID();
  const committedAt = new Date().toISOString();
  const settlementPayload = buildImplementerSettlementPayload({
    project_id: input.project.project_id,
    run_id: input.run_id,
    step_id: input.step_id,
    attempt_id: input.implementer_attempt_id,
    session_ref: input.implementer_session_ref,
    model: input.model,
    nowIso: committedAt,
  });
  const promoted = atomic(input.project.project_db, () => {
    const runRow = input.project.project_db
      .prepare('SELECT intent FROM runs WHERE run_id=?')
      .get(input.run_id) as { intent: string } | undefined;
    const attRow = input.project.project_db
      .prepare('SELECT status FROM attempts WHERE run_id=? AND attempt_id=?')
      .get(input.run_id, input.implementer_attempt_id) as { status: string } | undefined;
    const stepRow = input.project.project_db
      .prepare('SELECT lifecycle, active_attempt_id FROM steps WHERE run_id=? AND node_id=?')
      .get(input.run_id, input.step_id) as { lifecycle: string; active_attempt_id: string | null } | undefined;
    if (
      runRow?.intent !== 'running' ||
      attRow?.status !== 'active' ||
      stepRow?.lifecycle !== 'running' ||
      stepRow.active_attempt_id !== input.implementer_attempt_id
    ) {
      return false;
    }

    input.project.project_db
      .prepare(
        `INSERT OR REPLACE INTO verification_receipts(verification_id, run_id, attempt_id, candidate_digest, passed, summary, recorded_at)
         VALUES(?,?,?,?,1,?,?)`,
      )
      .run(
        verificationId,
        input.run_id,
        input.implementer_attempt_id,
        input.frozen_snapshot.candidate_digest,
        `mcp_verified:${input.stages_to_check.join('+')}`,
        committedAt,
      );

    input.project.project_db
      .prepare(
        `INSERT INTO promotions(promotion_id, run_id, step_id, card_id, package_id, attempt_id, receipt_id, candidate_digest, manifest_json, payload_json, phase, conflict_paths_json, applied_paths_json, updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,'committed','[]',?,?)`,
      )
      .run(
        promotionId,
        input.run_id,
        input.step_id,
        input.card_id,
        input.package_id,
        input.implementer_attempt_id,
        verificationId,
        input.frozen_snapshot.candidate_digest,
        JSON.stringify({
          candidate_digest: input.frozen_snapshot.candidate_digest,
          via: 'mcp_review_consumer',
          scope_paths: input.scope_paths,
        }),
        JSON.stringify({ expected_files: input.frozen_snapshot.entries }),
        JSON.stringify(input.scope_paths),
        committedAt,
      );

    input.project.project_db
      .prepare(
        `INSERT INTO card_acceptances(run_id, card_id, step_id, package_id, attempt_id, promotion_id, candidate_digest, touched_paths_json, expected_files_json, status, invalidated_reason, accepted_at, invalidated_at)
         VALUES(?,?,?,?,?,?,?,?,?,'accepted',NULL,?,NULL)
         ON CONFLICT(run_id, card_id) DO UPDATE SET
           step_id=excluded.step_id,
           package_id=excluded.package_id,
           attempt_id=excluded.attempt_id,
           promotion_id=excluded.promotion_id,
           candidate_digest=excluded.candidate_digest,
           touched_paths_json=excluded.touched_paths_json,
           expected_files_json=excluded.expected_files_json,
           status='accepted',
           invalidated_reason=NULL,
           accepted_at=excluded.accepted_at,
           invalidated_at=NULL`,
      )
      .run(
        input.run_id,
        input.card_id,
        input.step_id,
        input.package_id,
        input.implementer_attempt_id,
        promotionId,
        input.frozen_snapshot.candidate_digest,
        JSON.stringify(input.scope_paths),
        JSON.stringify(input.frozen_snapshot.entries),
        committedAt,
      );

    input.project.project_db
      .prepare("UPDATE attempts SET status='completed' WHERE attempt_id=? AND status='active'")
      .run(input.implementer_attempt_id);
    input.project.project_db
      .prepare(
        "UPDATE steps SET lifecycle='completed', active_attempt_id=NULL, disposition='promoted_via_mcp' WHERE run_id=? AND node_id=? AND active_attempt_id=?",
      )
      .run(input.run_id, input.step_id, input.implementer_attempt_id);
    input.project.project_db
      .prepare(
        "INSERT OR REPLACE INTO step_checkpoints(run_id, node_id, kind, attempt_id, receipt_id, recorded_at) VALUES(?,?,'completion',?,?,?)",
      )
      .run(input.run_id, input.step_id, input.implementer_attempt_id, verificationId, committedAt);
    input.project.project_db
      .prepare(
        "INSERT OR REPLACE INTO step_checkpoints(run_id, node_id, kind, attempt_id, receipt_id, recorded_at) VALUES(?,?,'promotion',?,?,?)",
      )
      .run(input.run_id, input.step_id, input.implementer_attempt_id, verificationId, committedAt);

    settleImplementerProjectSideInTx({
      project_db: input.project.project_db,
      attempt_id: input.implementer_attempt_id,
      session_ref: input.implementer_session_ref,
      model: input.model,
      nowIso: committedAt,
      payload: settlementPayload,
    });

    evaluatePendingStepPreconditionsInTx(input.project.project_db, input.run_id);
    return true;
  });

  if (promoted) {
    settleImplementerControlSide({
      control_db: input.ctx.controlDb,
      attempt_id: input.implementer_attempt_id,
      payload: settlementPayload,
    });
    appendProjectDomainEvent(input.project.project_db, input.project.project_id, 'card_promoted', {
      run_id: input.run_id,
      card_id: input.card_id,
      step_id: input.step_id,
      attempt_id: input.implementer_attempt_id,
      promotion_id: promotionId,
      candidate_digest: input.frozen_snapshot.candidate_digest,
      promoted_paths: input.scope_paths,
      via: 'mcp_review_consumer',
      service_instance_id: input.ctx.instanceId,
    });
  }

  return { promoted, drifted: false };
}

/** Consume queued MCP `review_outbox (delivery='dispatchable')` rows AND resume crash-recovered
 * MCP submissions whose required D13 `review_receipts` already settled before promotion:
 * 1. Captures ONE immutable frozen in-memory snapshot (`bytes` + `sha256` + `mode` + `candidate_digest`).
 * 2. Materializes an isolated read-only snapshot directory so BOTH deterministic checks AND independent review
 *    inspect the EXACT same frozen bytes (NEVER reading the mutable formal workspace!).
 * 3. Validates verdict binding + strict D13 evidence across EVERY required stage receipt.
 * 4. Persists `review_outbox (delivery='acknowledged')`, atomically settles dual-DB review hold & records `review_receipts`.
 * 5. Promotes using that exact frozen snapshot & settles implementer dual-DB hold so `advancePackageIntegrationAndPresentation`
 *    can complete package integration and issue the formal `acceptance_presentations` row! */
export async function consumeQueuedMcpReviewsForRun(
  ctx: ConsumeMcpReviewsContext,
  project: ConsumeMcpReviewsProject,
  runId: string,
  plan: StoredAutonomousPlanBody,
): Promise<ConsumedMcpReviewSummary[]> {
  if (ctx.isAborted()) return [];
  if (
    !tableExists(project.project_db, 'review_outbox') ||
    !tableExists(project.project_db, 'mcp_candidate_submissions') ||
    !tableExists(project.project_db, 'attempts')
  ) {
    return [];
  }

  await withControlPlaneWriteLockAsync(ctx.controlRoot, async () => {
    ensureAutonomousDeliverySchema(project.project_db, ctx.controlDb);
    ensureReviewDurabilityTables(project.project_db);
  });

  const hasOutboxVerDigestCol = (
    project.project_db.prepare('PRAGMA table_info(review_outbox)').all() as Array<{ name: string }>
  ).some((c) => c.name === 'verification_input_digest');
  const hasSubVerDigestCol = (
    project.project_db.prepare('PRAGMA table_info(mcp_candidate_submissions)').all() as Array<{ name: string }>
  ).some((c) => c.name === 'verification_input_digest');
  const outboxVerDigestSelect = hasOutboxVerDigestCol
    ? 'ro.verification_input_digest'
    : 'NULL AS verification_input_digest';
  const subVerDigestSelect = hasSubVerDigestCol
    ? 's.verification_input_digest'
    : 'NULL AS verification_input_digest';

  // Read verification_input_digest EXCLUSIVELY from review_outbox (locked immutably at enqueue time!),
  // NEVER from mutable or newer mcp_candidate_submissions rows!
  const rawQueued = project.project_db
    .prepare(
      `SELECT ro.review_id, ro.project_id, ro.run_id, ro.card_id, ro.step_id, ro.stage,
              ro.implementer_attempt_id, ro.implementer_session_ref,
              ro.reviewer_adapter_id, ro.reviewer_session_ref, ro.candidate_digest,
              ${outboxVerDigestSelect},
              ro.reservation_id, ro.account_reservation_id, ro.model
       FROM review_outbox ro
       JOIN attempts a
         ON a.attempt_id = ro.implementer_attempt_id
        AND a.status = 'active'
       WHERE ro.project_id = ? AND ro.run_id = ? AND ro.delivery = 'dispatchable'
       ORDER BY ro.updated_at ASC, ro.rowid ASC`,
    )
    .all(project.project_id, runId) as Array<Omit<QueuedMcpReviewRow, 'scope_paths_json' | 'submission_summary'>>;

  const queued: QueuedMcpReviewRow[] = [];
  for (const r of rawQueued) {
    const subRow =
      r.verification_input_digest && hasSubVerDigestCol
        ? (project.project_db
            .prepare(
              `SELECT scope_paths_json, summary
               FROM mcp_candidate_submissions
               WHERE run_id=? AND attempt_id=? AND candidate_digest=? AND verification_input_digest=?
               ORDER BY submitted_at DESC, rowid DESC LIMIT 1`,
            )
            .get(r.run_id, r.implementer_attempt_id, r.candidate_digest, r.verification_input_digest) as
            | { scope_paths_json: string; summary: string | null }
            | undefined)
        : (project.project_db
            .prepare(
              `SELECT scope_paths_json, summary
               FROM mcp_candidate_submissions
               WHERE run_id=? AND attempt_id=? AND candidate_digest=?
               ORDER BY submitted_at DESC, rowid DESC LIMIT 1`,
            )
            .get(r.run_id, r.implementer_attempt_id, r.candidate_digest) as
            | { scope_paths_json: string; summary: string | null }
            | undefined);
    if (!subRow) continue;
    queued.push({
      ...r,
      scope_paths_json: subRow.scope_paths_json,
      submission_summary: subRow.summary,
    });
  }

  const summaries: ConsumedMcpReviewSummary[] = [];

  // Phase 1: Consume queued `delivery='dispatchable'` MCP review requests.
  for (const row of queued) {
    if (ctx.isAborted()) break;
    const runState = project.project_db
      .prepare('SELECT intent FROM runs WHERE run_id=? LIMIT 1')
      .get(row.run_id) as { intent: string } | undefined;
    if (runState?.intent !== 'running') continue;

    const cardSpec = plan.cards.find((c) => c.step_id === row.step_id || c.card_id === row.card_id);
    if (!cardSpec) continue;

    let scopePaths: string[];
    try {
      scopePaths = JSON.parse(row.scope_paths_json) as string[];
    } catch {
      scopePaths = [...cardSpec.allowed_paths];
    }

    // 1. Single-read full verification-input snapshot capture (candidate + non-candidate context) BEFORE probes/checks/review!
    // Fail closed if review_outbox lacks a locked verification_input_digest OR if live workspace drifted from enqueue time!
    let frozenSnap: FullMcpVerificationSnapshot | null = null;
    try {
      frozenSnap = captureFullVerificationInputSnapshot(project.project_root, scopePaths);
    } catch {
      frozenSnap = null;
    }
    const missingLockedDigest =
      typeof row.verification_input_digest !== 'string' || row.verification_input_digest.trim().length === 0;
    const inputContextDrifted =
      missingLockedDigest || frozenSnap?.verification_input_digest !== row.verification_input_digest;
    if (!frozenSnap || frozenSnap.candidate_digest !== row.candidate_digest || inputContextDrifted) {
      await withControlPlaneWriteLockAsync(ctx.controlRoot, async () => {
        releaseUnusedDualHold(
          project.project_db,
          ctx.controlDb,
          row.reservation_id,
          row.account_reservation_id,
          row.review_id,
          'mcp_candidate_drifted_before_review',
        );
        atomic(project.project_db, () => {
          project.project_db
            .prepare("UPDATE steps SET disposition='mcp_candidate_drifted_before_review' WHERE run_id=? AND node_id=? AND active_attempt_id=?")
            .run(row.run_id, row.step_id, row.implementer_attempt_id);
        });
        appendProjectDomainEvent(project.project_db, project.project_id, 'mcp_review_aborted_candidate_drifted', {
          run_id: row.run_id,
          card_id: row.card_id,
          step_id: row.step_id,
          review_id: row.review_id,
          expected_digest: row.candidate_digest,
          live_digest: frozenSnap?.candidate_digest ?? null,
          expected_verification_input_digest: row.verification_input_digest,
          live_verification_input_digest: frozenSnap?.verification_input_digest ?? null,
          service_instance_id: ctx.instanceId,
        });
      });
      summaries.push({
        review_id: row.review_id,
        step_id: row.step_id,
        card_id: row.card_id,
        stage: row.stage,
        outcome: 'aborted_drift',
        promoted: false,
      });
      continue;
    }

    // 2. Resolve & probe independent reviewer readiness BEFORE claiming or sending!
    let reviewer: ReviewerAdapter;
    try {
      reviewer = ctx.adapters.getReviewer(row.reviewer_adapter_id);
    } catch {
      await withControlPlaneWriteLockAsync(ctx.controlRoot, async () => {
        appendProjectDomainEvent(project.project_db, project.project_id, 'mcp_review_seat_unavailable', {
          run_id: row.run_id,
          card_id: row.card_id,
          step_id: row.step_id,
          review_id: row.review_id,
          reviewer_adapter_id: row.reviewer_adapter_id,
          reason: `reviewer_not_registered:${row.reviewer_adapter_id}`,
        });
      });
      summaries.push({
        review_id: row.review_id,
        step_id: row.step_id,
        card_id: row.card_id,
        stage: row.stage,
        outcome: 'deferred_seat_unavailable',
        promoted: false,
      });
      continue;
    }
    const readiness = await ctx.probeAdapterReadiness(reviewer, REQUIRED_REVIEWER_CAPABILITIES, {
      denied_read_paths: [project.project_root, ...(ctx.checkSandbox?.denied_read_paths ?? [])],
    });
    if (!readiness.evaluation.execution_ready) {
      await withControlPlaneWriteLockAsync(ctx.controlRoot, async () => {
        appendProjectDomainEvent(project.project_db, project.project_id, 'mcp_review_seat_unavailable', {
          run_id: row.run_id,
          card_id: row.card_id,
          step_id: row.step_id,
          review_id: row.review_id,
          reviewer_adapter_id: row.reviewer_adapter_id,
          reason: readiness.evaluation.reason ?? 'reviewer_not_ready',
        });
      });
      summaries.push({
        review_id: row.review_id,
        step_id: row.step_id,
        card_id: row.card_id,
        stage: row.stage,
        outcome: 'deferred_seat_unavailable',
        promoted: false,
      });
      continue;
    }

    // 3. Materialize ONE isolated verification snapshot directory EXCLUSIVELY from `frozenSnap` in-memory bytes!
    const formalReal = resolveExistingPathPosixOrder(project.project_root);
    const mat = materializeVerificationSnapshotFromMemory(ctx.controlRoot, frozenSnap);
    try {
      // 4. Run deterministic card checks strictly against `mat.snapshotDir` (denying formal workspace reads)!
      const checksOut = await runChecksOnSnapshot(ctx, project.project_root, mat.snapshotDir, cardSpec.checks);
      if (!checksOut.passed) {
        const failedIds = checksOut.failedReason ?? 'check_failed';
        await withControlPlaneWriteLockAsync(ctx.controlRoot, async () => {
          recordVerificationReceipt(project.project_db, {
            verification_id: randomUUID(),
            run_id: row.run_id,
            attempt_id: row.implementer_attempt_id,
            candidate_digest: row.candidate_digest,
            passed: false,
            summary: `mcp_checks_failed:${failedIds}`,
          });
          releaseUnusedDualHold(
            project.project_db,
            ctx.controlDb,
            row.reservation_id,
            row.account_reservation_id,
            row.review_id,
            `mcp_checks_failed:${failedIds}`,
          );
          atomic(project.project_db, () => {
            project.project_db
              .prepare('UPDATE steps SET disposition=? WHERE run_id=? AND node_id=? AND active_attempt_id=?')
              .run(`mcp_checks_failed:${failedIds}`, row.run_id, row.step_id, row.implementer_attempt_id);
          });
        });
        summaries.push({
          review_id: row.review_id,
          step_id: row.step_id,
          card_id: row.card_id,
          stage: row.stage,
          outcome: 'aborted_checks_failed',
          promoted: false,
        });
        continue;
      }

      // 5. Atomically claim `review_outbox` (`dispatchable` -> `sending`) under shared FIFO write lock!
      const claimed = await withControlPlaneWriteLockAsync(ctx.controlRoot, async () =>
        atomic(project.project_db, () => {
          const nowIso = new Date().toISOString();
          const up = project.project_db
            .prepare(
              "UPDATE review_outbox SET delivery='sending', owner_instance_id=?, updated_at=? WHERE review_id=? AND delivery='dispatchable'",
            )
            .run(ctx.instanceId, nowIso, row.review_id);
          if (up.changes === 1 && tableExists(project.project_db, 'execution_sessions')) {
            project.project_db
              .prepare("UPDATE execution_sessions SET status='active' WHERE execution_session_ref=?")
              .run(row.reviewer_session_ref);
          }
          return up.changes === 1;
        }),
      );
      if (!claimed) continue;

      // 6. Execute independent read-only review strictly against `mat.snapshotDir` with formal workspace explicitly denied!
      const mcpBasePrompt =
        cardSpec.review_prompt ??
        `Independently review MCP-submitted candidate ${row.candidate_digest} for card ${row.card_id} (${scopePaths.join(', ')}).${
          row.submission_summary ? ` Summary: ${row.submission_summary}` : ''
        }`;
      const reviewPrompt = composeIndependentReviewPrompt({
        base_prompt: mcpBasePrompt,
        step_id: row.card_id,
        candidate_digest: row.candidate_digest,
        changed_files: [...scopePaths],
        ...(cardSpec.title?.trim() ? { task_title: cardSpec.title } : {}),
        ...(cardSpec.initial_prompt?.trim() ? { task_specification: cardSpec.initial_prompt } : {}),
        ...(cardSpec.allowed_paths.length > 0 ? { allowed_paths: cardSpec.allowed_paths } : {}),
        ...(cardSpec.checks.length > 0 ? { checks: cardSpec.checks } : {}),
      });
      const startedAt = Date.now();
      let verdict: ReviewVerdict | null = null;
      let reviewError: string | null = null;
      try {
        verdict = await reviewer.review({
          review_id: row.review_id,
          project_id: project.project_id,
          run_id: row.run_id,
          scope_kind: 'card',
          workspace_dir: mat.snapshotDir,
          denied_read_paths: [formalReal, ...(ctx.checkSandbox?.denied_read_paths ?? [])],
          prompt: reviewPrompt,
          changed_files: [...scopePaths],
          model: row.model,
          timeout_seconds: cardSpec.review_timeout_seconds ?? 120,
        });
      } catch (err) {
        reviewError = err instanceof Error ? err.message : String(err);
      }

      // Verify reviewer did NOT mutate ANY file (candidate OR context) inside the verification snapshot directory!
      const snapshotUnmodified = isMaterializedSnapshotUnmodified(mat.snapshotDir, scopePaths, frozenSnap);

      // 7. Enforce verdict binding + strict D13 evidence evaluation!
      const impIds = collectImplementerIdentitiesForRun(project.project_db, row.run_id, row.step_id);
      let finalOutcome:
        | 'passed'
        | 'changes_required'
        | 'insufficient_evidence'
        | 'unavailable'
        | 'timed_out'
        | 'invalid_output'
        | 'error';
      let finalSummary: string | null = null;

      if (!verdict) {
        finalOutcome = 'error';
        finalSummary = reviewError ?? 'reviewer_execution_threw';
      } else if (!snapshotUnmodified) {
        finalOutcome = 'error';
        finalSummary = 'reviewer_mutated_verification_snapshot';
      } else {
        const binding = validateVerdictBinding(
          verdict,
          row.review_id,
          row.reviewer_adapter_id,
          row.implementer_session_ref ?? '',
        );
        if (!binding.ok) {
          finalOutcome = 'invalid_output';
          finalSummary = binding.reason ?? 'verdict_binding_invalid';
        } else if (verdict.outcome === 'pass') {
          const d13 = evaluateReviewReceiptEvidence({
            reviewer_adapter_id: row.reviewer_adapter_id,
            reviewer_session_ref: row.reviewer_session_ref,
            implementer_session_ref: row.implementer_session_ref,
            review_id: row.review_id,
            implementer_attempt_id: row.implementer_attempt_id,
            implementer_sessions: impIds.sessions,
            implementer_attempt_ids: impIds.attemptIds,
            implementer_native_sessions: impIds.nativeSessions,
            implementer_native_threads: impIds.nativeThreads,
            declaration: reviewer.manifest.review_evidence,
            verdict_json_present: true,
            native_session_id: verdict.native_session_id ?? null,
            native_thread_id: null,
            isolation_evidence:
              verdict.isolation_evidence && typeof verdict.isolation_evidence === 'object'
                ? (verdict.isolation_evidence as unknown as Record<string, unknown>)
                : null,
          });
          if (!d13.sufficient) {
            finalOutcome = 'insufficient_evidence';
            finalSummary = `d13_insufficient_evidence:${d13.reasons.join(',')}`;
          } else {
            finalOutcome = 'passed';
            finalSummary = verdict.summary || 'Independent D13 review passed.';
          }
        } else {
          finalOutcome = verdict.outcome;
          finalSummary = verdict.summary || `review_${verdict.outcome}`;
        }
      }

      const durationMs = verdict ? Math.max(0, Math.floor(verdict.duration_ms)) : Math.max(0, Date.now() - startedAt);
      const workerStatus: 'completed' | 'failed' | 'timed_out' | 'error' =
        finalOutcome === 'passed' || finalOutcome === 'changes_required' || finalOutcome === 'insufficient_evidence'
          ? 'completed'
          : finalOutcome === 'timed_out'
            ? 'timed_out'
            : finalOutcome === 'error'
              ? 'error'
              : 'failed';
      const verdictJson = JSON.stringify({
        outcome: finalOutcome,
        fault_classification: verdict?.fault_classification ?? (finalOutcome === 'passed' ? 'none' : 'execution_fault'),
        summary: finalSummary,
        findings: verdict?.findings ?? [],
        raw_output_excerpt: verdict?.raw_output_excerpt ?? null,
        observed_cli_version: verdict?.observed_cli_version ?? null,
        usage: verdict?.usage ?? null,
        duration_ms: durationMs,
        native_session_id: verdict?.native_session_id ?? null,
        native_turn_id: verdict?.native_turn_id ?? null,
        isolation_evidence: verdict?.isolation_evidence ?? null,
        adapter_evidence_declaration: reviewer.manifest.review_evidence ?? null,
        verification_input_digest: frozenSnap.verification_input_digest,
      });

      // 8 & 9. Window 3 durable ack + atomic dual-DB review settlement + review_receipts + outbox retire under shared write lock!
      const ackAt = new Date().toISOString();
      const usageRecord = verdict?.usage
        ? {
            input_tokens: verdict.usage.input_tokens ?? null,
            output_tokens: verdict.usage.output_tokens ?? null,
            cached_input_tokens: verdict.usage.cached_input_tokens ?? null,
            total_tokens: verdict.usage.total_tokens ?? null,
            meter_source: verdict.usage.meter_source ?? 'unknown',
          }
        : {
            input_tokens: null,
            output_tokens: null,
            cached_input_tokens: null,
            total_tokens: null,
            meter_source: 'unknown',
          };
      const settledAt = new Date().toISOString();
      const settlementObj = {
        attempt_id: row.review_id,
        run_id: row.run_id,
        step_id: `${row.step_id}:${row.stage}`,
        session_ref: row.reviewer_session_ref,
        adapter_id: row.reviewer_adapter_id,
        model: row.model,
        worker_status: workerStatus,
        exit_code: workerStatus === 'completed' ? 0 : null,
        duration_ms: durationMs,
        native_session_id: verdict?.native_session_id ?? null,
        native_turn_id: verdict?.native_turn_id ?? null,
        predecessor_attempt_id: row.implementer_attempt_id,
        usage: usageRecord,
        ...(verdict?.isolation_evidence ? { isolation_evidence: verdict.isolation_evidence } : {}),
        settled_at: settledAt,
      };
      const settlementBody = JSON.stringify(settlementObj);
      const settlementResult = JSON.stringify({
        status: 'settled',
        worker_status: workerStatus,
        duration_ms: durationMs,
        total_tokens: usageRecord.total_tokens,
        meter_source: usageRecord.meter_source,
      });
      const usageDigest = canonicalDigest({
        kind: 'attempt_meter_settlement',
        project_id: project.project_id,
        run_id: row.run_id,
        attempt_id: row.review_id,
      });

      await withControlPlaneWriteLockAsync(ctx.controlRoot, async () => {
        atomic(project.project_db, () => {
          project.project_db
            .prepare("UPDATE review_outbox SET delivery='acknowledged', response_json=?, updated_at=? WHERE review_id=?")
            .run(verdictJson, ackAt, row.review_id);
        });

        atomic(project.project_db, () => {
          if (tableExists(project.project_db, 'execution_sessions')) {
            project.project_db
              .prepare(
                `UPDATE execution_sessions
                 SET status='closed',
                     native_session_id=COALESCE(?, native_session_id),
                     native_turn_id=COALESCE(?, native_turn_id),
                     evidence=?
                 WHERE execution_session_ref=?`,
              )
              .run(
                verdict?.native_session_id ?? null,
                verdict?.native_turn_id ?? row.review_id,
                JSON.stringify([settlementObj]),
                row.reviewer_session_ref,
              );
          }
          project.project_db
            .prepare(
              `UPDATE budget_reservations
               SET status='settled', phase='confirmed', settlement_body=?, settlement_result=?, blocked_reason=NULL
               WHERE reservation_id=? AND status='held'`,
            )
            .run(settlementBody, settlementResult, row.reservation_id);
          if (tableExists(project.project_db, 'usage_entries')) {
            const exists = project.project_db
              .prepare("SELECT 1 FROM usage_entries WHERE kind='meter' AND original_digest=?")
              .get(usageDigest);
            if (!exists) {
              project.project_db
                .prepare(
                  `INSERT INTO usage_entries(entry_id, kind, original_digest, original_receipt, collected_attempt_id, native_key, observation, raw_data, details, validation_reason, observed_by, recorded_at)
                   VALUES(?,'meter',?,?,?,?,?,?,?,NULL,?,?)`,
                )
                .run(
                  randomUUID(),
                  usageDigest,
                  JSON.stringify({
                    digest: usageDigest,
                    byte_length: String(settlementBody.length),
                    media_type: 'application/json',
                  }),
                  row.review_id,
                  verdict?.native_turn_id ?? verdict?.native_session_id ?? row.review_id,
                  JSON.stringify(usageRecord),
                  settlementBody,
                  JSON.stringify({
                    model: row.model,
                    duration_ms: durationMs,
                    worker_status: workerStatus,
                    meter_source: usageRecord.meter_source,
                    unknown_fields: usageRecord.total_tokens === null ? ['total_tokens'] : [],
                  }),
                  row.reviewer_adapter_id,
                  settledAt,
                );
            }
          }
          recordReviewReceiptInTx(project.project_db, {
            review_id: row.review_id,
            project_id: project.project_id,
            run_id: row.run_id,
            card_id: row.card_id,
            step_id: row.step_id,
            implementer_attempt_id: row.implementer_attempt_id,
            implementer_session_ref: row.implementer_session_ref,
            candidate_digest: row.candidate_digest,
            stage: row.stage,
            reviewer_adapter_id: row.reviewer_adapter_id,
            reviewer_session_ref: row.reviewer_session_ref,
            outcome: finalOutcome,
            summary: finalSummary,
            verdict_json: verdictJson,
          });
          project.project_db
            .prepare("UPDATE review_outbox SET delivery='retired', updated_at=? WHERE review_id=?")
            .run(settledAt, row.review_id);
        });

        if (ctx.controlDb && tableExists(ctx.controlDb, 'account_reservations')) {
          atomic(ctx.controlDb, () => {
            if (row.account_reservation_id) {
              ctx.controlDb!
                .prepare(
                  `UPDATE account_reservations
                   SET status='settled', phase='confirmed', settlement_body=?, settlement_result=?, blocked_reason=NULL
                   WHERE reservation_id=? AND status='held'`,
                )
                .run(settlementBody, settlementResult, row.account_reservation_id);
            } else {
              ctx.controlDb!
                .prepare(
                  `UPDATE account_reservations
                   SET status='settled', phase='confirmed', settlement_body=?, settlement_result=?, blocked_reason=NULL
                   WHERE attempt_id=? AND status='held'`,
                )
                .run(settlementBody, settlementResult, row.review_id);
            }
          });
        }
        if (tableExists(project.project_db, 'project_closeout_facts')) {
          try {
            recordCloseoutFact({
              project_db: project.project_db,
              project_id: project.project_id,
              run_id: row.run_id,
              milestone_id: plan.milestone_id,
              fact_kind: 'business_review',
              outcome: finalOutcome === 'passed' ? 'passed' : 'failed',
              summary: `MCP ${row.stage} review for ${row.card_id}: ${finalOutcome}${finalSummary ? ` (${finalSummary})` : ''}`,
              evidence: {
                review_id: row.review_id,
                card_id: row.card_id,
                step_id: row.step_id,
                stage: row.stage,
                candidate_digest: row.candidate_digest,
                reviewer_adapter_id: row.reviewer_adapter_id,
                reviewer_session_ref: row.reviewer_session_ref,
                outcome: finalOutcome,
              },
            });
          } catch {
            // Closeout fact projection is best-effort if closeout tables are minimal.
          }
        }

        appendProjectDomainEvent(project.project_db, project.project_id, 'mcp_review_completed', {
          run_id: row.run_id,
          card_id: row.card_id,
          step_id: row.step_id,
          review_id: row.review_id,
          stage: row.stage,
          outcome: finalOutcome,
          candidate_digest: row.candidate_digest,
          reviewer_adapter_id: row.reviewer_adapter_id,
          service_instance_id: ctx.instanceId,
        });

        if (finalOutcome !== 'passed') {
          recordVerificationReceipt(project.project_db, {
            verification_id: randomUUID(),
            run_id: row.run_id,
            attempt_id: row.implementer_attempt_id,
            candidate_digest: row.candidate_digest,
            passed: false,
            summary: `mcp_review_${finalOutcome}:${finalSummary ?? ''}`,
          });
          atomic(project.project_db, () => {
            project.project_db
              .prepare('UPDATE steps SET disposition=? WHERE run_id=? AND node_id=? AND active_attempt_id=?')
              .run(`mcp_review_${finalOutcome}`, row.run_id, row.step_id, row.implementer_attempt_id);
          });
        }
      });

      if (finalOutcome !== 'passed') {
        summaries.push({
          review_id: row.review_id,
          step_id: row.step_id,
          card_id: row.card_id,
          stage: row.stage,
          outcome: finalOutcome,
          promoted: false,
        });
        continue;
      }

      // 10. Multi-stage convergence (re-verifying D13 on EVERY required stage!) + promote using exact frozen snapshot!
      const requiredStages = resolveEffectiveRequiredReviewStages(cardSpec.verification_policy, {
        internal_reviewer_adapter_id: plan.internal_reviewer_adapter_id,
        external_reviewer_adapter_id: plan.external_reviewer_adapter_id,
      });
      const stagesToCheck = requiredStages.length > 0 ? requiredStages : [row.stage];
      const expectedStageAdapters = {
        internal_independent: plan.internal_reviewer_adapter_id ?? null,
        external_reviewer: plan.external_reviewer_adapter_id ?? null,
      };
      const promoRes = await tryPromoteVerifiedMcpCandidate({
        ctx,
        project,
        run_id: row.run_id,
        card_id: row.card_id,
        step_id: row.step_id,
        package_id: cardSpec.package_id,
        model: cardSpec.model,
        implementer_attempt_id: row.implementer_attempt_id,
        implementer_session_ref: row.implementer_session_ref,
        scope_paths: scopePaths,
        frozen_snapshot: frozenSnap,
        stages_to_check: stagesToCheck,
        expected_stage_adapters: expectedStageAdapters,
      });

      summaries.push({
        review_id: row.review_id,
        step_id: row.step_id,
        card_id: row.card_id,
        stage: row.stage,
        outcome: promoRes.drifted ? 'aborted_drift' : 'passed',
        promoted: promoRes.promoted,
      });
    } finally {
      mat.cleanup();
    }
  }

  // Phase 2: Crash-recovery resumption for active MCP attempts whose `review_receipts` already settled
  // (e.g., daemon crashed after `review_outbox='acknowledged'` or after `review_receipts` commit before promotion!).
  if (!ctx.isAborted() && tableExists(project.project_db, 'review_receipts')) {
    const activeMcpAttempts = project.project_db
      .prepare(
        `SELECT s.submission_id, s.run_id, s.card_id, s.step_id, s.attempt_id,
                s.candidate_digest, ${subVerDigestSelect}, s.scope_paths_json, a.execution_session_ref
         FROM mcp_candidate_submissions s
         JOIN attempts a ON a.attempt_id = s.attempt_id AND a.status = 'active'
         JOIN steps st ON st.run_id = s.run_id AND st.node_id = s.step_id
           AND st.lifecycle = 'running' AND st.active_attempt_id = s.attempt_id
         JOIN runs r ON r.run_id = s.run_id AND r.intent = 'running'
         WHERE s.project_id = ? AND s.run_id = ?
         ORDER BY s.submitted_at DESC, s.rowid DESC`,
      )
      .all(project.project_id, runId) as Array<{
      submission_id: string;
      run_id: string;
      card_id: string;
      step_id: string;
      attempt_id: string;
      candidate_digest: string;
      verification_input_digest: string | null;
      scope_paths_json: string;
      execution_session_ref: string | null;
    }>;

    const seenAttempts = new Set<string>();
    for (const sub of activeMcpAttempts) {
      if (ctx.isAborted()) break;
      if (seenAttempts.has(sub.attempt_id)) continue;
      seenAttempts.add(sub.attempt_id);

      const pendingOutbox = project.project_db
        .prepare(
          `SELECT 1 FROM review_outbox
           WHERE project_id=? AND run_id=? AND step_id=?
             AND delivery IN ('dispatchable','sending','acknowledged')
           LIMIT 1`,
        )
        .get(project.project_id, sub.run_id, sub.step_id);
      if (pendingOutbox) continue;

      const cardSpec = plan.cards.find((c) => c.step_id === sub.step_id || c.card_id === sub.card_id);
      if (!cardSpec) continue;

      const requiredStages = resolveEffectiveRequiredReviewStages(cardSpec.verification_policy, {
        internal_reviewer_adapter_id: plan.internal_reviewer_adapter_id,
        external_reviewer_adapter_id: plan.external_reviewer_adapter_id,
      });
      if (requiredStages.length === 0) continue;

      let scopePaths: string[];
      try {
        scopePaths = JSON.parse(sub.scope_paths_json) as string[];
      } catch {
        scopePaths = [...cardSpec.allowed_paths];
      }

      let frozenSnap: FullMcpVerificationSnapshot | null = null;
      try {
        frozenSnap = captureFullVerificationInputSnapshot(project.project_root, scopePaths);
      } catch {
        frozenSnap = null;
      }
      const subContextDrifted =
        typeof sub.verification_input_digest !== 'string' ||
        sub.verification_input_digest.trim().length === 0 ||
        frozenSnap?.verification_input_digest !== sub.verification_input_digest;
      if (!frozenSnap || frozenSnap.candidate_digest !== sub.candidate_digest || subContextDrifted) {
        await withControlPlaneWriteLockAsync(ctx.controlRoot, async () => {
          atomic(project.project_db, () => {
            project.project_db
              .prepare("UPDATE steps SET disposition='mcp_candidate_drifted_before_promotion' WHERE run_id=? AND node_id=? AND active_attempt_id=?")
              .run(sub.run_id, sub.step_id, sub.attempt_id);
          });
        });
        summaries.push({
          review_id: sub.submission_id,
          step_id: sub.step_id,
          card_id: sub.card_id,
          stage: 'resumed_promotion',
          outcome: 'aborted_drift',
          promoted: false,
        });
        continue;
      }

      const expectedStageAdapters = {
        internal_independent: plan.internal_reviewer_adapter_id ?? null,
        external_reviewer: plan.external_reviewer_adapter_id ?? null,
      };

      // Only resume when EVERY required stage already has a strictly D13-verified passed receipt
      // bound to the EXACT SAME full verification_input_digest!
      if (
        !verifyAllRequiredStagesD13({
          project_db: project.project_db,
          adapters: ctx.adapters,
          project_id: project.project_id,
          run_id: sub.run_id,
          step_id: sub.step_id,
          candidate_digest: sub.candidate_digest,
          expected_verification_input_digest: frozenSnap.verification_input_digest,
          required_stages: requiredStages,
          expected_stage_adapters: expectedStageAdapters,
        })
      ) {
        continue;
      }

      // Run deterministic checks on an isolated frozen snapshot materialized EXCLUSIVELY from memory if no passed receipt exists!
      const existingPassedVer = tableExists(project.project_db, 'verification_receipts')
        ? project.project_db
            .prepare(
              'SELECT 1 FROM verification_receipts WHERE run_id=? AND attempt_id=? AND candidate_digest=? AND passed=1 LIMIT 1',
            )
            .get(sub.run_id, sub.attempt_id, sub.candidate_digest)
        : null;
      if (!existingPassedVer) {
        const mat = materializeVerificationSnapshotFromMemory(ctx.controlRoot, frozenSnap);
        let checksPassed = false;
        let failedReason: string | null = null;
        try {
          const checksOut = await runChecksOnSnapshot(ctx, project.project_root, mat.snapshotDir, cardSpec.checks);
          checksPassed = checksOut.passed;
          failedReason = checksOut.failedReason;
        } finally {
          mat.cleanup();
        }
        if (!checksPassed) {
          await withControlPlaneWriteLockAsync(ctx.controlRoot, async () => {
            recordVerificationReceipt(project.project_db, {
              verification_id: randomUUID(),
              run_id: sub.run_id,
              attempt_id: sub.attempt_id,
              candidate_digest: sub.candidate_digest,
              passed: false,
              summary: `mcp_resumed_checks_failed:${failedReason ?? 'check_failed'}`,
            });
            atomic(project.project_db, () => {
              project.project_db
                .prepare('UPDATE steps SET disposition=? WHERE run_id=? AND node_id=? AND active_attempt_id=?')
                .run(`mcp_checks_failed:${failedReason ?? 'check_failed'}`, sub.run_id, sub.step_id, sub.attempt_id);
            });
          });
          summaries.push({
            review_id: sub.submission_id,
            step_id: sub.step_id,
            card_id: sub.card_id,
            stage: 'resumed_promotion',
            outcome: 'aborted_checks_failed',
            promoted: false,
          });
          continue;
        }
      }

      const promoRes = await tryPromoteVerifiedMcpCandidate({
        ctx,
        project,
        run_id: sub.run_id,
        card_id: sub.card_id,
        step_id: sub.step_id,
        package_id: cardSpec.package_id,
        model: cardSpec.model,
        implementer_attempt_id: sub.attempt_id,
        implementer_session_ref: sub.execution_session_ref,
        scope_paths: scopePaths,
        frozen_snapshot: frozenSnap,
        stages_to_check: requiredStages,
        expected_stage_adapters: expectedStageAdapters,
      });
      summaries.push({
        review_id: sub.submission_id,
        step_id: sub.step_id,
        card_id: sub.card_id,
        stage: 'resumed_promotion',
        outcome: promoRes.drifted ? 'aborted_drift' : 'passed',
        promoted: promoRes.promoted,
      });
    }
  }

  return summaries;
}
