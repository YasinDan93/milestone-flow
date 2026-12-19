import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import type {
  AdapterDirectory,
  AdapterEnvironmentProbeOptions,
  ReviewerAdapter,
  WorkerAdapter,
} from '../domain/execution/adapters.ts';
import { computeCandidateManifest, type WorkspaceManifestEntry } from '../domain/execution/workspace.ts';
import { canonicalDigest } from '../protocol/canonical-json.ts';
import type { ManagedProjectHandle } from '../server/multi-project.ts';
import { atomic } from '../storage/project-store.ts';
import { presentFinalCandidate } from './acceptance.ts';
import {
  appendProjectDomainEvent,
  canonicalizeExecutionAdapterId,
  reserveAttemptBudget,
  selectExternalReviewSeatForCard,
  type StoredAutonomousPlanBody,
} from './autonomous-runner-plan.ts';
import { REQUIRED_REVIEWER_CAPABILITIES } from './autonomous-runner-helpers.ts';
import { resolveEffectiveRequiredReviewStages } from './review-evidence.ts';
import { createDeliveryReviewHelpers } from './delivery-engine-review-hooks.ts';
import { evaluatePackageIntegration, recordVerificationReceipt, type PromotedFileSnapshot } from './promotion.ts';
import { summarizeFailedChecksForEvent, verifyCandidate, type CheckSandboxOptions, type VerificationPolicy } from './verification.ts';
import {
  materializeCleanVerificationWorkspace,
  scanDirectoryEntries,
  type CollectedCandidate,
} from './workspace-manager.ts';
import { withControlPlaneWriteLockAsync } from './write-coordinator.ts';

export interface ReverificationContext {
  instanceId: string;
  controlRoot: string;
  controlDb: Database.Database | null;
  adapters: AdapterDirectory;
  checkSandbox?: CheckSandboxOptions;
  isAborted: () => boolean;
  probeAdapterReadiness: (
    adapter: WorkerAdapter | ReviewerAdapter,
    requiredCapabilities: readonly string[],
    probeOptions?: AdapterEnvironmentProbeOptions,
  ) => Promise<{ evaluation: { execution_ready: boolean; reason: string | null } }>;
}

function readLiveCardFiles(
  formalRoot: string,
  allowedPaths: readonly string[],
): {
  liveEntries: WorkspaceManifestEntry[];
  snapshots: PromotedFileSnapshot[];
  filesByPath: Map<string, Buffer>;
  modesByPath: Map<string, number>;
} {
  const realRoot = realpathSync(formalRoot);
  const liveEntries: WorkspaceManifestEntry[] = [];
  const snapshots: PromotedFileSnapshot[] = [];
  const filesByPath = new Map<string, Buffer>();
  const modesByPath = new Map<string, number>();

  for (const rel of [...new Set(allowedPaths)].sort()) {
    const abs = join(realRoot, rel);
    if (!existsSync(abs)) {
      snapshots.push({ path: rel, sha256: null, mode: null, present: false });
      continue;
    }
    const st = lstatSync(abs);
    if (st.isSymbolicLink() || !st.isFile()) {
      snapshots.push({ path: rel, sha256: null, mode: null, present: false });
      continue;
    }
    const bytes = readFileSync(abs);
    const sha256 = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
    const mode = st.mode & 0o777;
    liveEntries.push({ path: rel, sha256, byte_length: bytes.length, mode });
    snapshots.push({ path: rel, sha256, mode, present: true });
    filesByPath.set(rel, bytes);
    modesByPath.set(rel, mode);
  }

  return { liveEntries, snapshots, filesByPath, modesByPath };
}

function reopenStepsForOrdinaryRework(
  projectDb: Database.Database,
  runId: string,
  failedStepIds: readonly string[],
): { reopenedSteps: string[]; invalidatedCards: string[]; invalidatedPackages: string[] } {
  const allCards = projectDb
    .prepare('SELECT card_id, step_id, package_id FROM card_acceptances WHERE run_id=?')
    .all(runId) as Array<{ card_id: string; step_id: string; package_id: string }>;
  const allSteps = projectDb
    .prepare('SELECT node_id, dependencies FROM steps WHERE run_id=?')
    .all(runId) as Array<{ node_id: string; dependencies: string }>;
  const cardByStep = new Map(allCards.map((c) => [c.step_id, c]));

  const affectedSteps = new Set<string>(failedStepIds);
  const affectedCards = new Set<string>();
  const affectedPackages = new Set<string>();
  for (const sid of affectedSteps) {
    const card = cardByStep.get(sid);
    if (card) {
      affectedCards.add(card.card_id);
      affectedPackages.add(card.package_id);
    }
  }

  let grew = true;
  while (grew) {
    grew = false;
    for (const s of allSteps) {
      const deps = JSON.parse(s.dependencies) as string[];
      if (deps.some((d) => affectedSteps.has(d)) && !affectedSteps.has(s.node_id)) {
        affectedSteps.add(s.node_id);
        const mapped = cardByStep.get(s.node_id);
        if (mapped) {
          affectedCards.add(mapped.card_id);
          affectedPackages.add(mapped.package_id);
        }
        grew = true;
      }
    }
  }

  const now = new Date().toISOString();
  atomic(projectDb, () => {
    for (const sid of affectedSteps) {
      projectDb.prepare('DELETE FROM step_checkpoints WHERE run_id=? AND node_id=?').run(runId, sid);
      projectDb
        .prepare("UPDATE steps SET lifecycle='ready', active_attempt_id=NULL, disposition='reverification_rework_required' WHERE run_id=? AND node_id=?")
        .run(runId, sid);
    }
    for (const cid of affectedCards) {
      projectDb
        .prepare("UPDATE card_acceptances SET status='invalidated', invalidated_reason='reverification_failed', invalidated_at=? WHERE run_id=? AND card_id=?")
        .run(now, runId, cid);
    }
    for (const pkgId of affectedPackages) {
      projectDb
        .prepare("UPDATE package_integrations SET status='invalidated', invalidated_reason='reverification_failed' WHERE run_id=? AND package_id=? AND status='passed'")
        .run(runId, pkgId);
    }
    projectDb
      .prepare("UPDATE runs SET wait_reason=NULL WHERE run_id=? AND wait_reason='candidate_reverification_in_progress'")
      .run(runId);
  });

  return {
    reopenedSteps: [...affectedSteps].sort(),
    invalidatedCards: [...affectedCards].sort(),
    invalidatedPackages: [...affectedPackages].sort(),
  };
}

/** Consumer for `candidate_reverification_in_progress` (B1-P2 / P-1):
 * Re-runs frozen checks + required independent review stages on the CURRENT authorized files under
 * the original approval's budget (ordinary rework, 0 new approvals).
 * - If all write cards + package integrations pass -> records fresh receipts/acceptances/integrations
 *   and issues ONE fresh 7-day acceptance presentation.
 * - If any card's checks or review (or package integration) fails -> reopens the failing card(s) &
 *   transitive dependents as ordinary rework under the original approval budget! */
export async function reverifyCurrentCandidateForRun(
  ctx: ReverificationContext,
  project: ManagedProjectHandle,
  run: {
    run_id: string;
    project_id: string;
    approval_id: string;
    snapshot_id: string;
    resource_scope_id: string;
  },
  plan: StoredAutonomousPlanBody,
): Promise<void> {
  if (ctx.isAborted()) return;
  const runRow = project.project_db
    .prepare('SELECT intent, wait_reason FROM runs WHERE run_id=?')
    .get(run.run_id) as { intent: string; wait_reason: string | null } | undefined;
  if (!runRow || runRow.intent !== 'running' || runRow.wait_reason !== 'candidate_reverification_in_progress') {
    return;
  }

  const writeCards = plan.cards.filter((c) => (c.mode ?? 'write') === 'write');
  if (writeCards.length === 0) return;

  let workerAdapter: WorkerAdapter;
  try {
    workerAdapter = ctx.adapters.getWorker(plan.worker_adapter_id);
  } catch {
    return;
  }

  const failedStepIds: string[] = [];
  const verifiedCardResults: Array<{
    card_id: string;
    step_id: string;
    package_id: string;
    attempt_id: string;
    verification_id: string;
    candidate_digest: string;
    touched_paths: string[];
    snapshots: PromotedFileSnapshot[];
    manifest_json: string;
  }> = [];

  for (const cardSpec of writeCards) {
    if (ctx.isAborted()) return;
    const requiredStages = resolveEffectiveRequiredReviewStages(cardSpec.verification_policy, {
      internal_reviewer_adapter_id: plan.internal_reviewer_adapter_id,
      external_reviewer_adapter_id: plan.external_reviewer_adapter_id,
    });
    const internalEnabled = requiredStages.includes('internal_independent');
    const externalRequired = requiredStages.includes('external_reviewer');
    const externalConfigured =
      cardSpec.verification_policy?.external_reviewer_configured ?? Boolean(plan.external_reviewer_adapter_id);
    const externalMode =
      cardSpec.verification_policy?.external_review_mode ?? (externalConfigured ? 'required' : 'optional');

    const reviewerReadDenyPaths = [
      project.project_root,
      ...(ctx.checkSandbox?.denied_read_paths ?? []),
    ];
    let internalReviewer: ReviewerAdapter | null = null;
    if (plan.internal_reviewer_adapter_id) {
      try {
        const rev = ctx.adapters.getReviewer(plan.internal_reviewer_adapter_id);
        const ready = await ctx.probeAdapterReadiness(rev, REQUIRED_REVIEWER_CAPABILITIES, {
          denied_read_paths: reviewerReadDenyPaths,
        });
        if (ready.evaluation.execution_ready) internalReviewer = rev;
      } catch { /* unavailable */ }
    }
    const cardIndex = Math.max(0, plan.cards.findIndex((c) => c.step_id === cardSpec.step_id));
    const selectedExternalSeat = plan.external_review_routing
      ? selectExternalReviewSeatForCard({
          routing: plan.external_review_routing,
          card: cardSpec,
          card_index: cardIndex,
          purpose: 'card_review',
        })
      : null;
    const effectiveExternalAdapterForCard = selectedExternalSeat
      ? canonicalizeExecutionAdapterId(selectedExternalSeat.adapter_id)
      : plan.external_reviewer_adapter_id
        ? canonicalizeExecutionAdapterId(plan.external_reviewer_adapter_id)
        : null;

    let externalReviewer: ReviewerAdapter | null = null;
    if (effectiveExternalAdapterForCard) {
      try {
        const ext = ctx.adapters.getReviewer(effectiveExternalAdapterForCard);
        const ready = await ctx.probeAdapterReadiness(ext, REQUIRED_REVIEWER_CAPABILITIES, {
          denied_read_paths: reviewerReadDenyPaths,
        });
        if (ready.evaluation.execution_ready) externalReviewer = ext;
      } catch { /* unavailable */ }
    }

    // If a required reviewer seat is currently unavailable, wait cleanly for next tick rather than failing.
    if ((internalEnabled && !internalReviewer) || (externalRequired && !externalReviewer)) {
      return;
    }

    const verificationPolicy: VerificationPolicy = {
      internal_independent_review_enabled: internalEnabled,
      external_review_mode: externalMode,
      external_reviewer_configured: externalConfigured,
    };

    const { liveEntries, snapshots, filesByPath, modesByPath } = readLiveCardFiles(
      project.project_root,
      cardSpec.allowed_paths,
    );
    const allBaseEntries = scanDirectoryEntries(project.project_root);
    const reverifyAttemptId = randomUUID();
    const reverifySessionRef = randomUUID();
    const now = new Date().toISOString();

    // Find prior implementer session ref for independent-seat verification!
    const priorAttemptRow = project.project_db
      .prepare('SELECT execution_session_ref FROM attempts WHERE run_id=? AND step_id=? ORDER BY created_at DESC LIMIT 1')
      .get(run.run_id, cardSpec.step_id) as { execution_session_ref: string } | undefined;
    const implementerSessionRef = priorAttemptRow?.execution_session_ref ?? reverifySessionRef;

    // Record a real completed reverification attempt row under shared write lock so FK constraints hold!
    await withControlPlaneWriteLockAsync(ctx.controlRoot, async () => {
      atomic(project.project_db, () => {
        project.project_db
          .prepare('INSERT OR IGNORE INTO binding_identities(run_id, generation, control_session_ref, provenance) VALUES(?,?,?,?)')
          .run(run.run_id, 1, 'service-controller', '{}');
        project.project_db
          .prepare('INSERT INTO attempt_identities(attempt_id, run_id, logical_step_key, provenance) VALUES(?,?,?,?)')
          .run(reverifyAttemptId, run.run_id, cardSpec.step_id, JSON.stringify({ kind: 'candidate_reverification' }));
        project.project_db
          .prepare(
            `INSERT INTO execution_sessions(
               execution_session_ref, run_id, worker_route_id, execution_environment_id,
               launch_binding_generation, native_session_id, native_thread_id, native_turn_id,
               native_request_id, status, evidence)
             VALUES(?,?,?,?,1,NULL,NULL,NULL,NULL,'closed',?)`,
          )
          .run(
            reverifySessionRef,
            run.run_id,
            workerAdapter.manifest.adapter_id,
            'local',
            JSON.stringify([{ role: 'candidate_reverification', owner_instance_id: ctx.instanceId }]),
          );
        project.project_db
          .prepare('INSERT INTO execution_session_attempts(execution_session_ref, run_id, attempt_id, logical_step_key, provenance) VALUES(?,?,?,?,?)')
          .run(reverifySessionRef, run.run_id, reverifyAttemptId, cardSpec.step_id, JSON.stringify({ kind: 'candidate_reverification' }));
        project.project_db
          .prepare(
            `INSERT INTO attempts(attempt_id, run_id, step_id, snapshot_id, execution_session_ref, binding_generation,
              workspace_ref, request_key, write_scope_id, input_manifest, task_packet, expected_result_schema, status, created_at)
             VALUES(?,?,?,?,?,1,?,?,NULL,?,'{}','{}','completed',?)`,
          )
          .run(
            reverifyAttemptId,
            run.run_id,
            cardSpec.step_id,
            run.snapshot_id,
            reverifySessionRef,
            `reverify-${reverifyAttemptId}`,
            `reverify-req-${reverifyAttemptId}`,
            JSON.stringify({ allowed_paths: [...cardSpec.allowed_paths], reverification: true }),
            now,
          );
      });
    });

    // Build candidate manifest treating current authorized files as the candidate changes for independent review!
    const baseWithoutAllowed = allBaseEntries.filter((e) => !cardSpec.allowed_paths.includes(e.path));
    const afterEntries = [...baseWithoutAllowed, ...liveEntries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const candidateManifest = computeCandidateManifest({
      attempt_id: reverifyAttemptId,
      run_id: run.run_id,
      step_id: cardSpec.step_id,
      base_entries: baseWithoutAllowed,
      after_entries: afterEntries,
      allowed_paths: cardSpec.allowed_paths,
    });
    const collected: CollectedCandidate = {
      manifest: candidateManifest,
      files_by_path: filesByPath,
      modes_by_path: modesByPath,
      valid: true,
      rejection_reasons: [],
    };

    const reviewHelpers = createDeliveryReviewHelpers({
      project_db: project.project_db,
      control_db: ctx.controlDb,
      project_id: project.project_id,
      run_id: run.run_id,
      approval_id: run.approval_id,
      snapshot_id: run.snapshot_id,
      package_id: cardSpec.package_id,
      card_id: cardSpec.card_id,
      step_id: cardSpec.step_id,
      step_mode: 'write',
      formal_root: project.project_root,
      workspaces_root: join(ctx.controlRoot, 'workspaces', project.project_id),
      allowed_paths: cardSpec.allowed_paths,
      model: cardSpec.model,
      initial_prompt: cardSpec.initial_prompt,
      checks: cardSpec.checks,
      verification_policy: verificationPolicy,
      worker_adapter: workerAdapter,
      internal_reviewer: internalReviewer,
      external_reviewer: externalReviewer,
      owner_instance_id: ctx.instanceId,
      account_group_id: plan.account_group_id,
      resource_scope_id: plan.resource_scope_id,
      budget_limit_units: plan.budget_limit_units,
      overhead_budget_limit_units: plan.overhead_budget_limit_units ?? null,
      control_root: ctx.controlRoot,
      admitReviewCall: async (args) => {
        if (ctx.isAborted()) return { ok: false, reason: 'service_shutting_down' };
        return withControlPlaneWriteLockAsync(ctx.controlRoot, async () =>
          reserveAttemptBudget({
            project_db: project.project_db,
            control_db: ctx.controlDb,
            project_id: project.project_id,
            run_id: run.run_id,
            step_id: `${args.step_id}:${args.stage}:reverify`,
            attempt_id: args.review_id,
            approval_id: run.approval_id,
            account_group_id: plan.account_group_id,
            resource_scope_id: plan.resource_scope_id,
            budget_limit_units: plan.budget_limit_units,
            overhead_budget_limit_units: plan.overhead_budget_limit_units ?? null,
            reservation_class: 'overhead',
            round: 0,
            predecessor_attempt_id: args.implementer_attempt_id,
            owner_instance_id: ctx.instanceId,
          }),
        );
      },
    });

    const reviewLedger = {
      ...reviewHelpers.buildReviewLedgerHooks(),
      // Always perform a fresh independent review during explicit candidate reverification!
      findExistingReceipt: () => null,
    };

    const cleanVerify = materializeCleanVerificationWorkspace({
      formalRoot: project.project_root,
      verifyRoot: join(ctx.controlRoot, 'workspaces', project.project_id, '_verify'),
      verificationId: `reverify-${reverifyAttemptId.slice(0, 8)}-${randomUUID().slice(0, 8)}`,
      base_entries: baseWithoutAllowed,
      candidate: collected,
    });

    let verification;
    try {
      verification = await verifyCandidate({
        project_id: project.project_id,
        run_id: run.run_id,
        implementer_session_ref: implementerSessionRef,
        implementer_adapter_id: workerAdapter.manifest.adapter_id,
        candidate: candidateManifest,
        workspace_dir: cleanVerify.verify_dir,
        checks: cardSpec.checks,
        check_sandbox: {
          ...(ctx.checkSandbox ?? {}),
          mode: 'readOnly',
          control_root: ctx.controlRoot,
          denied_read_paths: [project.project_root, ...(ctx.checkSandbox?.denied_read_paths ?? [])],
        },
        policy: verificationPolicy,
        internal_reviewer: internalReviewer,
        external_reviewer: externalReviewer,
        ...(plan.role_seat_routing?.internal_review &&
        internalReviewer &&
        canonicalizeExecutionAdapterId(plan.role_seat_routing.internal_review.adapter_id) === internalReviewer.manifest.adapter_id
          ? {
              ...(plan.role_seat_routing.internal_review.model_id
                ? { internal_review_model: plan.role_seat_routing.internal_review.model_id }
                : {}),
              ...(plan.role_seat_routing.internal_review.reasoning_effort
                ? { internal_review_reasoning_effort: plan.role_seat_routing.internal_review.reasoning_effort }
                : {}),
            }
          : {}),
        ...(selectedExternalSeat &&
        externalReviewer &&
        canonicalizeExecutionAdapterId(selectedExternalSeat.adapter_id) === externalReviewer.manifest.adapter_id
          ? {
              ...(selectedExternalSeat.model_id ? { external_review_model: selectedExternalSeat.model_id } : {}),
              ...(selectedExternalSeat.reasoning_effort
                ? { external_review_reasoning_effort: selectedExternalSeat.reasoning_effort }
                : {}),
            }
          : {}),
        ...(cardSpec.title?.trim() ? { task_title: cardSpec.title } : {}),
        ...(cardSpec.initial_prompt?.trim() ? { task_specification: cardSpec.initial_prompt } : {}),
        ...(cardSpec.allowed_paths.length > 0 ? { allowed_paths: cardSpec.allowed_paths } : {}),
        ...(cardSpec.review_prompt ? { review_prompt: cardSpec.review_prompt } : {}),
        ...(cardSpec.review_timeout_seconds ? { review_timeout_seconds: cardSpec.review_timeout_seconds } : {}),
        ...(plan.design_content_languages ? { required_locales: plan.design_content_languages } : {}),
        review_ledger: reviewLedger,
      });
    } finally {
      cleanVerify.cleanup();
    }

    const cardDigest = canonicalDigest({ version: 2, entries: snapshots });
    await withControlPlaneWriteLockAsync(ctx.controlRoot, async () => {
      recordVerificationReceipt(project.project_db, {
        verification_id: verification.verification_id,
        run_id: run.run_id,
        attempt_id: reverifyAttemptId,
        candidate_digest: cardDigest,
        passed: verification.passed,
        summary: verification.failure_summary,
      });
      await reviewHelpers.recordCloseoutBusinessReview(reverifyAttemptId, cardDigest, verification);

      const failedChecks = summarizeFailedChecksForEvent(verification.checks);
      const effectiveExternalSeatId =
        selectedExternalSeat?.seat_id &&
        verification.external_review.reviewer_adapter_id &&
        canonicalizeExecutionAdapterId(selectedExternalSeat.adapter_id) ===
          canonicalizeExecutionAdapterId(verification.external_review.reviewer_adapter_id)
          ? selectedExternalSeat.seat_id
          : undefined;
      appendProjectDomainEvent(project.project_db, project.project_id, verification.passed ? 'verification_passed' : 'verification_rejected', {
        run_id: run.run_id,
        attempt_id: reverifyAttemptId,
        card_id: cardSpec.card_id,
        candidate_digest: cardDigest,
        verification_id: verification.verification_id,
        reverification: true,
        failure_summary: verification.failure_summary,
        ...(failedChecks.length > 0 ? { failed_checks: failedChecks } : {}),
        external_reviewer_adapter_id: verification.external_review.reviewer_adapter_id,
        ...(effectiveExternalSeatId ? { external_review_seat_id: effectiveExternalSeatId } : {}),
        external_status: verification.external_review.status,
        internal_reviewer_adapter_id: verification.internal_review.reviewer_adapter_id,
        internal_status: verification.internal_review.status,
      });
    });

    if (!verification.passed) {
      failedStepIds.push(cardSpec.step_id);
      continue;
    }

    verifiedCardResults.push({
      card_id: cardSpec.card_id,
      step_id: cardSpec.step_id,
      package_id: cardSpec.package_id,
      attempt_id: reverifyAttemptId,
      verification_id: verification.verification_id,
      candidate_digest: cardDigest,
      touched_paths: [...cardSpec.allowed_paths].sort(),
      snapshots,
      manifest_json: JSON.stringify(candidateManifest),
    });
  }

  // If ANY card failed frozen checks or independent review -> enter ordinary rework under original approval!
  if (failedStepIds.length > 0) {
    await withControlPlaneWriteLockAsync(ctx.controlRoot, async () => {
      const reopened = reopenStepsForOrdinaryRework(project.project_db, run.run_id, failedStepIds);
      appendProjectDomainEvent(project.project_db, project.project_id, 'candidate_reverification_rework_queued', {
        run_id: run.run_id,
        milestone_id: plan.milestone_id,
        reopened_steps: reopened.reopenedSteps,
        invalidated_cards: reopened.invalidatedCards,
        invalidated_packages: reopened.invalidatedPackages,
        service_instance_id: ctx.instanceId,
      });
    });
    return;
  }

  // All write cards passed reverification: commit fresh card_acceptances bound to the verified live files under shared write lock!
  const commitNow = new Date().toISOString();
  await withControlPlaneWriteLockAsync(ctx.controlRoot, async () => {
    atomic(project.project_db, () => {
      for (const v of verifiedCardResults) {
        const promoId = randomUUID();
        project.project_db
          .prepare(
            `INSERT INTO promotions(
               promotion_id, run_id, step_id, card_id, package_id, attempt_id, receipt_id,
               candidate_digest, manifest_json, payload_json, phase, conflict_paths_json, applied_paths_json, updated_at)
             VALUES(?,?,?,?,?,?,?,?,?,?,'committed','[]',?,?)`,
          )
          .run(
            promoId,
            run.run_id,
            v.step_id,
            v.card_id,
            v.package_id,
            v.attempt_id,
            v.verification_id,
            v.candidate_digest,
            v.manifest_json,
            JSON.stringify({ reverification: true }),
            JSON.stringify(v.touched_paths),
            commitNow,
          );
        project.project_db
          .prepare(
            `INSERT INTO card_acceptances(
               run_id, card_id, step_id, package_id, attempt_id, promotion_id, candidate_digest,
               touched_paths_json, expected_files_json, status, invalidated_reason, accepted_at, invalidated_at)
             VALUES(?,?,?,?,?,?,?,?,?,'accepted',NULL,?,NULL)
             ON CONFLICT(run_id, card_id) DO UPDATE SET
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
            run.run_id,
            v.card_id,
            v.step_id,
            v.package_id,
            v.attempt_id,
            promoId,
            v.candidate_digest,
            JSON.stringify(v.touched_paths),
            JSON.stringify(v.snapshots),
            commitNow,
          );
      }
    });
  });

  // Re-run package integrations across ALL write packages on the current formal root!
  const packagesWithWrites: string[] = [];
  const failedPackageStepIds: string[] = [];
  for (const pkg of plan.package_specs) {
    const pkgCards = writeCards.filter((c) => c.package_id === pkg.package_id);
    if (pkgCards.length === 0) continue;
    packagesWithWrites.push(pkg.package_id);
    const integrationChecks =
      pkg.integration_checks && pkg.integration_checks.length > 0
        ? pkg.integration_checks
        : pkgCards.flatMap((c) => c.checks);
    if (integrationChecks.length === 0) continue;

    const intRes = await evaluatePackageIntegration({
      project_db: project.project_db,
      run_id: run.run_id,
      package_id: pkg.package_id,
      direct_card_ids: pkgCards.map((c) => c.card_id),
      formal_root: project.project_root,
      checks: integrationChecks,
      check_sandbox: {
        ...(ctx.checkSandbox ?? {}),
        control_root: ctx.controlRoot,
      },
    });
    await withControlPlaneWriteLockAsync(ctx.controlRoot, async () => {
      appendProjectDomainEvent(project.project_db, project.project_id, 'package_integrated', {
        run_id: run.run_id,
        package_id: pkg.package_id,
        integration_id: intRes.integration_id,
        status: intRes.status,
        reverification: true,
        service_instance_id: ctx.instanceId,
      });
    });
    if (intRes.status !== 'passed') {
      for (const c of pkgCards) failedPackageStepIds.push(c.step_id);
    }
  }

  if (failedPackageStepIds.length > 0) {
    await withControlPlaneWriteLockAsync(ctx.controlRoot, async () => {
      const reopened = reopenStepsForOrdinaryRework(project.project_db, run.run_id, failedPackageStepIds);
      appendProjectDomainEvent(project.project_db, project.project_id, 'candidate_reverification_rework_queued', {
        run_id: run.run_id,
        milestone_id: plan.milestone_id,
        reopened_steps: reopened.reopenedSteps,
        invalidated_cards: reopened.invalidatedCards,
        invalidated_packages: reopened.invalidatedPackages,
        reason: 'package_integration_failed',
        service_instance_id: ctx.instanceId,
      });
    });
    return;
  }

  // All cards & package integrations passed -> issue ONE brand-new 7-day presentation & clear wait_reason under shared write lock!
  const allScopePaths = [...new Set(writeCards.flatMap((c) => c.allowed_paths))].sort();
  await withControlPlaneWriteLockAsync(ctx.controlRoot, async () => {
    const pres = presentFinalCandidate({
      project_db: project.project_db,
      run_id: run.run_id,
      project_id: project.project_id,
      milestone_id: plan.milestone_id,
      formal_root: project.project_root,
      expected_package_ids: packagesWithWrites,
      scope_paths: allScopePaths,
    });
    appendProjectDomainEvent(project.project_db, project.project_id, 'acceptance_presented', {
      run_id: run.run_id,
      milestone_id: plan.milestone_id,
      presentation_id: pres.presentation_id,
      challenge_id: pres.challenge_id,
      candidate_digest: pres.candidate_digest,
      reverified: true,
      service_instance_id: ctx.instanceId,
    });
  });
}
