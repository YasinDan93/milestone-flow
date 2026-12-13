import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  computeResponsibilityScores,
  type BusinessReviewOutcome,
  type FaultScoreItem,
  type ResponsibilityScoreSummary,
} from '../domain/progress/metrics.ts';
import type { ReviewEvidenceDeclaration } from '../domain/execution/adapters.ts';
import { canonicalDigest } from '../protocol/canonical-json.ts';
import { ProtocolError } from '../protocol/errors.ts';
import { atomic } from '../storage/project-store.ts';
import {
  evaluateReviewReceiptEvidence,
  isValidReviewEvidenceDeclaration,
  resolveEffectiveRequiredReviewStages,
} from './review-evidence.ts';

export { evaluateReviewReceiptEvidence, resolveEffectiveRequiredReviewStages };

export interface ReviewReceiptRecord {
  review_id: string;
  project_id: string;
  run_id: string;
  card_id: string;
  step_id: string;
  implementer_attempt_id: string;
  implementer_session_ref: string | null;
  candidate_digest: string;
  stage: 'internal_independent' | 'external_reviewer';
  reviewer_adapter_id: string;
  reviewer_session_ref: string;
  outcome: 'passed' | 'changes_required' | 'insufficient_evidence' | 'unavailable' | 'timed_out' | 'invalid_output' | 'error';
  summary: string | null;
  verdict_json?: string | null;
  recorded_at: string;
}

/** Ensure durable `review_outbox` (3-window independent review delivery tracking) and
 * `review_receipts` (verified independent review evidence read back by closeout) exist. */
export function ensureReviewDurabilityTables(project_db: Database.Database): void {
  project_db.exec(`
    CREATE TABLE IF NOT EXISTS review_outbox (
      review_id TEXT PRIMARY KEY NOT NULL,
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      card_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      stage TEXT NOT NULL CHECK(stage IN ('internal_independent','external_reviewer')),
      implementer_attempt_id TEXT NOT NULL,
      implementer_session_ref TEXT,
      reviewer_adapter_id TEXT NOT NULL,
      reviewer_session_ref TEXT NOT NULL,
      candidate_digest TEXT NOT NULL,
      reservation_id TEXT NOT NULL,
      account_reservation_id TEXT,
      model TEXT NOT NULL,
      delivery TEXT NOT NULL CHECK(delivery IN ('dispatchable','sending','acknowledged','unknown_delivery','retired')),
      owner_instance_id TEXT,
      response_json TEXT,
      updated_at TEXT NOT NULL,
      verification_input_digest TEXT
    ) STRICT;

    CREATE TABLE IF NOT EXISTS review_receipts (
      review_id TEXT PRIMARY KEY NOT NULL,
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      card_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      implementer_attempt_id TEXT NOT NULL,
      implementer_session_ref TEXT,
      candidate_digest TEXT NOT NULL,
      stage TEXT NOT NULL CHECK(stage IN ('internal_independent','external_reviewer')),
      reviewer_adapter_id TEXT NOT NULL,
      reviewer_session_ref TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK(outcome IN ('passed','changes_required','insufficient_evidence','unavailable','timed_out','invalid_output','error')),
      summary TEXT,
      verdict_json TEXT,
      recorded_at TEXT NOT NULL
    ) STRICT;
  `);
  const outboxCols = project_db.prepare('PRAGMA table_info(review_outbox)').all() as Array<{ name: string }>;
  if (!outboxCols.some((c) => c.name === 'verification_input_digest')) {
    project_db.exec('ALTER TABLE review_outbox ADD COLUMN verification_input_digest TEXT');
  }
  const cols = project_db.prepare('PRAGMA table_info(review_receipts)').all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === 'verdict_json')) {
    project_db.exec('ALTER TABLE review_receipts ADD COLUMN verdict_json TEXT');
  }
}

export type ReviewReceiptInput = Omit<ReviewReceiptRecord, 'review_id' | 'recorded_at' | 'implementer_session_ref' | 'summary' | 'verdict_json'> & {
  review_id?: string;
  implementer_session_ref?: string | null;
  summary?: string | null;
  verdict_json?: string | null;
  recorded_at?: string;
};

/** Insert/preserve a durable independent review receipt INSIDE an existing SQLite transaction
 * (call `ensureReviewDurabilityTables(project_db)` before starting the transaction). */
export function recordReviewReceiptInTx(
  project_db: Database.Database,
  input: ReviewReceiptInput,
): ReviewReceiptRecord {
  const record: ReviewReceiptRecord = {
    review_id: input.review_id ?? randomUUID(),
    project_id: input.project_id,
    run_id: input.run_id,
    card_id: input.card_id,
    step_id: input.step_id,
    implementer_attempt_id: input.implementer_attempt_id,
    implementer_session_ref: input.implementer_session_ref ?? null,
    candidate_digest: input.candidate_digest,
    stage: input.stage,
    reviewer_adapter_id: input.reviewer_adapter_id,
    reviewer_session_ref: input.reviewer_session_ref,
    outcome: input.outcome,
    summary: input.summary ?? null,
    verdict_json: input.verdict_json ?? null,
    recorded_at: input.recorded_at ?? new Date().toISOString(),
  };
  project_db
    .prepare(
      `INSERT OR IGNORE INTO review_receipts(
         review_id, project_id, run_id, card_id, step_id,
         implementer_attempt_id, implementer_session_ref, candidate_digest,
         stage, reviewer_adapter_id, reviewer_session_ref, outcome, summary, verdict_json, recorded_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      record.review_id,
      record.project_id,
      record.run_id,
      record.card_id,
      record.step_id,
      record.implementer_attempt_id,
      record.implementer_session_ref,
      record.candidate_digest,
      record.stage,
      record.reviewer_adapter_id,
      record.reviewer_session_ref,
      record.outcome,
      record.summary,
      record.verdict_json ?? null,
      record.recorded_at,
    );
  return record;
}

/** Persist a durable independent review receipt bound to (project_id, run_id, card_id, step_id,
 * candidate_digest, implementer_attempt_id, implementer_session_ref, reviewer_adapter_id, reviewer_session_ref). */
export function recordReviewReceipt(
  project_db: Database.Database,
  input: ReviewReceiptInput,
): ReviewReceiptRecord {
  ensureReviewDurabilityTables(project_db);
  return atomic(project_db, () => recordReviewReceiptInTx(project_db, input));
}

export interface CloseoutFactRecord {
  fact_id: string;
  run_id: string;
  project_id: string;
  milestone_id: string;
  fact_kind: 'technical_check' | 'business_review' | 'human_acceptance' | 'late_evidence' | 'historical_failure';
  outcome: 'passed' | 'failed' | 'accepted' | 'changes_requested' | 'note';
  summary: string;
  evidence: Record<string, unknown>;
  recorded_at: string;
}

export interface NextStepProposal {
  recommendation:
    | 'advance_next_milestone'
    | 'address_changes_requested'
    | 'resolve_blocked_faults'
    | 'complete_technical_verification'
    | 'address_business_review_findings'
    | 'complete_business_review'
    | 'review_insufficient_evidence_for_human_acceptance'
    | 'await_human_acceptance';
  rationale: string;
  based_on_facts: string[];
  /** Strictly read-only proposal: closeout NEVER auto-dispatches or starts the next milestone! */
  auto_dispatched: false;
}

export interface MilestoneCloseoutProjection {
  project_id: string;
  milestone_id: string;
  run_id: string;
  projection_version: number;
  snapshot_digest: string;
  scores: ResponsibilityScoreSummary;
  facts: CloseoutFactRecord[];
  late_facts_count: number;
  next_step_proposal: NextStepProposal;
}

function tableExists(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function assertRunMatchesProjectAndMilestone(
  db: Database.Database,
  run_id: string,
  project_id: string,
  milestone_id: string,
): void {
  if (!tableExists(db, 'run_identities')) return;
  const row = db
    .prepare('SELECT project_id, milestone_id FROM run_identities WHERE run_id=?')
    .get(run_id) as { project_id: string; milestone_id: string } | undefined;
  if (!row || row.project_id !== project_id || row.milestone_id !== milestone_id) {
    throw new ProtocolError(
      'FORBIDDEN',
      `Run "${run_id}" does not match project "${project_id}" / milestone "${milestone_id}".`,
    );
  }
}

/** Append an immutable closeout fact strictly validated against `(run_id, project_id, milestone_id)`.
 * Never overwrites or erases prior closeout facts! */
export function recordCloseoutFact(input: {
  project_db: Database.Database;
  run_id: string;
  project_id: string;
  milestone_id: string;
  fact_kind: CloseoutFactRecord['fact_kind'];
  outcome: CloseoutFactRecord['outcome'];
  summary: string;
  evidence?: Record<string, unknown>;
  recorded_at?: string;
}): CloseoutFactRecord {
  if (!input.summary?.trim()) {
    throw new ProtocolError('INVALID_ARGUMENT', 'Closeout fact summary is required.');
  }
  assertRunMatchesProjectAndMilestone(input.project_db, input.run_id, input.project_id, input.milestone_id);

  const factId = randomUUID();
  const recordedAt = input.recorded_at ?? new Date().toISOString();
  const evidence = input.evidence ?? {};

  atomic(input.project_db, () => {
    input.project_db
      .prepare(
        `INSERT INTO project_closeout_facts(fact_id, run_id, project_id, milestone_id, fact_kind, outcome, summary, evidence_json, recorded_at)
         VALUES(?,?,?,?,?,?,?,?,?)`,
      )
      .run(factId, input.run_id, input.project_id, input.milestone_id, input.fact_kind, input.outcome, input.summary.trim(), JSON.stringify(evidence), recordedAt);
  });

  // Publish the immutable as-of closeout snapshot right alongside the originating write event
  // so read-only GET queries never mutate closeout history!
  if (tableExists(input.project_db, 'project_closeout_snapshots')) {
    buildMilestoneCloseout({
      project_db: input.project_db,
      project_id: input.project_id,
      milestone_id: input.milestone_id,
      run_id: input.run_id,
      persist_snapshot: true,
    });
  }

  return {
    fact_id: factId,
    run_id: input.run_id,
    project_id: input.project_id,
    milestone_id: input.milestone_id,
    fact_kind: input.fact_kind,
    outcome: input.outcome,
    summary: input.summary.trim(),
    evidence,
    recorded_at: recordedAt,
  };
}

/** Explicitly persist an immutable as-of closeout snapshot (e.g. after a verified acceptance decision). */
export function publishCloseoutSnapshot(input: {
  project_db: Database.Database;
  project_id: string;
  milestone_id: string;
  run_id: string;
  base_execution_score?: number | null;
  design_score?: number | null;
}): MilestoneCloseoutProjection {
  return buildMilestoneCloseout({ ...input, persist_snapshot: true });
}

/** Build a Milestone Closeout snapshot strictly scoped to `(project_id, milestone_id, run_id)`:
 * - Validates tuple against `run_identities` so prior-run passing facts can NEVER mask a failing current run!
 * - Evaluates BOTH required `package_integrations` AND `technical_check` facts (a passing note can NEVER hide a failed/invalidated/missing required package!).
 * - Separates technical, business (including failed vs unknown), and human acceptance outcomes cleanly.
 * - Persists an immutable as-of snapshot by `snapshot_digest` in `project_closeout_snapshots` when present so late facts append a new version without losing earlier snapshots! */
export function buildMilestoneCloseout(input: {
  project_db: Database.Database;
  project_id: string;
  milestone_id: string;
  run_id: string;
  base_execution_score?: number | null;
  design_score?: number | null;
  persist_snapshot?: boolean;
}): MilestoneCloseoutProjection {
  assertRunMatchesProjectAndMilestone(input.project_db, input.run_id, input.project_id, input.milestone_id);

  // Scope facts strictly to THIS run_id (keeping prior runs as history only!).
  const facts: CloseoutFactRecord[] = tableExists(input.project_db, 'project_closeout_facts')
    ? (input.project_db
        .prepare(
          `SELECT fact_id, run_id, project_id, milestone_id, fact_kind, outcome, summary, evidence_json, recorded_at
           FROM project_closeout_facts
           WHERE project_id=? AND milestone_id=? AND run_id=?
           ORDER BY recorded_at ASC, fact_id ASC`,
        )
        .all(input.project_id, input.milestone_id, input.run_id) as {
          fact_id: string;
          run_id: string;
          project_id: string;
          milestone_id: string;
          fact_kind: CloseoutFactRecord['fact_kind'];
          outcome: CloseoutFactRecord['outcome'];
          summary: string;
          evidence_json: string;
          recorded_at: string;
        }[]).map((r) => ({
        fact_id: r.fact_id,
        run_id: r.run_id,
        project_id: r.project_id,
        milestone_id: r.milestone_id,
        fact_kind: r.fact_kind,
        outcome: r.outcome,
        summary: r.summary,
        evidence: JSON.parse(r.evidence_json) as Record<string, unknown>,
        recorded_at: r.recorded_at,
      }))
    : [];

  // Derive required package set from BOTH runs.frozen_body.packages AND card_acceptances for this run.
  const requiredPackageSet = new Set<string>();
  if (tableExists(input.project_db, 'runs')) {
    const runRow = input.project_db
      .prepare('SELECT frozen_body FROM runs WHERE run_id=? AND project_id=?')
      .get(input.run_id, input.project_id) as { frozen_body: string } | undefined;
    if (runRow) {
      try {
        const parsed = JSON.parse(runRow.frozen_body) as { packages?: string[] };
        if (Array.isArray(parsed.packages)) {
          for (const p of parsed.packages) {
            if (typeof p === 'string' && p.trim().length > 0) requiredPackageSet.add(p.trim());
          }
        }
      } catch { /* ignore */ }
    }
  }
  if (tableExists(input.project_db, 'card_acceptances')) {
    const cardPkgs = input.project_db
      .prepare('SELECT DISTINCT package_id FROM card_acceptances WHERE run_id=?')
      .all(input.run_id) as { package_id: string }[];
    for (const cp of cardPkgs) {
      if (cp.package_id?.trim()) requiredPackageSet.add(cp.package_id.trim());
    }
  }
  const requiredPackages = [...requiredPackageSet];

  // Evaluate technical checks from BOTH package_integrations AND technical_check facts for THIS run!
  // A passing technical note alone (without verified package integrations) can NEVER produce technical_outcome='passed'!
  let techPassed: boolean | null = null;
  const techFacts = facts.filter((f) => f.fact_kind === 'technical_check');
  const pkgRows = tableExists(input.project_db, 'package_integrations')
    ? (input.project_db
        .prepare('SELECT package_id, status FROM package_integrations WHERE run_id=? ORDER BY recorded_at ASC')
        .all(input.run_id) as { package_id: string; status: string }[])
    : [];

  const latestPkgStatus = new Map<string, string>();
  for (const pr of pkgRows) latestPkgStatus.set(pr.package_id, pr.status);

  const anyPkgFailedOrInvalid = [...latestPkgStatus.values()].some((st) => st !== 'passed');
  const missingRequiredPkg = requiredPackages.some((pkgId) => latestPkgStatus.get(pkgId) !== 'passed');
  const anyTechFactFailed = techFacts.some((f) => f.outcome === 'failed');

  if (anyPkgFailedOrInvalid || anyTechFactFailed) {
    techPassed = false;
  } else if (requiredPackages.length > 0) {
    techPassed = !missingRequiredPkg;
  } else if (latestPkgStatus.size > 0) {
    techPassed = [...latestPkgStatus.values()].every((st) => st === 'passed');
  } else {
    // No required package membership and no package integrations recorded -> keep unknown!
    techPassed = null;
  }

  // Derive business review strictly for THIS project & run by reading back REAL durable `review_receipts`
  // bound to (project_id, run_id, card/step, exact candidate_digest) and verifying genuine independent review context!
  // Bare reviewer adapter name strings (e.g. `rev-ext` without a real durable review receipt), wrong candidate digests,
  // or receipts from an implementer/repairer execution session NEVER satisfy business closeout!
  // Same model/adapter family in a genuinely separate independent `reviewer_session_ref` DOES satisfy closeout!
  let bizPassed: boolean | null = null;
  const bizFacts = facts.filter((f) => f.fact_kind === 'business_review');
  const hasVerdictJsonCol = tableExists(input.project_db, 'review_receipts')
    ? (input.project_db.prepare('PRAGMA table_info(review_receipts)').all() as Array<{ name: string }>).some(
        (c) => c.name === 'verdict_json',
      )
    : false;
  const reviewReceipts = tableExists(input.project_db, 'review_receipts')
    ? (input.project_db
        .prepare(
          `SELECT review_id, project_id, run_id, card_id, step_id, implementer_attempt_id,
                  implementer_session_ref, candidate_digest, stage, reviewer_adapter_id,
                  reviewer_session_ref, outcome, summary, ${hasVerdictJsonCol ? 'verdict_json' : 'NULL AS verdict_json'}, recorded_at
           FROM review_receipts
           WHERE project_id=? AND run_id=?
           ORDER BY recorded_at ASC, rowid ASC`,
        )
        .all(input.project_id, input.run_id) as ReviewReceiptRecord[])
    : [];

  // Collect ALL implementer & repairer execution_session_refs, native_session_ids, native_thread_ids,
  // and attempt_ids for this run so no implementer/repairer context can ever self-certify as an independent reviewer!
  const implementerSessions = new Set<string>();
  const implementerAttemptIds = new Set<string>();
  const implementerNativeSessions = new Set<string>();
  const implementerNativeThreads = new Set<string>();
  const hasExecSessions = tableExists(input.project_db, 'execution_sessions');
  if (tableExists(input.project_db, 'attempts')) {
    const attRows = input.project_db
      .prepare('SELECT attempt_id, execution_session_ref FROM attempts WHERE run_id=?')
      .all(input.run_id) as Array<{ attempt_id: string; execution_session_ref: string }>;
    for (const a of attRows) {
      if (a.attempt_id) implementerAttemptIds.add(a.attempt_id);
      if (a.execution_session_ref) implementerSessions.add(a.execution_session_ref);
    }
    if (hasExecSessions && implementerSessions.size > 0) {
      const esRows = input.project_db
        .prepare('SELECT execution_session_ref, native_session_id, native_thread_id FROM execution_sessions WHERE run_id=?')
        .all(input.run_id) as Array<{
        execution_session_ref: string;
        native_session_id: string | null;
        native_thread_id: string | null;
      }>;
      for (const es of esRows) {
        if (!implementerSessions.has(es.execution_session_ref)) continue;
        if (es.native_session_id && es.native_session_id.trim()) implementerNativeSessions.add(es.native_session_id.trim());
        if (es.native_thread_id && es.native_thread_id.trim()) implementerNativeThreads.add(es.native_thread_id.trim());
      }
    }
  }

  const evaluateReceiptEvidence = (
    r: ReviewReceiptRecord,
  ): 'verified' | 'insufficient_evidence' | 'invalid' => {
    if (r.project_id !== input.project_id || r.run_id !== input.run_id) return 'invalid';
    if (!r.candidate_digest || !r.candidate_digest.trim()) return 'invalid';

    let parsedVerdict: Record<string, unknown> | null = null;
    if (typeof r.verdict_json === 'string' && r.verdict_json.trim()) {
      try {
        const v = JSON.parse(r.verdict_json) as unknown;
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          parsedVerdict = v as Record<string, unknown>;
        }
      } catch {
        parsedVerdict = null;
      }
    }

    let declaration: ReviewEvidenceDeclaration | null =
      parsedVerdict && isValidReviewEvidenceDeclaration(parsedVerdict.adapter_evidence_declaration)
        ? parsedVerdict.adapter_evidence_declaration
        : null;
    let nativeSessionId: string | null =
      parsedVerdict && typeof parsedVerdict.native_session_id === 'string' ? parsedVerdict.native_session_id : null;
    let nativeThreadId: string | null =
      parsedVerdict && typeof parsedVerdict.native_thread_id === 'string' ? parsedVerdict.native_thread_id : null;
    let isolationEvidence: Record<string, unknown> | null =
      parsedVerdict &&
      parsedVerdict.isolation_evidence &&
      typeof parsedVerdict.isolation_evidence === 'object' &&
      !Array.isArray(parsedVerdict.isolation_evidence)
        ? (parsedVerdict.isolation_evidence as Record<string, unknown>)
        : null;

    if (hasExecSessions) {
      const sessRow = input.project_db
        .prepare('SELECT run_id, worker_route_id, native_session_id, native_thread_id, evidence FROM execution_sessions WHERE execution_session_ref=? LIMIT 1')
        .get(r.reviewer_session_ref) as
        | {
            run_id: string;
            worker_route_id: string | null;
            native_session_id: string | null;
            native_thread_id: string | null;
            evidence: string | null;
          }
        | undefined;
      if (!sessRow || sessRow.run_id !== input.run_id) return 'invalid';
      if (sessRow.native_session_id?.trim()) nativeSessionId = sessRow.native_session_id.trim();
      if (sessRow.native_thread_id?.trim()) nativeThreadId = sessRow.native_thread_id.trim();
      if (sessRow.evidence && sessRow.evidence.trim()) {
        try {
          const parsedEv = JSON.parse(sessRow.evidence) as unknown;
          const items = Array.isArray(parsedEv) ? parsedEv : parsedEv && typeof parsedEv === 'object' ? [parsedEv] : [];
          for (const item of items) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
            const obj = item as Record<string, unknown>;
            if (!declaration && isValidReviewEvidenceDeclaration(obj.adapter_evidence_declaration)) {
              declaration = obj.adapter_evidence_declaration;
            }
            if (
              !isolationEvidence &&
              obj.isolation_evidence &&
              typeof obj.isolation_evidence === 'object' &&
              !Array.isArray(obj.isolation_evidence)
            ) {
              isolationEvidence = obj.isolation_evidence as Record<string, unknown>;
            }
          }
        } catch {
          return 'insufficient_evidence';
        }
      }
    }

    const res = evaluateReviewReceiptEvidence({
      reviewer_adapter_id: r.reviewer_adapter_id,
      reviewer_session_ref: r.reviewer_session_ref,
      implementer_session_ref: r.implementer_session_ref,
      review_id: r.review_id,
      implementer_attempt_id: r.implementer_attempt_id,
      implementer_sessions: implementerSessions,
      implementer_attempt_ids: implementerAttemptIds,
      implementer_native_sessions: implementerNativeSessions,
      implementer_native_threads: implementerNativeThreads,
      declaration,
      verdict_json_present: parsedVerdict !== null,
      native_session_id: nativeSessionId,
      native_thread_id: nativeThreadId,
      isolation_evidence: isolationEvidence,
    });
    return res.status;
  };

  // Load frozen run plan so we enforce EVERY required review stage per card (internal_independent & external_reviewer)
  // including during the pre-promotion interval (C2)!
  interface FrozenCardReviewPolicy {
    card_id: string;
    step_id: string;
    mode: 'read' | 'write';
    required_stages: Array<'internal_independent' | 'external_reviewer'>;
    policy_known: boolean;
  }
  const frozenCardPolicies = new Map<string, FrozenCardReviewPolicy>();
  if (tableExists(input.project_db, 'runs')) {
    const runRow = input.project_db
      .prepare('SELECT frozen_body FROM runs WHERE run_id=? LIMIT 1')
      .get(input.run_id) as { frozen_body: string } | undefined;
    if (runRow?.frozen_body) {
      try {
        const frozen = JSON.parse(runRow.frozen_body) as {
          internal_reviewer_adapter_id?: string | null;
          external_reviewer_adapter_id?: string | null;
          cards?: Array<{
            card_id?: string;
            step_id?: string;
            mode?: 'read' | 'write';
            verification_policy?: {
              internal_independent_review_enabled?: boolean;
              external_review_mode?: 'optional' | 'required';
              external_reviewer_configured?: boolean;
            };
          }>;
        };
        if (Array.isArray(frozen.cards)) {
          for (const c of frozen.cards) {
            const cid = (c.card_id ?? c.step_id ?? '').trim();
            const sid = (c.step_id ?? c.card_id ?? '').trim();
            if (!cid || !sid) continue;
            const mode = c.mode === 'read' ? 'read' : 'write';
            const stages = resolveEffectiveRequiredReviewStages(c.verification_policy, {
              internal_reviewer_adapter_id: frozen.internal_reviewer_adapter_id ?? null,
              external_reviewer_adapter_id: frozen.external_reviewer_adapter_id ?? null,
            });
            frozenCardPolicies.set(sid, {
              card_id: cid,
              step_id: sid,
              mode,
              required_stages: stages,
              policy_known: true,
            });
          }
        }
      } catch { /* ignore malformed legacy frozen_body */ }
    }
  }

  const acceptedCardRows = tableExists(input.project_db, 'card_acceptances')
    ? (input.project_db
        .prepare("SELECT card_id, step_id, candidate_digest FROM card_acceptances WHERE run_id=? AND status='accepted'")
        .all(input.run_id) as Array<{ card_id: string; step_id: string; candidate_digest: string }>)
    : [];
  const writeStepRows = tableExists(input.project_db, 'steps')
    ? (input.project_db
        .prepare("SELECT node_id FROM steps WHERE run_id=? AND mode='write'")
        .all(input.run_id) as Array<{ node_id: string }>)
    : [];
  const hasReviewOutbox = tableExists(input.project_db, 'review_outbox');
  const inFlightReviewOutbox = hasReviewOutbox
    ? (input.project_db
        .prepare(
          `SELECT card_id, step_id, stage, candidate_digest, delivery
           FROM review_outbox
           WHERE project_id=? AND run_id=? AND delivery IN ('dispatchable','sending','unknown_delivery')`,
        )
        .all(input.project_id, input.run_id) as Array<{
        card_id: string;
        step_id: string;
        stage: 'internal_independent' | 'external_reviewer';
        candidate_digest: string;
        delivery: string;
      }>)
    : [];

  const cardTargets = new Map<
    string,
    {
      card_id: string;
      step_id: string;
      candidate_digest: string | null;
      required_stages: Array<'internal_independent' | 'external_reviewer'>;
      policy_known: boolean;
    }
  >();

  for (const pol of frozenCardPolicies.values()) {
    if (pol.mode === 'read') continue;
    cardTargets.set(pol.step_id, {
      card_id: pol.card_id,
      step_id: pol.step_id,
      candidate_digest: null,
      required_stages: pol.required_stages,
      policy_known: pol.policy_known,
    });
  }
  for (const s of writeStepRows) {
    if (!cardTargets.has(s.node_id)) {
      cardTargets.set(s.node_id, {
        card_id: s.node_id,
        step_id: s.node_id,
        candidate_digest: null,
        required_stages: [],
        policy_known: false,
      });
    }
  }
  for (const c of acceptedCardRows) {
    const existing = cardTargets.get(c.step_id) ?? cardTargets.get(c.card_id);
    if (existing) {
      existing.card_id = c.card_id;
      existing.candidate_digest = c.candidate_digest;
    } else {
      cardTargets.set(c.step_id, {
        card_id: c.card_id,
        step_id: c.step_id,
        candidate_digest: c.candidate_digest,
        required_stages: [],
        policy_known: false,
      });
    }
  }

  // For pre-promotion cards (candidate_digest === null), infer the CURRENT candidate digest from the latest
  // review_outbox / review_receipts / verification_receipts row for that card so required stages are checked
  // strictly against the current candidate EVEN WHILE external review is still in flight!
  const hasVerifReceipts = tableExists(input.project_db, 'verification_receipts');
  for (const target of cardTargets.values()) {
    if (target.candidate_digest) continue;
    const latestOutbox = inFlightReviewOutbox.find(
      (o) => o.card_id === target.card_id || o.step_id === target.step_id,
    );
    if (latestOutbox?.candidate_digest) {
      target.candidate_digest = latestOutbox.candidate_digest;
      continue;
    }
    const latestRev = [...reviewReceipts]
      .reverse()
      .find((r) => r.card_id === target.card_id || r.step_id === target.step_id);
    if (latestRev?.candidate_digest) {
      target.candidate_digest = latestRev.candidate_digest;
      continue;
    }
    if (hasVerifReceipts && tableExists(input.project_db, 'attempts')) {
      const vr = input.project_db
        .prepare(
          `SELECT vr.candidate_digest
           FROM verification_receipts vr
           JOIN attempts a ON a.attempt_id = vr.attempt_id
           WHERE vr.run_id=? AND a.step_id=?
           ORDER BY vr.recorded_at DESC LIMIT 1`,
        )
        .get(input.run_id, target.step_id) as { candidate_digest: string } | undefined;
      if (vr?.candidate_digest) target.candidate_digest = vr.candidate_digest;
    }
  }

  let bizStatus: BusinessReviewOutcome = 'unknown';
  if (bizFacts.length === 0 && reviewReceipts.length === 0 && inFlightReviewOutbox.length === 0) {
    bizPassed = null;
    bizStatus = 'unknown';
  } else if (cardTargets.size > 0) {
    let anyFailed = false;
    let anyInsufficientEvidence = false;
    let allPassed = true;
    for (const target of cardTargets.values()) {
      const matchingFacts = bizFacts.filter((f) => {
        const ev = f.evidence ?? {};
        const matchesCard =
          ev.card_id === target.card_id ||
          ev.step_id === target.step_id ||
          ev.card_id === target.step_id;
        if (!matchesCard) return false;
        if (target.candidate_digest) {
          return typeof ev.candidate_digest === 'string' && ev.candidate_digest === target.candidate_digest;
        }
        return true;
      });
      const matchingReceipts = reviewReceipts.filter((r) => {
        const matchesCard =
          r.card_id === target.card_id ||
          r.step_id === target.step_id ||
          r.card_id === target.step_id;
        if (!matchesCard) return false;
        if (target.candidate_digest) {
          return r.candidate_digest === target.candidate_digest;
        }
        return true;
      });
      const latestFact = matchingFacts.length > 0 ? matchingFacts[matchingFacts.length - 1]! : null;
      const evaluated = matchingReceipts
        .map((receipt) => ({ receipt, evidenceStatus: evaluateReceiptEvidence(receipt) }))
        .filter((item) => item.evidenceStatus !== 'invalid');

      if (latestFact?.outcome === 'failed') {
        anyFailed = true;
        allPassed = false;
        continue;
      }

      // If ANY review stage is still actively in-flight on this card/candidate, business review CANNOT be passed yet!
      const activeForCard = inFlightReviewOutbox.some(
        (o) =>
          (o.card_id === target.card_id || o.step_id === target.step_id) &&
          (!target.candidate_digest || o.candidate_digest === target.candidate_digest),
      );
      if (activeForCard) {
        allPassed = false;
      }

      if (target.policy_known && target.required_stages.length > 0) {
        if (!target.candidate_digest) {
          allPassed = false;
          continue;
        }
        for (const reqStage of target.required_stages) {
          const stageItems = evaluated.filter((item) => item.receipt.stage === reqStage);
          const latestItem = stageItems.length > 0 ? stageItems[stageItems.length - 1]! : null;
          if (!latestItem) {
            allPassed = false;
          } else if (
            latestItem.receipt.outcome === 'changes_required' ||
            latestItem.receipt.outcome === 'invalid_output'
          ) {
            anyFailed = true;
            allPassed = false;
          } else if (
            latestItem.receipt.outcome === 'insufficient_evidence' ||
            latestItem.evidenceStatus === 'insufficient_evidence'
          ) {
            anyInsufficientEvidence = true;
            allPassed = false;
          } else if (latestItem.receipt.outcome !== 'passed') {
            allPassed = false;
          }
        }
      } else {
        const latestItem = evaluated.length > 0 ? evaluated[evaluated.length - 1]! : null;
        if (
          latestItem?.receipt.outcome === 'changes_required' ||
          latestItem?.receipt.outcome === 'invalid_output'
        ) {
          anyFailed = true;
          allPassed = false;
          continue;
        }
        if (
          latestItem &&
          (latestItem.receipt.outcome === 'insufficient_evidence' ||
            latestItem.evidenceStatus === 'insufficient_evidence')
        ) {
          anyInsufficientEvidence = true;
          allPassed = false;
          continue;
        }
        if (!latestItem || latestItem.receipt.outcome !== 'passed') {
          allPassed = false;
        }
      }
    }
    // Also catch run-level failed business_review facts when no per-card fact was tagged
    if (!anyFailed && bizFacts.length > 0) {
      const runLevelFacts = bizFacts.filter((f) => !f.evidence?.card_id && !f.evidence?.step_id);
      if (runLevelFacts.length > 0 && runLevelFacts[runLevelFacts.length - 1]!.outcome === 'failed') {
        anyFailed = true;
        allPassed = false;
      }
    }
    bizStatus = anyFailed ? 'failed' : allPassed ? 'passed' : anyInsufficientEvidence ? 'insufficient_evidence' : 'unknown';
    bizPassed = bizStatus === 'passed' ? true : bizStatus === 'failed' ? false : null;
  } else {
    const latestBiz = bizFacts.length > 0 ? bizFacts[bizFacts.length - 1]! : null;
    const evaluated = reviewReceipts
      .map((receipt) => ({ receipt, evidenceStatus: evaluateReceiptEvidence(receipt) }))
      .filter((item) => item.evidenceStatus !== 'invalid');
    const latestItem = evaluated.length > 0 ? evaluated[evaluated.length - 1]! : null;
    if (latestBiz?.outcome === 'failed' || latestItem?.receipt.outcome === 'changes_required') {
      bizStatus = 'failed';
      bizPassed = false;
    } else if (
      latestItem &&
      (latestItem.receipt.outcome === 'insufficient_evidence' ||
        latestItem.evidenceStatus === 'insufficient_evidence')
    ) {
      bizStatus = 'insufficient_evidence';
      bizPassed = null;
    } else if (latestItem && latestItem.receipt.outcome === 'passed' && inFlightReviewOutbox.length === 0) {
      bizStatus = 'passed';
      bizPassed = true;
    } else {
      bizStatus = 'unknown';
      bizPassed = null;
    }
  }

  // Derive formal human acceptance EXCLUSIVELY from verified `acceptance_presentations` bound to this run!
  // Ordinary `human_acceptance` facts remain visible as annotations but can NEVER override a pending/rejected decision!
  let humanStatus: 'accepted' | 'changes_requested' | 'pending' = 'pending';
  if (tableExists(input.project_db, 'acceptance_presentations')) {
    const latestPres = input.project_db
      .prepare('SELECT status FROM acceptance_presentations WHERE project_id=? AND milestone_id=? AND run_id=? ORDER BY COALESCE(decided_at, created_at) DESC LIMIT 1')
      .get(input.project_id, input.milestone_id, input.run_id) as { status: string } | undefined;
    if (latestPres?.status === 'accepted') humanStatus = 'accepted';
    else if (latestPres?.status === 'changes_requested') humanStatus = 'changes_requested';
  }

  // Load durable fault adjudications strictly for THIS run_id!
  const faults: FaultScoreItem[] = tableExists(input.project_db, 'fault_counters')
    ? (input.project_db
        .prepare('SELECT fault_key, adjudication_status, deducts_execution_score FROM fault_counters WHERE run_id=?')
        .all(input.run_id) as {
          fault_key: string;
          adjudication_status: FaultScoreItem['adjudication_status'];
          deducts_execution_score: number;
        }[]).map((r) => ({
        fault_key: r.fault_key,
        adjudication_status: r.adjudication_status,
        deducts_execution_score: r.deducts_execution_score === 1,
      }))
    : [];

  // Count historical failed runs / failure facts across the project & milestone (visible as history, never erased!).
  const historicalFailuresFromDb = tableExists(input.project_db, 'runs')
    ? (input.project_db
        .prepare("SELECT COUNT(*) AS cnt FROM runs WHERE project_id=? AND intent='terminated'")
        .get(input.project_id) as { cnt: number }).cnt
    : 0;
  const historicalFailureFacts = facts.filter((f) => f.fact_kind === 'historical_failure').length;

  const scores = computeResponsibilityScores({
    technical_checks_passed: techPassed,
    business_review_passed: bizPassed,
    business_review_status: bizStatus,
    human_acceptance_status: humanStatus,
    base_execution_score: input.base_execution_score === undefined ? null : input.base_execution_score,
    design_score: input.design_score === undefined ? null : input.design_score,
    historical_failed_runs: historicalFailuresFromDb + historicalFailureFacts,
    faults,
  });

  const lateFactsCount = facts.filter((f) => f.fact_kind === 'late_evidence').length;
  const basedOn = facts.slice(-5).map((f) => `${f.fact_kind}:${f.outcome} — ${f.summary}`);

  let nextStep: NextStepProposal;
  if (scores.overall_accepted) {
    nextStep = {
      recommendation: 'advance_next_milestone',
      rationale: 'Technical checks, business review, and human acceptance all passed for this run.',
      based_on_facts: basedOn,
      auto_dispatched: false,
    };
  } else if (humanStatus === 'changes_requested') {
    nextStep = {
      recommendation: 'address_changes_requested',
      rationale: 'Human acceptance requested targeted revisions; complete reopened cards and re-present.',
      based_on_facts: basedOn,
      auto_dispatched: false,
    };
  } else if (scores.technical_outcome !== 'passed') {
    nextStep = {
      recommendation: 'complete_technical_verification',
      rationale: 'Technical verification has failed or required package integrations are incomplete.',
      based_on_facts: basedOn,
      auto_dispatched: false,
    };
  } else if (scores.business_outcome === 'failed') {
    nextStep = {
      recommendation: 'address_business_review_findings',
      rationale: 'Business review returned changes required or failed; address review findings before acceptance.',
      based_on_facts: basedOn,
      auto_dispatched: false,
    };
  } else if (scores.business_outcome === 'insufficient_evidence') {
    nextStep = {
      recommendation: 'review_insufficient_evidence_for_human_acceptance',
      rationale: 'Independent review evidence is insufficient (adapter did not provide required isolation/session evidence or verdict_json); inspect the warning on the acceptance page before deciding.',
      based_on_facts: basedOn,
      auto_dispatched: false,
    };
  } else if (scores.business_outcome === 'unknown') {
    nextStep = {
      recommendation: 'complete_business_review',
      rationale: 'Technical checks passed, but independent business review evidence has not yet been recorded.',
      based_on_facts: basedOn,
      auto_dispatched: false,
    };
  } else if (faults.some((f) => f.adjudication_status === 'design_fault' || f.adjudication_status === 'execution_fault')) {
    nextStep = {
      recommendation: 'resolve_blocked_faults',
      rationale: 'Adjudicated faults remain on record; confirm all blocked branches are resolved before acceptance.',
      based_on_facts: basedOn,
      auto_dispatched: false,
    };
  } else {
    nextStep = {
      recommendation: 'await_human_acceptance',
      rationale: 'Technical checks and business review passed; present the live milestone candidate for human acceptance.',
      based_on_facts: basedOn,
      auto_dispatched: false,
    };
  }

  const unsignedSnapshot = {
    project_id: input.project_id,
    milestone_id: input.milestone_id,
    run_id: input.run_id,
    scores,
    facts,
    late_facts_count: lateFactsCount,
    next_step_proposal: nextStep,
  };
  const snapshotDigest = canonicalDigest(unsignedSnapshot);

  // Strictly read-only by default; only persist immutable as-of snapshots when explicitly requested
  // (`persist_snapshot === true`, e.g., from `recordCloseoutFact` or `publishCloseoutSnapshot`)!
  let version = 1;
  if (input.persist_snapshot === true && tableExists(input.project_db, 'project_closeout_snapshots')) {
    version = atomic(input.project_db, () => {
      const existing = input.project_db
        .prepare('SELECT version FROM project_closeout_snapshots WHERE snapshot_digest=?')
        .get(snapshotDigest) as { version: number } | undefined;
      if (existing) return existing.version;

      const latestVer = input.project_db
        .prepare('SELECT COALESCE(MAX(version), 0) AS ver FROM project_closeout_snapshots WHERE project_id=? AND milestone_id=? AND run_id=?')
        .get(input.project_id, input.milestone_id, input.run_id) as { ver: number };
      const nextVer = latestVer.ver + 1;
      input.project_db
        .prepare(
          `INSERT INTO project_closeout_snapshots(snapshot_id, project_id, milestone_id, run_id, version, snapshot_digest, body_json, created_at)
           VALUES(?,?,?,?,?,?,?,?)`,
        )
        .run(
          randomUUID(),
          input.project_id,
          input.milestone_id,
          input.run_id,
          nextVer,
          snapshotDigest,
          JSON.stringify(unsignedSnapshot),
          new Date().toISOString(),
        );
      return nextVer;
    });
  } else if (tableExists(input.project_db, 'project_closeout_snapshots')) {
    const existing = input.project_db
      .prepare('SELECT version FROM project_closeout_snapshots WHERE snapshot_digest=?')
      .get(snapshotDigest) as { version: number } | undefined;
    if (existing) {
      version = existing.version;
    } else {
      const latestVer = input.project_db
        .prepare('SELECT COALESCE(MAX(version), 0) AS ver FROM project_closeout_snapshots WHERE project_id=? AND milestone_id=? AND run_id=?')
        .get(input.project_id, input.milestone_id, input.run_id) as { ver: number };
      version = Math.max(1, latestVer.ver);
    }
  } else {
    version = Math.max(1, facts.length);
  }

  return {
    ...unsignedSnapshot,
    projection_version: version,
    snapshot_digest: snapshotDigest,
  };
}

/** Re-open any historical immutable as-of closeout snapshot by its content digest! */
export function readCloseoutSnapshotByDigest(
  project_db: Database.Database,
  snapshot_digest: string,
): MilestoneCloseoutProjection | null {
  if (!tableExists(project_db, 'project_closeout_snapshots')) return null;
  const row = project_db
    .prepare('SELECT version, snapshot_digest, body_json FROM project_closeout_snapshots WHERE snapshot_digest=?')
    .get(snapshot_digest) as { version: number; snapshot_digest: string; body_json: string } | undefined;
  if (!row) return null;
  const body = JSON.parse(row.body_json) as Omit<MilestoneCloseoutProjection, 'projection_version' | 'snapshot_digest'>;
  return {
    ...body,
    projection_version: row.version,
    snapshot_digest: row.snapshot_digest,
  };
}
