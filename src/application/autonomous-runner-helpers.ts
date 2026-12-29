import type Database from 'better-sqlite3';
import {
  createCodexWorkerAdapter,
  terminateProcessTree,
} from '../adapters/codex/codex-worker-adapter.ts';
import { createAgyReviewerAdapter } from '../adapters/antigravity/agy-reviewer-adapter.ts';
import { createAgyWorkerAdapter } from '../adapters/antigravity/agy-worker-adapter.ts';
import {
  createCliReviewerAdapter,
  listCliReviewerDialects,
} from '../adapters/reviewers/cli-reviewer-adapter.ts';
import { createCliWorkerAdapter } from '../adapters/workers/cli-worker-adapter.ts';
import { listCliWorkerDialects } from '../adapters/workers/cli-worker-dialects.ts';
import {
  AdapterDirectory,
  type AdapterEnvironmentProbe,
} from '../domain/execution/adapters.ts';
import { canonicalDigest } from '../protocol/canonical-json.ts';
import type { ManagedProjectHandle } from '../server/multi-project.ts';
import { atomic } from '../storage/project-store.ts';
import { presentFinalCandidate } from './acceptance.ts';
import {
  inspectProcessBirth,
  isProcessGroupAlive,
  isValidPersistedProcessIdentity,
  matchesPersistedProcessIdentity,
} from './process-identity.ts';
import {
  loadPersistedRepairState,
  savePersistedRepairState,
  settleAttemptLedgerAsync,
} from './delivery-engine.ts';
import { evaluatePackageIntegration } from './promotion.ts';
import { recomputeStepLifecycleAfterUnblockInTx } from './recovery.ts';
import { withControlPlaneWriteLockAsync } from './write-coordinator.ts';
import type {
  CheckCommandSpec,
  CheckSandboxOptions,
  VerificationPolicy,
} from './verification.ts';
import {
  appendProjectDomainEvent,
  tableExists,
  type StoredAutonomousPlanBody,
} from './autonomous-runner-plan.ts';

export interface AutonomousDeliveryRunnerOptions {
  instance_id: string;
  control_root: string;
  control_db?: Database.Database | null;
  getControlDb?: () => Database.Database | null;
  getProjects: () => ManagedProjectHandle[];
  adapters?: AdapterDirectory;
  check_sandbox?: CheckSandboxOptions;
  poll_interval_ms?: number;
  isServiceActive?: () => boolean;
}

export const REQUIRED_WORKER_CAPABILITIES = [
  'execution.isolated_workspace_write',
  'execution.process_tree_cancel',
] as const;

export const REQUIRED_REVIEWER_CAPABILITIES = [
  'execution.readonly_review',
] as const;

export function createDefaultAdapterDirectory(qualificationRoot?: string): AdapterDirectory {
  const dir = new AdapterDirectory();
  dir.registerWorker(
    createCodexWorkerAdapter({
      adapter_id: 'codex-cli',
      ...(qualificationRoot ? { qualification_root: qualificationRoot } : {}),
    }),
  );
  dir.registerWorker(
    createAgyWorkerAdapter({
      adapter_id: 'agy-cli',
      ...(qualificationRoot ? { qualification_root: qualificationRoot } : {}),
    }),
  );
  // Register first-party declarative CLI workers (`claude-cli`, `grok-cli`, `opencode-cli`)
  // so all 5 primary hosts can run isolated coding attempts end-to-end.
  for (const workerDialect of listCliWorkerDialects()) {
    dir.registerWorker(
      createCliWorkerAdapter({
        adapter_id: workerDialect.default_adapter_id,
        display_name: workerDialect.display_name,
        dialect: workerDialect,
      }),
    );
  }
  dir.registerReviewer(
    createCliReviewerAdapter({
      adapter_id: 'codex-cli-reviewer',
      display_name: 'Codex CLI Independent Read-Only Reviewer',
      preset: 'codex',
    }),
  );
  dir.registerReviewer(
    createAgyReviewerAdapter({
      adapter_id: 'agy-cli-reviewer',
      ...(qualificationRoot ? { qualification_root: qualificationRoot } : {}),
    }),
  );
  // Dynamically register all built-in and custom declarative CLI reviewer dialects
  // (e.g., `claude-cli-reviewer`, `grok-cli-reviewer`, and future `dsh` / `zcode` dialects).
  for (const dialect of listCliReviewerDialects()) {
    dir.registerReviewer(
      createCliReviewerAdapter({
        adapter_id: dialect.default_adapter_id,
        display_name: dialect.display_name,
        preset: 'dialect',
        dialect,
      }),
    );
  }
  return dir;
}

export function resolveApprovedStateVersion(
  projectDb: Database.Database,
  runMeta: { snapshot_id: string; approval_id: string },
  parsed: Record<string, unknown>,
): number | null {
  if (
    typeof parsed.approved_state_version === 'number' &&
    Number.isInteger(parsed.approved_state_version) &&
    parsed.approved_state_version > 0
  ) {
    return parsed.approved_state_version;
  }
  if (tableExists(projectDb, 'approvals')) {
    const appRow = projectDb
      .prepare('SELECT state_version FROM approvals WHERE approval_id=? LIMIT 1')
      .get(runMeta.approval_id) as { state_version: number } | undefined;
    if (appRow && Number.isInteger(appRow.state_version) && appRow.state_version > 0) {
      return appRow.state_version;
    }
  }
  if (tableExists(projectDb, 'plan_snapshots')) {
    const snapRow = projectDb
      .prepare('SELECT state_version FROM plan_snapshots WHERE snapshot_id=? LIMIT 1')
      .get(runMeta.snapshot_id) as { state_version: number } | undefined;
    if (snapRow && Number.isInteger(snapRow.state_version) && snapRow.state_version > 0) {
      return snapRow.state_version;
    }
  }
  if (tableExists(projectDb, 'design_bundles')) {
    const bundleRow = projectDb
      .prepare('SELECT state_version FROM design_bundles WHERE bundle_id=? OR digest=? LIMIT 1')
      .get(runMeta.snapshot_id, runMeta.snapshot_id) as { state_version: number } | undefined;
    if (bundleRow && Number.isInteger(bundleRow.state_version) && bundleRow.state_version > 0) {
      return bundleRow.state_version;
    }
  }
  return null;
}

export function parseStoredPlanBody(
  raw: string,
  runMeta: {
    run_id: string;
    project_id: string;
    snapshot_id: string;
    approval_id: string;
    resource_scope_id: string;
    created_at: string;
  },
  projectDb: Database.Database,
  adapters: AdapterDirectory,
): StoredAutonomousPlanBody | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed.kind === 'autonomous_delivery_plan_v1' &&
      Array.isArray(parsed.cards) &&
      Array.isArray(parsed.package_specs)
    ) {
      return parsed as unknown as StoredAutonomousPlanBody;
    }

    // Item 01: Also support runs created via original `dispatch.ts` `runStart` (`FrozenStartSpec`)
    // AND reopened pre-existing approved projects with legacy `steps` format!
    const rawSteps = Array.isArray(parsed.steps)
      ? (parsed.steps as Array<Record<string, unknown>>)
      : [];
    const dbSteps = tableExists(projectDb, 'steps')
      ? (projectDb
          .prepare('SELECT node_id, dependencies, mode FROM steps WHERE run_id=? ORDER BY node_id ASC')
          .all(runMeta.run_id) as Array<{ node_id: string; dependencies: string; mode: string }>)
      : [];

    if (rawSteps.length === 0 && dbSteps.length === 0) {
      return null;
    }

    const ri = tableExists(projectDb, 'run_identities')
      ? (projectDb
          .prepare('SELECT milestone_id FROM run_identities WHERE run_id=?')
          .get(runMeta.run_id) as { milestone_id: string } | undefined)
      : undefined;
    const milestoneId =
      (typeof parsed.milestone_id === 'string' && parsed.milestone_id.trim()) ||
      ri?.milestone_id ||
      'M1';

    const defaultPkgId =
      Array.isArray(parsed.packages) && typeof parsed.packages[0] === 'string' && parsed.packages[0].trim()
        ? parsed.packages[0].trim()
        : 'P1';

    // Resolve worker adapter: explicit `worker_adapter_id`, or `route_id` if registered, else `'codex-cli'`.
    let workerAdapterId = 'codex-cli';
    if (typeof parsed.worker_adapter_id === 'string' && parsed.worker_adapter_id.trim()) {
      workerAdapterId = parsed.worker_adapter_id.trim();
    } else if (typeof parsed.route_id === 'string' && parsed.route_id.trim()) {
      const candidateRoute = parsed.route_id.trim();
      try {
        adapters.getWorker(candidateRoute);
        workerAdapterId = candidateRoute;
      } catch {
        workerAdapterId = 'codex-cli';
      }
    }

    const internalRevId =
      typeof parsed.internal_reviewer_adapter_id === 'string' && parsed.internal_reviewer_adapter_id.trim()
        ? parsed.internal_reviewer_adapter_id.trim()
        : null;
    const externalRevId =
      typeof parsed.external_reviewer_adapter_id === 'string' && parsed.external_reviewer_adapter_id.trim()
        ? parsed.external_reviewer_adapter_id.trim()
        : null;

    const rawStepMap = new Map<string, Record<string, unknown>>();
    for (const s of rawSteps) {
      const sid =
        (typeof s.step_id === 'string' && s.step_id.trim()) ||
        (typeof s.id === 'string' && s.id.trim()) ||
        (typeof s.node_id === 'string' && s.node_id.trim()) ||
        '';
      if (sid) rawStepMap.set(sid, s);
    }
    const stepOrder = dbSteps.length > 0
      ? dbSteps.map((s) => s.node_id)
      : [...rawStepMap.keys()];

    const cards: StoredAutonomousPlanBody['cards'] = [];
    const pkgSet = new Set<string>();
    const defHasPaths = tableExists(projectDb, 'definition_revisions');
    const approvedStateVersion = resolveApprovedStateVersion(projectDb, runMeta, parsed);

    for (const stepId of stepOrder) {
      const rawStep = rawStepMap.get(stepId) ?? {};
      const dbStep = dbSteps.find((s) => s.node_id === stepId);
      const cardId = (typeof rawStep.card_id === 'string' && rawStep.card_id.trim()) || stepId;
      const pkgId = (typeof rawStep.package_id === 'string' && rawStep.package_id.trim()) || defaultPkgId;
      pkgSet.add(pkgId);

      // Item 01: Preserve exact frozen step mode (`read` vs `write`) — NEVER silently upgrade a `read` step to `write`!
      const stepMode: 'read' | 'write' =
        dbStep?.mode === 'read' || rawStep.mode === 'read' ? 'read' : 'write';

      let allowedPaths: string[] = Array.isArray(rawStep.allowed_paths)
        ? rawStep.allowed_paths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
        : [];
      let defChecks: CheckCommandSpec[] = [];
      // Track B (old 01): NEVER read unpinned latest `definition_revisions` (`ORDER BY revision DESC LIMIT 1`)!
      // Only consult `definition_revisions` when bound to an explicit approved revision, digest, or approved snapshot state_version.
      if (defHasPaths) {
        try {
          let defRow: { body: string } | undefined;
          if (typeof rawStep.definition_revision === 'number' && Number.isInteger(rawStep.definition_revision) && rawStep.definition_revision > 0) {
            defRow = projectDb
              .prepare('SELECT body FROM definition_revisions WHERE entity_id IN (?,?,?) AND revision=? LIMIT 1')
              .get(cardId, stepId, `card:${cardId}`, rawStep.definition_revision) as { body: string } | undefined;
          } else if (typeof rawStep.content_digest === 'string' && rawStep.content_digest.trim()) {
            defRow = projectDb
              .prepare('SELECT body FROM definition_revisions WHERE entity_id IN (?,?,?) AND content_digest=? LIMIT 1')
              .get(cardId, stepId, `card:${cardId}`, rawStep.content_digest.trim()) as { body: string } | undefined;
          } else if (approvedStateVersion !== null) {
            defRow = projectDb
              .prepare(
                'SELECT body FROM definition_revisions WHERE entity_id IN (?,?,?) AND state_version <= ? ORDER BY state_version DESC, revision DESC LIMIT 1',
              )
              .get(cardId, stepId, `card:${cardId}`, approvedStateVersion) as { body: string } | undefined;
          }
          if (defRow) {
            const defBody = JSON.parse(defRow.body) as { allowed_paths?: unknown; checks?: unknown };
            if (allowedPaths.length === 0 && Array.isArray(defBody.allowed_paths)) {
              allowedPaths = defBody.allowed_paths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0);
            }
            if (Array.isArray(defBody.checks)) {
              defChecks = defBody.checks as CheckCommandSpec[];
            }
          }
        } catch { /* ignore malformed definition revision */ }
      }

      const rawDeps = Array.isArray(rawStep.dependencies)
        ? rawStep.dependencies.filter((d): d is string => typeof d === 'string')
        : Array.isArray(rawStep.depends_on)
          ? rawStep.depends_on.filter((d): d is string => typeof d === 'string')
          : dbStep
            ? (JSON.parse(dbStep.dependencies) as string[])
            : [];

      const rawChecks: CheckCommandSpec[] =
        Array.isArray(rawStep.checks) && rawStep.checks.length > 0
          ? (rawStep.checks as CheckCommandSpec[])
          : defChecks;

      // Item 01: NEVER synthesize fake `deliverables/...` paths or `process.exit(0)` checks for write steps!
      // When a legacy write step lacks explicit write scope or checks, mark it explicitly incomplete so
      // it blocks cleanly while retaining the original approval and frozen run!
      let incompleteReason: string | null = null;
      if (stepMode === 'write') {
        const missing: string[] = [];
        if (allowedPaths.length === 0) missing.push('allowed_paths');
        if (rawChecks.length === 0) missing.push('checks');
        if (missing.length > 0) {
          incompleteReason = `legacy_step_incomplete:missing_${missing.join(',')}`;
        }
      }

      const rawPolicy =
        rawStep.verification_policy && typeof rawStep.verification_policy === 'object'
          ? (rawStep.verification_policy as Partial<VerificationPolicy>)
          : undefined;

      cards.push({
        card_id: cardId,
        step_id: stepId,
        package_id: pkgId,
        mode: stepMode,
        title: (typeof rawStep.title === 'string' && rawStep.title.trim()) || cardId,
        allowed_paths: stepMode === 'read' ? [] : allowedPaths,
        ...(stepMode === 'read' && allowedPaths.length > 0 ? { extra_readonly_paths: allowedPaths } : {}),
        depends_on: rawDeps,
        initial_prompt:
          (typeof rawStep.initial_prompt === 'string' && rawStep.initial_prompt.trim()) ||
          (typeof rawStep.prompt === 'string' && rawStep.prompt.trim()) ||
          `Execute approved step ${stepId} for milestone ${milestoneId}.`,
        model:
          (typeof rawStep.model === 'string' && rawStep.model.trim()) ||
          (typeof parsed.model === 'string' && parsed.model.trim()) ||
          'default',
        checks: rawChecks,
        ...(rawPolicy ? { verification_policy: rawPolicy } : {}),
        ...(incompleteReason ? { incomplete_reason: incompleteReason } : {}),
      });
    }

    const packages = pkgSet.size > 0 ? [...pkgSet] : [defaultPkgId];
    const budgetLimit =
      typeof parsed.budget_limit_units === 'number' && Number.isInteger(parsed.budget_limit_units) && parsed.budget_limit_units >= 0
        ? parsed.budget_limit_units
        : null;
    const overheadBudgetLimit =
      typeof parsed.overhead_budget_limit_units === 'number' &&
      Number.isInteger(parsed.overhead_budget_limit_units) &&
      parsed.overhead_budget_limit_units >= 0
        ? parsed.overhead_budget_limit_units
        : null;

    return {
      kind: 'autonomous_delivery_plan_v1',
      milestone_id: milestoneId,
      title: (typeof parsed.title === 'string' && parsed.title.trim()) || milestoneId,
      plan_digest: canonicalDigest({ legacy_run_id: runMeta.run_id, cards: cards.map((c) => c.step_id) }),
      packages,
      package_specs: packages.map((pid) => ({ package_id: pid, title: pid })),
      cards,
      worker_adapter_id: workerAdapterId,
      internal_reviewer_adapter_id: internalRevId,
      external_reviewer_adapter_id: externalRevId,
      account_group_id:
        (typeof parsed.account_group_id === 'string' && parsed.account_group_id.trim()) || 'default-local',
      resource_scope_id:
        (typeof parsed.resource_scope_id === 'string' && parsed.resource_scope_id.trim()) ||
        runMeta.resource_scope_id ||
        runMeta.project_id,
      budget_limit_units: budgetLimit,
      overhead_budget_limit_units: overheadBudgetLimit,
      approved_by_actor_ref:
        (typeof parsed.approved_by_actor_ref === 'string' && parsed.approved_by_actor_ref) || 'legacy-approval',
      approved_by_session_ref:
        (typeof parsed.control_session_ref === 'string' && parsed.control_session_ref) || 'legacy-session',
      approved_at: runMeta.created_at,
    };
  } catch {
    return null;
  }
}


export interface ReconcileOrphanedContext {
  isAborted: () => boolean;
  instanceId: string;
  controlRoot: string;
  controlDb: Database.Database | null;
  predecessorByStep: Map<string, string>;
}

/** Recover locally owned isolated-workspace attempts left in `dispatchable` (proven `not_sent`)
 * or `unknown_delivery` after a real daemon restart (Item 06):
 * - Verifies the previous service instance differs from `this.#instanceId`
 * - Distinguishes 3 states explicitly:
 *   1. Proven `not_sent` (`delivery='dispatchable'`, `launch_stage='not_sent'`) -> release unused reservation
 *      (ZERO fake unknown usage!), retire outbox, reopen step `ready`!
 *   2. Unverified launch gap (`unknown_delivery` with missing/invalid `process_identity`, e.g. crash between
 *      marking `sending` and persisting OS birth identity!) -> HOLD attempt & retain obligation (NEVER blindly
 *      retire, NEVER mark unknown usage, NEVER reopen step `ready`!)
 *   3. Verified OS birth identity (`isValidPersistedProcessIdentity(guard.process_identity)`):
 *      - PID reused by unrelated process -> SPARE unrelated PID & HOLD attempt!
 *      - Still running (exact birth match) -> terminate process tree & re-verify absent -> proven exited!
 *      - Already exited (absent + pgid gone) -> proven exited!
 *      Once proven exited & 0 unresolved external effects -> settle once (`cancelled`, `usage=null`),
 *      retire outbox, link `predecessor_attempt_id`, and reopen step `ready`! */
export async function reconcileOrphanedLocalAttempts(
  ctx: ReconcileOrphanedContext,
  project: ManagedProjectHandle,
  runId: string,
  plan: StoredAutonomousPlanBody,
): Promise<void> {
    if (ctx.isAborted()) return;
    const rows = project.project_db
      .prepare(
        `SELECT o.attempt_id, o.delivery, o.guard_evidence, a.step_id, a.execution_session_ref
         FROM outbox o
         JOIN attempts a ON a.attempt_id = o.attempt_id
         WHERE o.run_id = ? AND o.delivery IN ('dispatchable','unknown_delivery')`,
      )
      .all(runId) as Array<{
      attempt_id: string;
      delivery: string;
      guard_evidence: string | null;
      step_id: string;
      execution_session_ref: string;
    }>;

    for (const row of rows) {
      if (ctx.isAborted()) return;
      if (!row.guard_evidence) continue;
      let guard: Record<string, unknown>;
      try {
        guard = JSON.parse(row.guard_evidence) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (guard.execution_mode !== 'isolated_local_workspace') continue;
      const oldOwner = typeof guard.owner_instance_id === 'string' ? guard.owner_instance_id : null;
      if (!oldOwner || oldOwner === ctx.instanceId) continue;

      const hasEffects = Boolean(
        project.project_db
          .prepare("SELECT 1 FROM external_effect_obligations WHERE run_id=? AND attempt_id=? AND status='unresolved' LIMIT 1")
          .get(runId, row.attempt_id),
      );
      if (hasEffects) continue;

      // Case 1: Proven `not_sent` (crashed after claim but BEFORE `worker_adapter.launch` was ever invoked!)
      if (row.delivery === 'dispatchable' && guard.launch_stage === 'not_sent') {
        const now = new Date().toISOString();
        await withControlPlaneWriteLockAsync(ctx.controlRoot, async () => {
          atomic(project.project_db, () => {
            project.project_db
              .prepare("UPDATE budget_reservations SET status='released', blocked_reason='reconciled_not_sent_before_launch' WHERE attempt_id=? AND status='held'")
              .run(row.attempt_id);
            project.project_db
              .prepare("UPDATE execution_sessions SET status='closed' WHERE execution_session_ref=?")
              .run(row.execution_session_ref);
            project.project_db
              .prepare("UPDATE outbox SET delivery='retired', wait_reason='reconciled_not_sent_before_launch', updated_at=? WHERE attempt_id=? AND delivery='dispatchable'")
              .run(now, row.attempt_id);
            project.project_db
              .prepare("UPDATE attempts SET status='discarded' WHERE attempt_id=? AND status IN ('prepared','active')")
              .run(row.attempt_id);
            recomputeStepLifecycleAfterUnblockInTx(project.project_db, runId, row.step_id, 'reconciled_not_sent');
          });
          if (ctx.controlDb && tableExists(ctx.controlDb, 'account_reservations')) {
            atomic(ctx.controlDb, () => {
              ctx.controlDb!
                .prepare("UPDATE account_reservations SET status='released', blocked_reason='reconciled_not_sent_before_launch' WHERE attempt_id=? AND status='held'")
                .run(row.attempt_id);
            });
          }
          appendProjectDomainEvent(project.project_db, project.project_id, 'service_restart_attempt_not_sent_released', {
            run_id: runId,
            step_id: row.step_id,
            attempt_id: row.attempt_id,
            previous_instance_id: oldOwner,
            current_instance_id: ctx.instanceId,
          });
        });
        continue;
      }

      if (row.delivery !== 'unknown_delivery') continue;

      // Case 2 & 3: For `unknown_delivery`, NEVER retire or reopen without a verified persisted OS birth identity!
      // If `pid` or `process_identity` is missing (crash in the `sending -> process_identity` write gap!),
      // HOLD the attempt & step disposition until verified disposed — ZERO blind retirement or fake unknown usage!
      const savedIdentity = isValidPersistedProcessIdentity(guard.process_identity) ? guard.process_identity : null;
      if (!savedIdentity) {
        const nowHold = new Date().toISOString();
        await withControlPlaneWriteLockAsync(ctx.controlRoot, async () => {
          atomic(project.project_db, () => {
            project.project_db
              .prepare("UPDATE outbox SET wait_reason='process_identity_unverified_after_restart', updated_at=? WHERE attempt_id=? AND delivery='unknown_delivery'")
              .run(nowHold, row.attempt_id);
            project.project_db
              .prepare("UPDATE steps SET disposition='restart_identity_unverified' WHERE run_id=? AND node_id=? AND active_attempt_id=?")
              .run(runId, row.step_id, row.attempt_id);
          });
        });
        continue;
      }

      const pid = savedIdentity.pid;
      const observed = inspectProcessBirth(savedIdentity.pid, ctx.controlRoot);
      if (observed.unverified) continue;
      if (observed.identity && !matchesPersistedProcessIdentity(observed.identity, savedIdentity)) {
        // PID reused by an unrelated process: DO NOT signal it, keep attempt held!
        const nowHold = new Date().toISOString();
        await withControlPlaneWriteLockAsync(ctx.controlRoot, async () => {
          atomic(project.project_db, () => {
            project.project_db
              .prepare("UPDATE outbox SET wait_reason='process_identity_mismatch_pid_reused', updated_at=? WHERE attempt_id=? AND delivery='unknown_delivery'")
              .run(nowHold, row.attempt_id);
            project.project_db
              .prepare("UPDATE steps SET disposition='restart_pid_reused_held' WHERE run_id=? AND node_id=? AND active_attempt_id=?")
              .run(runId, row.step_id, row.attempt_id);
          });
        });
        continue;
      }
      if (observed.identity && matchesPersistedProcessIdentity(observed.identity, savedIdentity)) {
        const terminated = await terminateProcessTree(savedIdentity.pid, 1500);
        if (!terminated) continue;
        if (savedIdentity.pgid > 1 && savedIdentity.pgid !== savedIdentity.pid && isProcessGroupAlive(savedIdentity.pgid)) {
          await terminateProcessTree(savedIdentity.pgid, 1000);
        }
        const after = inspectProcessBirth(savedIdentity.pid, ctx.controlRoot);
        if (after.unverified || (after.identity && matchesPersistedProcessIdentity(after.identity, savedIdentity))) {
          continue;
        }
      } else if (observed.absent && savedIdentity.pgid === savedIdentity.pid && isProcessGroupAlive(savedIdentity.pgid)) {
        await terminateProcessTree(savedIdentity.pgid, 1500);
        if (isProcessGroupAlive(savedIdentity.pgid)) continue;
      }

      const cardSpec = plan.cards.find((c) => c.step_id === row.step_id);
      const priorPred = typeof guard.predecessor_attempt_id === 'string' ? guard.predecessor_attempt_id : null;
      const now = new Date().toISOString();
      await withControlPlaneWriteLockAsync(ctx.controlRoot, async () => {
        await settleAttemptLedgerAsync({
          project_db: project.project_db,
          control_db: ctx.controlDb,
          control_root: ctx.controlRoot,
          project_id: project.project_id,
          run_id: runId,
          step_id: row.step_id,
          attempt_id: row.attempt_id,
          session_ref: row.execution_session_ref,
          adapter_id: plan.worker_adapter_id,
          model: cardSpec?.model ?? 'unknown',
          worker_status: 'cancelled',
          duration_ms: 0,
          native_session_id: null,
          native_turn_id: null,
          usage: null,
          exit_code: null,
          predecessor_attempt_id: priorPred,
        });

        // Preserve predecessor link across restart (both in persisted repair-state file AND in-memory map).
        const persisted = loadPersistedRepairState(project.project_root, runId, row.step_id);
        if (persisted) {
          savePersistedRepairState(project.project_root, {
            ...persisted,
            prior_attempt_id: row.attempt_id,
            saved_at: new Date().toISOString(),
          });
        }
        ctx.predecessorByStep.set(`${project.project_id}:${runId}:${row.step_id}`, row.attempt_id);

        atomic(project.project_db, () => {
          project.project_db
            .prepare(
              "UPDATE outbox SET delivery='retired', wait_reason='reconciled_service_restart_orphaned_worker', updated_at=? WHERE attempt_id=? AND delivery='unknown_delivery'",
            )
            .run(now, row.attempt_id);
          project.project_db
            .prepare("UPDATE attempts SET status='failed' WHERE attempt_id=? AND status IN ('prepared','active')")
            .run(row.attempt_id);
          recomputeStepLifecycleAfterUnblockInTx(project.project_db, runId, row.step_id, 'reconciled_service_restart');
        });

        appendProjectDomainEvent(project.project_db, project.project_id, 'service_restart_attempt_reconciled', {
          run_id: runId,
          step_id: row.step_id,
          interrupted_attempt_id: row.attempt_id,
          previous_instance_id: oldOwner,
          current_instance_id: ctx.instanceId,
          terminated_pid: pid,
          predecessor_attempt_id: priorPred,
        });
      });
    }
}

export interface AdvanceIntegrationContext {
  isAborted: () => boolean;
  instanceId: string;
  controlRoot: string;
  checkSandbox: CheckSandboxOptions | undefined;
}

export async function advancePackageIntegrationAndPresentation(
  ctx: AdvanceIntegrationContext,
  project: ManagedProjectHandle,
  runId: string,
  plan: StoredAutonomousPlanBody,
): Promise<void> {
    if (ctx.isAborted()) return;
    // 1. Auto-run package integration whenever all direct write cards of a package are accepted and integration is missing/stale.
    const packagesWithWrites: string[] = [];
    for (const pkg of plan.package_specs) {
      const pkgCards = plan.cards.filter((c) => c.package_id === pkg.package_id && (c.mode ?? 'write') === 'write');
      if (pkgCards.length === 0) continue;
      packagesWithWrites.push(pkg.package_id);
      const acceptedRows = project.project_db
        .prepare("SELECT card_id, candidate_digest FROM card_acceptances WHERE run_id=? AND package_id=? AND status='accepted'")
        .all(runId, pkg.package_id) as Array<{ card_id: string; candidate_digest: string }>;
      if (acceptedRows.length < pkgCards.length) continue;
      const acceptedMap = new Map(acceptedRows.map((r) => [r.card_id, r.candidate_digest]));
      if (!pkgCards.every((c) => acceptedMap.has(c.card_id))) continue;

      const currentDigests = Object.fromEntries(pkgCards.map((c) => [c.card_id, acceptedMap.get(c.card_id)!]));
      const latestInt = project.project_db
        .prepare('SELECT status, card_digests_json FROM package_integrations WHERE run_id=? AND package_id=? ORDER BY recorded_at DESC, rowid DESC LIMIT 1')
        .get(runId, pkg.package_id) as { status: string; card_digests_json: string } | undefined;

      const alreadyCurrent =
        latestInt?.status === 'passed' &&
        canonicalDigest(JSON.parse(latestInt.card_digests_json)) === canonicalDigest(currentDigests);
      if (alreadyCurrent) continue;

      const integrationChecks =
        pkg.integration_checks && pkg.integration_checks.length > 0
          ? pkg.integration_checks
          : pkgCards.flatMap((c) => c.checks);
      if (integrationChecks.length === 0) continue;

      const intRes = await evaluatePackageIntegration({
        project_db: project.project_db,
        run_id: runId,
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
          run_id: runId,
          package_id: pkg.package_id,
          integration_id: intRes.integration_id,
          status: intRes.status,
          service_instance_id: ctx.instanceId,
        });
      });
    }

    // 2. If ALL steps are completed and ALL write packages have passed integration, auto-present final candidate ONCE!
    if (packagesWithWrites.length === 0) return;
    const incomplete = project.project_db
      .prepare("SELECT COUNT(*) AS cnt FROM steps WHERE run_id=? AND lifecycle <> 'completed'")
      .get(runId) as { cnt: number };
    if (incomplete.cnt > 0) return;

    // Family P (D12): Never auto-renew expired presentations in background ticks, and never
    // re-present a run awaiting explicit candidate re-verification!
    const runWaitRow = project.project_db
      .prepare('SELECT wait_reason FROM runs WHERE run_id=? LIMIT 1')
      .get(runId) as { wait_reason: string | null } | undefined;
    if (runWaitRow?.wait_reason === 'candidate_reverification_required') {
      return;
    }

    const existingPres = project.project_db
      .prepare("SELECT presentation_id, status, expires_at FROM acceptance_presentations WHERE run_id=? AND status IN ('presented','accepted') ORDER BY created_at DESC LIMIT 1")
      .get(runId) as { presentation_id: string; status: string; expires_at: string } | undefined;
    if (existingPres) {
      // Expiry alone produces ZERO new challenges; re-issuance happens only when the Owner opens the acceptance page.
      return;
    }

    const allScopePaths = [...new Set(plan.cards.filter((c) => (c.mode ?? 'write') === 'write').flatMap((c) => c.allowed_paths))].sort();
    await withControlPlaneWriteLockAsync(ctx.controlRoot, async () => {
      try {
        const pres = presentFinalCandidate({
          project_db: project.project_db,
          run_id: runId,
          project_id: project.project_id,
          milestone_id: plan.milestone_id,
          formal_root: project.project_root,
          expected_package_ids: packagesWithWrites,
          scope_paths: allScopePaths,
        });
        appendProjectDomainEvent(project.project_db, project.project_id, 'acceptance_presented', {
          run_id: runId,
          milestone_id: plan.milestone_id,
          presentation_id: pres.presentation_id,
          challenge_id: pres.challenge_id,
          candidate_digest: pres.candidate_digest,
          service_instance_id: ctx.instanceId,
        });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        const lastRow = project.project_db
          .prepare('SELECT body FROM events ORDER BY sequence DESC LIMIT 1')
          .get() as { body?: string } | undefined;
        let duplicateDeferred = false;
        if (lastRow?.body) {
          try {
            const parsed = JSON.parse(lastRow.body) as { type?: string; run_id?: string; reason?: string };
            if (parsed.type === 'acceptance_presentation_deferred' && parsed.run_id === runId && parsed.reason === reason) {
              duplicateDeferred = true;
            }
          } catch { /* ignore */ }
        }
        if (!duplicateDeferred) {
          appendProjectDomainEvent(project.project_db, project.project_id, 'acceptance_presentation_deferred', {
            run_id: runId,
            reason,
          });
        }
      }
    });
}
