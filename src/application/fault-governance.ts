import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { ReviewerAdapter, ReviewVerdict } from '../domain/execution/adapters.ts';
import { ProtocolError } from '../protocol/errors.ts';
import { atomic } from '../storage/project-store.ts';
import { consumeControlDecisionReceiptInTx } from './control.ts';
import { recomputeStepLifecycleAfterUnblockInTx } from './recovery.ts';

export type FaultCategory = 'technical' | 'business_repair' | 'user_shutdown' | 'quota_window' | 'design_conflict';

export interface FaultRecordResult {
  recovery_lineage_id: string;
  logical_node_id: string;
  fault_key: string;
  category: FaultCategory;
  consecutive_no_progress: number;
  total_occurrences: number;
  branch_stopped: boolean;
}

export interface RevisionProposal {
  proposal_id: string;
  run_id: string;
  project_id: string;
  step_id: string;
  fault_key: string;
  status: 'pending_owner' | 'adopted' | 'rejected' | 'superseded';
  facts_summary: string;
  recommended_fix: string;
  alternatives: { id: string; label: string; trade_off: string }[];
  impact_scope: {
    affected_steps: string[];
    affected_files: string[];
    requires_plan_revision: boolean;
    estimated_extra_effort: string;
  };
  adjudication_verdict: ReviewVerdict | null;
  created_at: string;
}

export interface AdjudicationResult {
  fault_key: string;
  adjudication_status: 'execution_fault' | 'design_fault' | 'environment_fault';
  deducts_execution_score: boolean;
  verdict: ReviewVerdict;
  revision_proposal: RevisionProposal | null;
}

const NON_BREAKER_CATEGORIES = new Set<FaultCategory>(['business_repair', 'user_shutdown', 'quota_window']);

/** Record a fault occurrence keyed durably by (recovery_lineage_id, logical_node_id, fault_key).
 * - New requests, windows, or restarts NEVER reset `consecutive_no_progress`!
 * - Only genuine new progress (non-null `progress_digest` advancing beyond `last_progress_digest`) resets the streak.
 * - Ordinary business repairs, verified user shutdowns, and quota waits are classified separately and
 *   NEVER trip the 2-consecutive-no-progress technical breaker.
 * - On 2 consecutive no-progress technical/design failures, stops ONLY this branch (`steps.lifecycle = 'blocked'`)
 *   while independent steps stay eligible! */
export function recordFaultOccurrence(input: {
  project_db: Database.Database;
  recovery_lineage_id: string;
  run_id: string;
  logical_node_id: string;
  fault_key: string;
  category: FaultCategory;
  progress_digest: string | null;
}): FaultRecordResult {
  const now = new Date().toISOString();

  return atomic(input.project_db, () => {
    const existing = input.project_db
      .prepare(
        `SELECT consecutive_no_progress, total_occurrences, last_progress_digest
         FROM fault_counters
         WHERE recovery_lineage_id=? AND logical_node_id=? AND fault_key=?`,
      )
      .get(input.recovery_lineage_id, input.logical_node_id, input.fault_key) as
      | { consecutive_no_progress: number; total_occurrences: number; last_progress_digest: string | null }
      | undefined;

    const isBreakerCategory = !NON_BREAKER_CATEGORIES.has(input.category);
    let nextStreak: number;
    let nextTotal: number;
    let nextProgressDigest: string | null;

    if (!existing) {
      nextTotal = 1;
      nextStreak = isBreakerCategory ? 1 : 0;
      nextProgressDigest = input.progress_digest;
      const deducts = input.category === 'technical' ? 1 : 0;
      input.project_db
        .prepare(
          `INSERT INTO fault_counters(
             recovery_lineage_id, logical_node_id, fault_key, run_id, category,
             consecutive_no_progress, total_occurrences, last_progress_digest,
             adjudication_status, deducts_execution_score, updated_at)
           VALUES(?,?,?,?,?,?,?,?,'pending',?,?)`,
        )
        .run(
          input.recovery_lineage_id,
          input.logical_node_id,
          input.fault_key,
          input.run_id,
          input.category,
          nextStreak,
          nextTotal,
          nextProgressDigest,
          deducts,
          now,
        );
    } else {
      nextTotal = existing.total_occurrences + 1;
      // Moving from null -> non-null verified digest OR digest A -> distinct digest B is genuine progress;
      // null or repeating the same digest is no progress!
      const madeGenuineProgress =
        input.progress_digest !== null &&
        input.progress_digest !== existing.last_progress_digest;

      if (!isBreakerCategory) {
        nextStreak = existing.consecutive_no_progress;
      } else if (madeGenuineProgress) {
        nextStreak = 1;
      } else {
        nextStreak = existing.consecutive_no_progress + 1;
      }
      nextProgressDigest = input.progress_digest ?? existing.last_progress_digest;

      input.project_db
        .prepare(
          `UPDATE fault_counters
           SET run_id=?, category=?, consecutive_no_progress=?, total_occurrences=?, last_progress_digest=?, updated_at=?
           WHERE recovery_lineage_id=? AND logical_node_id=? AND fault_key=?`,
        )
        .run(
          input.run_id,
          input.category,
          nextStreak,
          nextTotal,
          nextProgressDigest,
          now,
          input.recovery_lineage_id,
          input.logical_node_id,
          input.fault_key,
        );
    }

    const branchStopped = isBreakerCategory && nextStreak >= 2;
    if (branchStopped) {
      // Preserve active_attempt_id until any live attempt actually settles so unblock cannot lose track of a live owner!
      input.project_db
        .prepare(
          `UPDATE steps SET lifecycle='blocked', disposition='repeated_fault_stopped'
           WHERE run_id=? AND node_id=?`,
        )
        .run(input.run_id, input.logical_node_id);
    }

    return {
      recovery_lineage_id: input.recovery_lineage_id,
      logical_node_id: input.logical_node_id,
      fault_key: input.fault_key,
      category: input.category,
      consecutive_no_progress: nextStreak,
      total_occurrences: nextTotal,
      branch_stopped: branchStopped,
    };
  });
}

/** Invoke an independent external ReviewerAdapter to adjudicate a 2-round-stopped fault:
 * - Requires the fault counter to have reached the 2-no-progress stop threshold.
 * - Classifies `design_fault` vs `execution_fault` vs `environment_fault`.
 * - Design faults NEVER deduct execution score (`deducts_execution_score = 0`)!
 * - Generates at most ONE active structured Revision Proposal (`pending_owner`) per fault into "待我决定". */
export async function adjudicateBlockedFault(input: {
  project_db: Database.Database;
  project_id: string;
  run_id: string;
  recovery_lineage_id: string;
  logical_node_id: string;
  fault_key: string;
  workspace_dir: string;
  facts_summary: string;
  changed_files: string[];
  reviewer_adapter: ReviewerAdapter;
  recommended_fix?: string;
  alternatives?: { id: string; label: string; trade_off: string }[];
  affected_steps?: string[];
  timeout_seconds?: number;
}): Promise<AdjudicationResult> {
  // Lookup by durable recovery lineage across successor runs (never fails when a new run hits the 2nd strike!).
  const counter = input.project_db
    .prepare(
      `SELECT consecutive_no_progress, run_id
       FROM fault_counters
       WHERE recovery_lineage_id=? AND logical_node_id=? AND fault_key=?`,
    )
    .get(input.recovery_lineage_id, input.logical_node_id, input.fault_key) as
    | { consecutive_no_progress: number; run_id: string }
    | undefined;
  if (!counter) {
    throw new ProtocolError('INVALID_ARGUMENT', 'No recorded fault counter matches this adjudication target.');
  }
  const targetRunExists = input.project_db.prepare('SELECT 1 FROM runs WHERE run_id=?').get(input.run_id);
  if (!targetRunExists) {
    throw new ProtocolError('INVALID_ARGUMENT', `Target run "${input.run_id}" does not exist for fault adjudication.`);
  }
  if (counter.consecutive_no_progress < 2) {
    throw new ProtocolError('CONFLICT', 'Fault has not reached the 2-consecutive-no-progress stop threshold for external adjudication.');
  }

  const reviewId = randomUUID();
  const prompt = [
    `Adjudicate repeated blocked fault on step "${input.logical_node_id}" (fault_key=${input.fault_key}).`,
    `Facts: ${input.facts_summary}`,
    'Classify strictly whether this is an execution_fault, design_fault (spec/architecture conflict with reality), or environment_fault.',
    'Return strict JSON with outcome, fault_classification, summary, and findings.',
  ].join('\n\n');

  const verdict = await input.reviewer_adapter.review({
    review_id: reviewId,
    project_id: input.project_id,
    run_id: input.run_id,
    scope_kind: 'fault_adjudication',
    workspace_dir: input.workspace_dir,
    prompt,
    changed_files: input.changed_files,
    timeout_seconds: input.timeout_seconds ?? 120,
  });

  if (
    verdict.review_id !== reviewId ||
    verdict.adapter_id !== input.reviewer_adapter.manifest.adapter_id ||
    verdict.outcome === 'unavailable' ||
    verdict.outcome === 'timed_out' ||
    verdict.outcome === 'invalid_output'
  ) {
    throw new ProtocolError('EVIDENCE_INVALID', `External fault adjudication failed: ${verdict.outcome} (${verdict.summary})`);
  }

  const classification: 'execution_fault' | 'design_fault' | 'environment_fault' =
    verdict.fault_classification === 'design_fault'
      ? 'design_fault'
      : verdict.fault_classification === 'environment_fault'
        ? 'environment_fault'
        : 'execution_fault';
  // Design flaws and environment outages NEVER deduct execution score!
  const deductsScore = classification === 'execution_fault';
  const now = new Date().toISOString();

  let proposal: RevisionProposal | null = null;
  atomic(input.project_db, () => {
    input.project_db
      .prepare(
        `UPDATE fault_counters
         SET run_id=?, adjudication_status=?, deducts_execution_score=?, updated_at=?
         WHERE recovery_lineage_id=? AND logical_node_id=? AND fault_key=?`,
      )
      .run(
        input.run_id,
        classification,
        deductsScore ? 1 : 0,
        now,
        input.recovery_lineage_id,
        input.logical_node_id,
        input.fault_key,
      );

    if (classification === 'design_fault') {
      // Supersede any older pending proposal on the exact same fault so only one active proposal stands in "待我决定".
      input.project_db
        .prepare("UPDATE revision_proposals SET status='superseded' WHERE run_id=? AND step_id=? AND fault_key=? AND status='pending_owner'")
        .run(input.run_id, input.logical_node_id, input.fault_key);

      const proposalId = randomUUID();
      const recommendedFix =
        input.recommended_fix?.trim() ||
        verdict.findings.map((f) => `${f.title}: ${f.detail}`).join(' | ') ||
        verdict.summary;
      const alternatives =
        input.alternatives && input.alternatives.length >= 2
          ? input.alternatives
          : [
              { id: 'adopt_recommended', label: 'Adopt recommended design revision', trade_off: 'Updates frozen plan scope cleanly and resumes affected card under current milestone.' },
              { id: 'defer_or_descope', label: 'Defer affected requirement to next milestone', trade_off: 'Keeps current milestone smaller; affected card is marked skipped/deferred.' },
            ];
      const impactScope = {
        affected_steps: [...new Set([input.logical_node_id, ...(input.affected_steps ?? [])])].sort(),
        affected_files: [...new Set(input.changed_files)].sort(),
        requires_plan_revision: true,
        estimated_extra_effort: '1 bounded revision + targeted verification',
      };
      const factsSummary = `${input.facts_summary}\nExternal Adjudication (${verdict.adapter_id}): ${verdict.summary}`;

      input.project_db
        .prepare(
          `INSERT INTO revision_proposals(
             proposal_id, run_id, project_id, step_id, fault_key, status,
             facts_summary, recommended_fix, alternatives_json, impact_scope_json,
             adjudication_verdict_json, owner_decision_id, created_at, decided_at)
           VALUES(?,?,?,?,?,'pending_owner',?,?,?,?,?,NULL,?,NULL)`,
        )
        .run(
          proposalId,
          input.run_id,
          input.project_id,
          input.logical_node_id,
          input.fault_key,
          factsSummary,
          recommendedFix,
          JSON.stringify(alternatives),
          JSON.stringify(impactScope),
          JSON.stringify(verdict),
          now,
        );

      proposal = {
        proposal_id: proposalId,
        run_id: input.run_id,
        project_id: input.project_id,
        step_id: input.logical_node_id,
        fault_key: input.fault_key,
        status: 'pending_owner',
        facts_summary: factsSummary,
        recommended_fix: recommendedFix,
        alternatives,
        impact_scope: impactScope,
        adjudication_verdict: verdict,
        created_at: now,
      };
    }
  });

  return {
    fault_key: input.fault_key,
    adjudication_status: classification,
    deducts_execution_score: deductsScore,
    verdict,
    revision_proposal: proposal,
  };
}

/** Apply an authentic Owner disposition ('adopted' | 'rejected') to a pending structured revision proposal,
 * verified against a single-use service-issued ControlDecisionReceipt! */
export function decideRevisionProposal(input: {
  project_db: Database.Database;
  proposal_id: string;
  decision: 'adopted' | 'rejected';
  decision_receipt_id: string;
}): { proposal_id: string; status: 'adopted' | 'rejected'; step_reopened: boolean } {
  const now = new Date().toISOString();
  return atomic(input.project_db, () => {
    const row = input.project_db
      .prepare('SELECT proposal_id, run_id, step_id, fault_key, status FROM revision_proposals WHERE proposal_id=?')
      .get(input.proposal_id) as { proposal_id: string; run_id: string; step_id: string; fault_key: string; status: string } | undefined;
    if (!row) throw new ProtocolError('INVALID_ARGUMENT', 'Revision proposal not found.');
    if (row.status !== 'pending_owner') {
      throw new ProtocolError('CONFLICT', `Revision proposal is already ${row.status}.`);
    }

    const sql = {
      run: (q: string, ...p: unknown[]) => input.project_db.prepare(q).run(...p),
      get: (q: string, ...p: unknown[]) => input.project_db.prepare(q).get(...p) as Record<string, unknown> | undefined,
    };
    const receipt = consumeControlDecisionReceiptInTx(sql, {
      receipt_id: input.decision_receipt_id,
      scope_kind: 'revision_decision',
      run_id: row.run_id,
      target_id: row.proposal_id,
      expected_decision: input.decision,
    });

    input.project_db
      .prepare('UPDATE revision_proposals SET status=?, owner_decision_id=?, decided_at=? WHERE proposal_id=?')
      .run(input.decision, receipt.receipt_id, now, input.proposal_id);

    let stepReopened = false;
    if (input.decision === 'adopted') {
      // Reset the stopped branch's consecutive counter upon Owner-adopted design revision!
      input.project_db
        .prepare('UPDATE fault_counters SET consecutive_no_progress=0, updated_at=? WHERE run_id=? AND logical_node_id=? AND fault_key=?')
        .run(now, row.run_id, row.step_id, row.fault_key);

      // Recompute step lifecycle safely (respecting dependencies, window holds, and unresolved obligations!).
      const res = recomputeStepLifecycleAfterUnblockInTx(input.project_db, row.run_id, row.step_id, 'revision_adopted');
      stepReopened = res.unblocked;
    }
    return { proposal_id: input.proposal_id, status: input.decision, step_reopened: stepReopened };
  });
}
