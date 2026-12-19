import { join } from 'node:path';
import type Database from 'better-sqlite3';
import {
  AdapterDirectory,
  evaluateAdapterExecutionReadiness,
  type AdapterEnvironmentProbeOptions,
  type AdapterReadinessEvaluation,
  type ReviewerAdapter,
  type WorkerAdapter,
} from '../domain/execution/adapters.ts';
import type { ManagedProjectHandle } from '../server/multi-project.ts';
import { atomic } from '../storage/project-store.ts';
import { consumeTerminationObligations } from './control.ts';
import {
  executeApprovedCard,
  loadPersistedRepairState,
} from './delivery-engine.ts';
import { evaluatePendingStepPreconditionsInTx } from './promotion.ts';
import {
  assertNoUnresolvedEffects,
  reconcileOrphanedBudgetHolds,
} from './recovery.ts';
import { resolveEffectiveRequiredReviewStages } from './review-evidence.ts';
import { readEffectiveConcurrency } from './runtime-settings.ts';
import type { CheckSandboxOptions, VerificationPolicy } from './verification.ts';
import {
  appendProjectDomainEvent,
  approveAndStartPlan,
  canonicalizeExecutionAdapterId,
  ensureAutonomousDeliverySchema,
  reserveAttemptBudget,
  resolveHostInternalReviewerAdapterId,
  selectExternalReviewSeatForCard,
  tableExists,
  type AdapterCapabilityCheckRecord,
  type ApprovePlanResult,
  type AutonomousCardSpec,
  type AutonomousPackageSpec,
  type AutonomousPlanSpec,
  type FrozenExternalReviewerRouting,
  type FrozenExternalReviewerSeat,
  type FrozenRoleSeatRouting,
  type FrozenRoleSeatSpec,
  type StoredAutonomousPlanBody,
} from './autonomous-runner-plan.ts';
import {
  advancePackageIntegrationAndPresentation,
  createDefaultAdapterDirectory,
  parseStoredPlanBody,
  reconcileOrphanedLocalAttempts,
  REQUIRED_REVIEWER_CAPABILITIES,
  REQUIRED_WORKER_CAPABILITIES,
  resolveApprovedStateVersion,
  type AutonomousDeliveryRunnerOptions,
} from './autonomous-runner-helpers.ts';
import { reverifyCurrentCandidateForRun } from './candidate-reverification.ts';
import { consumeQueuedMcpReviewsForRun } from './mcp-review-consumer.ts';
import { withControlPlaneWriteLockAsync } from './write-coordinator.ts';
import { refreshDiscoveredCliCatalogs } from '../adapters/cli-model-discovery.ts';

export {
  appendProjectDomainEvent,
  approveAndStartPlan,
  canonicalizeExecutionAdapterId,
  createDefaultAdapterDirectory,
  ensureAutonomousDeliverySchema,
  reserveAttemptBudget,
  resolveHostInternalReviewerAdapterId,
  selectExternalReviewSeatForCard,
  type AdapterCapabilityCheckRecord,
  type ApprovePlanResult,
  type AutonomousCardSpec,
  type AutonomousDeliveryRunnerOptions,
  type AutonomousPackageSpec,
  type AutonomousPlanSpec,
  type FrozenExternalReviewerRouting,
  type FrozenExternalReviewerSeat,
  type FrozenRoleSeatRouting,
  type FrozenRoleSeatSpec,
  type StoredAutonomousPlanBody,
};

export class AutonomousDeliveryRunner {
  readonly #instanceId: string;
  readonly #controlRoot: string;
  readonly #staticControlDb: Database.Database | null;
  readonly #getControlDb: (() => Database.Database | null) | undefined;
  readonly #getProjects: () => ManagedProjectHandle[];
  readonly #adapters: AdapterDirectory;
  readonly #checkSandbox: CheckSandboxOptions | undefined;
  readonly #pollIntervalMs: number;
  readonly #isServiceActive: () => boolean;
  readonly #activeTasks = new Map<string, Promise<void>>();
  readonly #activePerProject = new Map<string, number>();
  readonly #predecessorByStep = new Map<string, string>();
  readonly #capabilityReports = new Map<string, AdapterCapabilityCheckRecord>();
  #timer: ReturnType<typeof setInterval> | null = null;
  #immediateHandle: ReturnType<typeof setImmediate> | null = null;
  #pendingTick: Promise<void> | null = null;
  #tickInFlight = false;
  #aborted = false;
  #outageAborted = false;

  get #controlDb(): Database.Database | null {
    return this.#getControlDb ? this.#getControlDb() : this.#staticControlDb;
  }

  /** A2b: Provide a live delegating control-DB proxy for async in-flight card operations so if an
   * installation-scope restore swaps `control.sqlite` while an unrelated project's worker is mid-turn,
   * subsequent settlements cleanly execute against the newly rotated `control.sqlite` handle! */
  #liveControlDbForInFlight(): Database.Database | null {
    if (!this.#getControlDb) return this.#staticControlDb;
    const getter = this.#getControlDb;
    if (!getter()) return null;
    return new Proxy({} as Database.Database, {
      get(_target, prop) {
        const active = getter();
        if (!active) {
          if (prop === 'open') return false;
          if (prop === 'inTransaction') return false;
          throw new Error('Control database handle is temporarily unavailable.');
        }
        const val = Reflect.get(active, prop, active);
        return typeof val === 'function' ? val.bind(active) : val;
      },
      has(_target, prop) {
        const active = getter();
        return active ? Reflect.has(active, prop) : false;
      },
    });
  }

  constructor(options: AutonomousDeliveryRunnerOptions) {
    this.#instanceId = options.instance_id;
    this.#controlRoot = options.control_root;
    this.#staticControlDb = options.control_db ?? null;
    this.#getControlDb = options.getControlDb;
    this.#getProjects = options.getProjects;
    this.#adapters = options.adapters ?? createDefaultAdapterDirectory(options.control_root);
    this.#checkSandbox = options.check_sandbox;
    this.#pollIntervalMs = Math.max(50, options.poll_interval_ms ?? 250);
    this.#isServiceActive = options.isServiceActive ?? (() => true);
  }

  get instanceId(): string {
    return this.#instanceId;
  }

  getCapabilityReports(): AdapterCapabilityCheckRecord[] {
    return [...this.#capabilityReports.values()].sort((a, b) => a.adapter_id.localeCompare(b.adapter_id));
  }

  /** Zero-model-call local environment probe across all registered (or one specified) worker & reviewer adapters.
   * Also refreshes zero-token live CLI model & reasoning-effort catalogs persisted under `#controlRoot`. */
  async probeAllAdapters(
    adapterId?: string,
    options?: { forceCatalogRefresh?: boolean },
  ): Promise<AdapterCapabilityCheckRecord[]> {
    const manifests = this.#adapters.listManifests().filter((m) => !adapterId || m.adapter_id === adapterId);
    await Promise.all(
      manifests.map(async (m) => {
        try {
          if (m.kind === 'worker') {
            await this.#probeAdapterReadiness(
              this.#adapters.getWorker(m.adapter_id),
              REQUIRED_WORKER_CAPABILITIES,
            );
          } else {
            await this.#probeAdapterReadiness(
              this.#adapters.getReviewer(m.adapter_id),
              REQUIRED_REVIEWER_CAPABILITIES,
            );
          }
        } catch {
          // Never allow one adapter probe error to fail probing other local CLIs.
        }
      }),
    );
    const reports = this.getCapabilityReports();
    try {
      const targetReports = adapterId
        ? reports.filter((r) => r.adapter_id === adapterId)
        : reports;
      await refreshDiscoveredCliCatalogs(this.#controlRoot, targetReports, {
        force: Boolean(options?.forceCatalogRefresh),
      });
    } catch {
      // Non-fatal: built-in static baseline remains intact if live discovery fails.
    }
    return reports;
  }

  getActiveTaskCount(projectId?: string): number {
    if (projectId !== undefined) return this.#activePerProject.get(projectId) ?? 0;
    return this.#activeTasks.size;
  }

  #scheduleBackgroundTick(): void {
    void this.tick().catch(() => {
      // Transient lock/store contention on background poll ticks must never crash the daemon via unhandledRejection;
      // the next scheduled interval or immediate wake retries cleanly.
    });
  }

  start(): void {
    if (this.#timer || this.#aborted) return;
    this.#timer = setInterval(() => {
      this.#scheduleBackgroundTick();
    }, this.#pollIntervalMs);
    this.#timer.unref();
    this.#scheduleBackgroundTick();
  }

  /** Stop polling cleanly and wait for any in-flight tick & tasks during normal close.
   * When exiting due to an OS SIGTERM/SIGINT outage, return immediately without blocking on detached workers
   * so the replacement service instance performs authentic post-restart reconciliation! */
  async stop(): Promise<void> {
    this.#aborted = true;
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    if (this.#immediateHandle) {
      clearImmediate(this.#immediateHandle);
      this.#immediateHandle = null;
    }
    if (this.#outageAborted) return;
    if (this.#pendingTick) {
      await this.#pendingTick.catch(() => {});
    }
    await Promise.allSettled([...this.#activeTasks.values()]);
  }

  /** Immediate outage shutdown (SIGTERM/SIGINT): stops scheduling WITHOUT mutating SQLite or retiring in-flight attempts,
   * so the replacement service instance performs authentic post-restart recovery! */
  abortForOutage(): void {
    this.#outageAborted = true;
    this.#aborted = true;
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    if (this.#immediateHandle) {
      clearImmediate(this.#immediateHandle);
      this.#immediateHandle = null;
    }
  }

  async drainIdle(timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await this.tick();
      if (this.#activeTasks.size === 0) {
        // Double-check whether any immediately ready work or post-card integration/presentation remains.
        await this.tick();
        if (this.#activeTasks.size === 0) return;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
  }

  async #probeAdapterReadiness(
    adapter: WorkerAdapter | ReviewerAdapter,
    requiredCapabilities: readonly string[],
    probeOptions?: AdapterEnvironmentProbeOptions,
  ): Promise<AdapterCapabilityCheckRecord> {
    const probe =
      probeOptions && adapter.manifest.kind === 'reviewer'
        ? await (adapter as ReviewerAdapter).inspectEnvironment(undefined, probeOptions)
        : await adapter.inspectEnvironment();
    const evaluation = evaluateAdapterExecutionReadiness(probe, requiredCapabilities);
    const record: AdapterCapabilityCheckRecord = {
      adapter_id: adapter.manifest.adapter_id,
      checked_at: new Date().toISOString(),
      required_capabilities: [...requiredCapabilities],
      probe,
      evaluation,
    };
    this.#capabilityReports.set(adapter.manifest.adapter_id, record);
    return record;
  }

  async #reconcileOrphanedLocalAttempts(project: ManagedProjectHandle, runId: string, plan: StoredAutonomousPlanBody): Promise<void> {
    return reconcileOrphanedLocalAttempts(
      {
        isAborted: () => this.#aborted,
        instanceId: this.#instanceId,
        controlRoot: this.#controlRoot,
        controlDb: this.#controlDb,
        predecessorByStep: this.#predecessorByStep,
      },
      project,
      runId,
      plan,
    );
  }

  async #advancePackageIntegrationAndPresentation(
    project: ManagedProjectHandle,
    runId: string,
    plan: StoredAutonomousPlanBody,
  ): Promise<void> {
    return advancePackageIntegrationAndPresentation(
      {
        isAborted: () => this.#aborted,
        instanceId: this.#instanceId,
        controlRoot: this.#controlRoot,
        checkSandbox: this.#checkSandbox,
      },
      project,
      runId,
      plan,
    );
  }

  async tick(): Promise<void> {
    if (this.#aborted || !this.#isServiceActive()) return;
    if (this.#tickInFlight) {
      if (this.#pendingTick) await this.#pendingTick;
      return;
    }
    this.#tickInFlight = true;
    const runTick = async (): Promise<void> => {
      try {
      const projects = this.#getProjects();
      for (const project of projects) {
        if (this.#aborted || !this.#isServiceActive()) return;
        if (!tableExists(project.project_db, 'runs') || !tableExists(project.project_db, 'steps')) continue;

        // Item 04: Reconcile any orphaned or cross-DB drifted budget/account holds under shared FIFO write lock!
        await withControlPlaneWriteLockAsync(this.#controlRoot, async () => {
          reconcileOrphanedBudgetHolds(project.project_db, this.#controlDb, { current_instance_id: this.#instanceId });
        });

        // Drain any pending termination cancellation obligations first (Item 06).
        if (tableExists(project.project_db, 'external_effect_obligations')) {
          const hasCancel = Boolean(
            project.project_db
              .prepare("SELECT 1 FROM external_effect_obligations WHERE status='unresolved' AND target_key LIKE 'cancel_attempt:%' LIMIT 1")
              .get(),
          );
          if (hasCancel) {
            // Cancellation waits run OUTSIDE the write lock; `consumeTerminationObligations` acquires
            // `withControlPlaneWriteLock` solely around its fast post-cancel DB state re-verification & commit!
            await consumeTerminationObligations({
              project_db: project.project_db,
              control_db: this.#controlDb,
              control_root: this.#controlRoot,
            });
          }
        }

        const activeRuns = project.project_db
          .prepare("SELECT run_id, project_id, approval_id, snapshot_id, resource_scope_id, wait_reason, frozen_body, created_at FROM runs WHERE project_id=? AND intent='running' ORDER BY created_at ASC")
          .all(project.project_id) as Array<{
          run_id: string;
          project_id: string;
          approval_id: string;
          snapshot_id: string;
          resource_scope_id: string;
          wait_reason: string | null;
          frozen_body: string;
          created_at: string;
        }>;

        const hasRunAdmissions = Boolean(this.#controlDb && tableExists(this.#controlDb, 'run_admissions'));

        for (const run of activeRuns) {
          if (this.#aborted || !this.#isServiceActive()) return;
          // For runs with formal control-plane admission tickets (`dispatch.ts`), only claim once committed!
          if (hasRunAdmissions && this.#controlDb) {
            const ticket = this.#controlDb
              .prepare('SELECT status FROM run_admissions WHERE run_id=?')
              .get(run.run_id) as { status: string } | undefined;
            if (ticket && ticket.status !== 'committed') continue;
          }

          const plan = parseStoredPlanBody(run.frozen_body, run, project.project_db, this.#adapters);
          if (!plan) continue;

          // B1-P2 (P-1): Handle candidate reverification lifecycle cleanly!
          if (run.wait_reason === 'candidate_reverification_required') {
            continue;
          }
          if (run.wait_reason === 'candidate_reverification_in_progress') {
            const reverifyKey = `${project.project_id}:${run.run_id}:reverify`;
            if (!this.#activeTasks.has(reverifyKey)) {
              const curActive = this.#activePerProject.get(project.project_id) ?? 0;
              this.#activePerProject.set(project.project_id, curActive + 1);
              const reverifyPromise = (async () => {
                try {
                  await reverifyCurrentCandidateForRun(
                    {
                      instanceId: this.#instanceId,
                      controlRoot: this.#controlRoot,
                      controlDb: this.#liveControlDbForInFlight(),
                      adapters: this.#adapters,
                      ...(this.#checkSandbox ? { checkSandbox: this.#checkSandbox } : {}),
                      isAborted: () => this.#aborted,
                      probeAdapterReadiness: (adapter, caps, probeOptions) =>
                        this.#probeAdapterReadiness(adapter, caps, probeOptions),
                    },
                    project,
                    run,
                    plan,
                  );
                } catch {
                  // Reverification errors remain safely observable without crashing the service loop.
                } finally {
                  this.#activeTasks.delete(reverifyKey);
                  const cur = this.#activePerProject.get(project.project_id) ?? 1;
                  if (cur <= 1) this.#activePerProject.delete(project.project_id);
                  else this.#activePerProject.set(project.project_id, cur - 1);
                  if (!this.#aborted) {
                    if (this.#immediateHandle) clearImmediate(this.#immediateHandle);
                    this.#immediateHandle = setImmediate(() => {
                      this.#immediateHandle = null;
                      if (!this.#aborted) this.#scheduleBackgroundTick();
                    });
                  }
                }
              })();
              this.#activeTasks.set(reverifyKey, reverifyPromise);
            }
            continue;
          }

          // Reconcile any interrupted local attempts from a previous daemon instance before dispatching new work!
          await this.#reconcileOrphanedLocalAttempts(project, run.run_id, plan);

          // Consume any queued MCP `review_outbox (delivery='dispatchable')` requests so IDE/host MCP
          // `mf_claim_card -> mf_submit_candidate -> mf_request_review` flows through D13 independent review,
          // candidate promotion, package integration, and formal acceptance presentation!
          await consumeQueuedMcpReviewsForRun(
            {
              instanceId: this.#instanceId,
              controlRoot: this.#controlRoot,
              controlDb: this.#liveControlDbForInFlight(),
              adapters: this.#adapters,
              ...(this.#checkSandbox ? { checkSandbox: this.#checkSandbox } : {}),
              isAborted: () => this.#aborted,
              probeAdapterReadiness: (adapter, caps, probeOptions) =>
                this.#probeAdapterReadiness(adapter, caps, probeOptions),
            },
            project,
            run.run_id,
            plan,
          );

          // Deterministically evaluate pending step preconditions under shared FIFO write lock
          // so restart, MCP writes, & normal tick serialize cleanly!
          await withControlPlaneWriteLockAsync(this.#controlRoot, async () => {
            atomic(project.project_db, () => {
              evaluatePendingStepPreconditionsInTx(project.project_db, run.run_id);
            });
          });

          const limits = readEffectiveConcurrency(this.#controlRoot, project.project_id, project.project_db);
          // Pick up BOTH ready steps AND pending-review blocked steps (Item 08: resume from review once seat recovers!)
          const claimableSteps = project.project_db
            .prepare(
              `SELECT node_id, lifecycle, disposition
               FROM steps
               WHERE run_id=?
                 AND (
                   (lifecycle='ready' AND active_attempt_id IS NULL)
                   OR (lifecycle='blocked' AND disposition LIKE 'pending_review:%')
                 )
               ORDER BY node_id ASC`,
            )
            .all(run.run_id) as Array<{ node_id: string; lifecycle: string; disposition: string | null }>;

          for (const stepRow of claimableSteps) {
            if (this.#aborted || !this.#isServiceActive()) return;
            const taskKey = `${project.project_id}:${run.run_id}:${stepRow.node_id}`;
            if (this.#activeTasks.has(taskKey)) continue;

            // Item 13: Enforce live machine/project concurrency caps!
            const projectActive = this.#activePerProject.get(project.project_id) ?? 0;
            if (projectActive >= limits.writing_attempts_per_project) break;
            if (this.#activeTasks.size >= limits.total_active_operations) return;

            const cardSpec = plan.cards.find((c) => c.step_id === stepRow.node_id);
            if (!cardSpec) continue;

            // Item 01: Legacy frozen write step lacking explicit scope/checks blocks cleanly with missing-field reason
            // while preserving original approval & frozen run (ZERO synthesized paths/checks, ZERO dispatches)!
            if (cardSpec.incomplete_reason) {
              await withControlPlaneWriteLockAsync(this.#controlRoot, async () => {
                const up = project.project_db
                  .prepare("UPDATE steps SET lifecycle='blocked', disposition=? WHERE run_id=? AND node_id=? AND lifecycle='ready' AND active_attempt_id IS NULL")
                  .run(cardSpec.incomplete_reason, run.run_id, stepRow.node_id);
                if (up.changes === 1) {
                  appendProjectDomainEvent(project.project_db, project.project_id, 'step_blocked_incomplete_spec', {
                    run_id: run.run_id,
                    step_id: stepRow.node_id,
                    card_id: cardSpec.card_id,
                    reason: cardSpec.incomplete_reason,
                  });
                }
              });
              continue;
            }

            const isPendingReviewResume =
              stepRow.lifecycle === 'blocked' && typeof stepRow.disposition === 'string' && stepRow.disposition.startsWith('pending_review:');

            // Item 07: Check unresolved external effects across step AND overlapping paths before dispatching!
            try {
              assertNoUnresolvedEffects(project.project_db, run.run_id, stepRow.node_id, cardSpec.allowed_paths);
            } catch (err) {
              const reason = err instanceof Error ? err.message : 'effect_unresolved';
              await withControlPlaneWriteLockAsync(this.#controlRoot, async () => {
                project.project_db
                  .prepare("UPDATE steps SET disposition=? WHERE run_id=? AND node_id=? AND lifecycle='ready'")
                  .run(`effect_unresolved:${reason}`, run.run_id, stepRow.node_id);
              });
              continue;
            }

            // Item 02: Real live local capability qualification check BEFORE reserving or launching!
            const effectiveWorkerAdapterId = canonicalizeExecutionAdapterId(plan.worker_adapter_id);
            let workerAdapter: WorkerAdapter;
            try {
              workerAdapter = this.#adapters.getWorker(effectiveWorkerAdapterId);
            } catch {
              await withControlPlaneWriteLockAsync(this.#controlRoot, async () => {
                project.project_db
                  .prepare("UPDATE steps SET disposition=? WHERE run_id=? AND node_id=? AND lifecycle='ready'")
                  .run(`worker_adapter_not_registered:${effectiveWorkerAdapterId}`, run.run_id, stepRow.node_id);
              });
              continue;
            }
            const workerReadiness = await this.#probeAdapterReadiness(workerAdapter, REQUIRED_WORKER_CAPABILITIES);
            if (!workerReadiness.evaluation.execution_ready) {
              await withControlPlaneWriteLockAsync(this.#controlRoot, async () => {
                project.project_db
                  .prepare("UPDATE steps SET disposition=? WHERE run_id=? AND node_id=? AND lifecycle='ready'")
                  .run(workerReadiness.evaluation.reason ?? 'worker_not_execution_ready', run.run_id, stepRow.node_id);
              });
              continue;
            }

            // Item 08: NEVER silently disable a configured/enabled internal reviewer when lookup or probe fails!
            // Preserve the requirement (`internal_independent_review_enabled: true`) so the candidate is held
            // with an explicit pending review task & reason until the reviewer recovers, then resumes cleanly!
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

            const requiredStages = resolveEffectiveRequiredReviewStages(cardSpec.verification_policy, {
              internal_reviewer_adapter_id: plan.internal_reviewer_adapter_id,
              external_reviewer_adapter_id: effectiveExternalAdapterForCard,
            });
            const internalEnabled = requiredStages.includes('internal_independent');
            const externalRequired = requiredStages.includes('external_reviewer');
            const externalConfigured =
              cardSpec.verification_policy?.external_reviewer_configured ?? Boolean(effectiveExternalAdapterForCard);
            const externalMode =
              cardSpec.verification_policy?.external_review_mode ?? (externalConfigured ? 'required' : 'optional');

            const reviewerReadDenyPaths = [
              project.project_root,
              ...(this.#checkSandbox?.denied_read_paths ?? []),
            ];
            let internalReviewer: ReviewerAdapter | null = null;
            let internalUnavailableReason: string | null = null;
            if (plan.internal_reviewer_adapter_id) {
              const effectiveInternalRevId = canonicalizeExecutionAdapterId(plan.internal_reviewer_adapter_id);
              let candidateRev: ReviewerAdapter | null = null;
              try {
                candidateRev = this.#adapters.getReviewer(effectiveInternalRevId);
              } catch {
                internalUnavailableReason = `internal_reviewer_not_registered:${effectiveInternalRevId}`;
              }
              if (candidateRev) {
                try {
                  const revReady = await this.#probeAdapterReadiness(candidateRev, REQUIRED_REVIEWER_CAPABILITIES, {
                    denied_read_paths: reviewerReadDenyPaths,
                  });
                  if (revReady.evaluation.execution_ready) {
                    internalReviewer = candidateRev;
                  } else {
                    internalUnavailableReason = revReady.evaluation.reason ?? 'internal_reviewer_not_ready';
                  }
                } catch (err) {
                  internalUnavailableReason = `internal_reviewer_probe_failed:${effectiveInternalRevId}:${err instanceof Error ? err.message : String(err)}`;
                }
              }
            } else if (internalEnabled) {
              internalUnavailableReason = 'internal_reviewer_not_configured';
            }

            let externalReviewer: ReviewerAdapter | null = null;
            let externalUnavailableReason: string | null = null;
            if (effectiveExternalAdapterForCard) {
              let candidateExt: ReviewerAdapter | null = null;
              try {
                candidateExt = this.#adapters.getReviewer(effectiveExternalAdapterForCard);
              } catch {
                externalUnavailableReason = `external_reviewer_not_registered:${effectiveExternalAdapterForCard}`;
              }
              if (candidateExt) {
                try {
                  const extReady = await this.#probeAdapterReadiness(candidateExt, REQUIRED_REVIEWER_CAPABILITIES, {
                    denied_read_paths: reviewerReadDenyPaths,
                  });
                  if (extReady.evaluation.execution_ready) {
                    externalReviewer = candidateExt;
                  } else {
                    externalUnavailableReason = extReady.evaluation.reason ?? 'external_reviewer_not_ready';
                  }
                } catch (err) {
                  externalUnavailableReason = `external_reviewer_probe_failed:${effectiveExternalAdapterForCard}:${err instanceof Error ? err.message : String(err)}`;
                }
              }
            } else if (externalRequired) {
              externalUnavailableReason = 'external_reviewer_not_configured';
            }

            // If this step is ALREADY paused in `pending_review:*`, only wake it once the required uncompleted reviewer(s) are back!
            if (isPendingReviewResume) {
              const persistedState = loadPersistedRepairState(project.project_root, run.run_id, stepRow.node_id);
              if (!persistedState?.pending_review_candidate) continue;
              const internalAlreadyPassed =
                persistedState.pending_review_candidate.preserved_internal_review?.status === 'passed';
              if (internalEnabled && !internalAlreadyPassed && !internalReviewer) continue;
              if (externalRequired && !externalReviewer) continue;
            }

            const verificationPolicy: VerificationPolicy = {
              internal_independent_review_enabled: internalEnabled,
              external_review_mode: externalMode,
              external_reviewer_configured: externalConfigured,
            };

            if ((internalEnabled && !internalReviewer) || (externalRequired && !externalReviewer)) {
              const seatReason = internalUnavailableReason ?? externalUnavailableReason ?? 'reviewer_unavailable';
              await withControlPlaneWriteLockAsync(this.#controlRoot, async () => {
                appendProjectDomainEvent(project.project_db, project.project_id, 'review_seat_unavailable', {
                  run_id: run.run_id,
                  step_id: stepRow.node_id,
                  card_id: cardSpec.card_id,
                  reason: seatReason,
                });
              });
            }

            const dependencyEdges = plan.cards.flatMap((c) =>
              c.depends_on.map((depStep) => {
                const depCard = plan.cards.find((x) => x.step_id === depStep)?.card_id ?? depStep;
                return { card_id: c.card_id, depends_on: depCard };
              }),
            );

            const predecessorAttemptId = this.#predecessorByStep.get(taskKey) ?? null;
            this.#predecessorByStep.delete(taskKey);

            // Re-verify live concurrency right after async adapter probes so counts can never drift!
            const currentProjectActive = this.#activePerProject.get(project.project_id) ?? 0;
            if (currentProjectActive >= limits.writing_attempts_per_project) break;
            if (this.#activeTasks.size >= limits.total_active_operations) return;
            if (this.#activeTasks.has(taskKey)) continue;

            this.#activePerProject.set(project.project_id, currentProjectActive + 1);
            const taskPromise = (async () => {
              try {
                await executeApprovedCard({
                  project_db: project.project_db,
                  control_db: this.#liveControlDbForInFlight(),
                  project_id: project.project_id,
                  run_id: run.run_id,
                  approval_id: run.approval_id,
                  snapshot_id: run.snapshot_id,
                  package_id: cardSpec.package_id,
                  card_id: cardSpec.card_id,
                  ...(cardSpec.title ? { card_title: cardSpec.title } : {}),
                  step_id: cardSpec.step_id,
                  step_mode: cardSpec.mode ?? 'write',
                  formal_root: project.project_root,
                  workspaces_root: join(this.#controlRoot, 'workspaces', project.project_id),
                  allowed_paths: cardSpec.allowed_paths,
                  ...(cardSpec.extra_readonly_paths ? { extra_readonly_paths: cardSpec.extra_readonly_paths } : {}),
                  model: cardSpec.model,
                  initial_prompt: cardSpec.initial_prompt,
                  checks: cardSpec.checks,
                  ...(this.#checkSandbox ? { check_sandbox: this.#checkSandbox } : {}),
                  verification_policy: verificationPolicy,
                  ...(cardSpec.review_prompt ? { review_prompt: cardSpec.review_prompt } : {}),
                  ...(cardSpec.review_timeout_seconds ? { review_timeout_seconds: cardSpec.review_timeout_seconds } : {}),
                  ...(plan.design_content_languages ? { required_locales: plan.design_content_languages } : {}),
                  ...(plan.role_seat_routing ? { role_seat_routing: plan.role_seat_routing } : {}),
                  ...(selectedExternalSeat ? { external_review_seat: selectedExternalSeat } : {}),
                  worker_adapter: workerAdapter,
                  internal_reviewer: internalReviewer,
                  external_reviewer: externalReviewer,
                  dependency_edges: dependencyEdges,
                  ...(cardSpec.max_repair_rounds !== undefined ? { max_repair_rounds: cardSpec.max_repair_rounds } : {}),
                  ...(cardSpec.turn_timeout_seconds !== undefined ? { turn_timeout_seconds: cardSpec.turn_timeout_seconds } : {}),
                  predecessor_attempt_id: predecessorAttemptId,
                  owner_instance_id: this.#instanceId,
                  account_group_id: plan.account_group_id,
                  resource_scope_id: plan.resource_scope_id,
                  budget_limit_units: plan.budget_limit_units,
                  overhead_budget_limit_units: plan.overhead_budget_limit_units ?? null,
                  control_root: this.#controlRoot,
                  admitAttempt: async (args) => {
                    if (this.#aborted) return { ok: false, reason: 'service_shutting_down' };
                    return withControlPlaneWriteLockAsync(this.#controlRoot, async () =>
                      reserveAttemptBudget({
                        project_db: project.project_db,
                        control_db: this.#controlDb,
                        project_id: project.project_id,
                        run_id: run.run_id,
                        step_id: args.step_id,
                        attempt_id: args.attempt_id,
                        approval_id: run.approval_id,
                        account_group_id: plan.account_group_id,
                        resource_scope_id: plan.resource_scope_id,
                        budget_limit_units: plan.budget_limit_units,
                        overhead_budget_limit_units: plan.overhead_budget_limit_units ?? null,
                        reservation_class: 'normal',
                        round: args.round,
                        predecessor_attempt_id: args.predecessor_attempt_id,
                        owner_instance_id: this.#instanceId,
                      }),
                    );
                  },
                  admitReviewCall: async (args) => {
                    if (this.#aborted) return { ok: false, reason: 'service_shutting_down' };
                    return withControlPlaneWriteLockAsync(this.#controlRoot, async () =>
                      reserveAttemptBudget({
                        project_db: project.project_db,
                        control_db: this.#controlDb,
                        project_id: project.project_id,
                        run_id: run.run_id,
                        step_id: `${args.step_id}:${args.stage}`,
                        attempt_id: args.review_id,
                        approval_id: run.approval_id,
                        account_group_id: plan.account_group_id,
                        resource_scope_id: plan.resource_scope_id,
                        budget_limit_units: plan.budget_limit_units,
                        overhead_budget_limit_units: plan.overhead_budget_limit_units ?? null,
                        reservation_class: 'overhead',
                        round: 0,
                        predecessor_attempt_id: args.implementer_attempt_id,
                        owner_instance_id: this.#instanceId,
                      }),
                    );
                  },
                  on_lifecycle_event: (ev) => {
                    if (this.#aborted) return;
                    void withControlPlaneWriteLockAsync(this.#controlRoot, async () => {
                      appendProjectDomainEvent(project.project_db, project.project_id, ev.kind, {
                        run_id: run.run_id,
                        service_instance_id: this.#instanceId,
                        ...(ev.attempt_id ? { attempt_id: ev.attempt_id } : {}),
                        ...(ev.round !== undefined ? { round: ev.round } : {}),
                        ...(ev.detail ?? {}),
                      });
                    }).catch(() => {
                      // Best-effort domain event telemetry must never surface unhandledRejection on shutdown/contention.
                    });
                  },
                });
              } catch {
                // Card errors are recorded durably inside executeApprovedCard.
              } finally {
                this.#activeTasks.delete(taskKey);
                const cur = this.#activePerProject.get(project.project_id) ?? 1;
                if (cur <= 1) this.#activePerProject.delete(project.project_id);
                else this.#activePerProject.set(project.project_id, cur - 1);
                if (!this.#aborted) {
                  // Trigger next tick immediately so unlocked successors, package integration, or presentation run promptly!
                  if (this.#immediateHandle) clearImmediate(this.#immediateHandle);
                  this.#immediateHandle = setImmediate(() => {
                    this.#immediateHandle = null;
                    if (!this.#aborted) this.#scheduleBackgroundTick();
                  });
                }
              }
            })();

            this.#activeTasks.set(taskKey, taskPromise);
          }

          if (this.#activePerProject.get(project.project_id) === undefined) {
            await this.#advancePackageIntegrationAndPresentation(project, run.run_id, plan);
          }
        }
      }
      } finally {
        this.#tickInFlight = false;
        this.#pendingTick = null;
      }
    };
    this.#pendingTick = runTick();
    await this.#pendingTick;
  }
}
