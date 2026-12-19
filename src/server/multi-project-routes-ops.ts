import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { HttpApp, HttpRequest } from './http-compat.ts';
import {
  appendProjectDomainEvent,
  approveAndStartPlan,
  canonicalizeExecutionAdapterId,
  ensureAutonomousDeliverySchema,
  resolveHostInternalReviewerAdapterId,
  selectExternalReviewSeatForCard,
  type AutonomousPlanSpec,
  type FrozenExternalReviewerRouting,
  type FrozenRoleSeatRouting,
} from '../application/autonomous-runner.ts';
import { qualifyCodexExecutable } from '../adapters/codex/codex-worker-adapter.ts';
import { resolveCodexExecutable } from '../adapters/codex/codex-worker-config.ts';
import { settleAttemptLedgerAsync } from '../application/delivery-engine.ts';
import { atomic } from '../storage/project-store.ts';
import { canonicalDigest } from '../protocol/canonical-json.ts';
import {
  reconcileQualificationOperationsAsync,
  resolveExternalEffectObligation,
} from '../application/recovery.ts';
import { inspectProcessBirth } from '../application/process-identity.ts';
import { withControlPlaneWriteLockAsync } from '../application/write-coordinator.ts';
import { ProtocolError } from '../protocol/errors.ts';
import type { Credential } from './auth.ts';
import {
  requireAuthenticated,
  requireHumanOwnerActor,
  requireProjectHandle,
  requireProjectPermission,
  type MultiProjectHub,
} from './multi-project-hub.ts';
import { mountAgyQualificationRoute } from './multi-project-qualify-agy.ts';

export function mountMultiProjectOpsRoutes(
  app: HttpApp,
  hub: MultiProjectHub,
  getCredential: (request: HttpRequest) => Credential | undefined,
): void {

  app.post('/api/v1/projects/:projectId/runs/approve-start', async (request) => {
    const { projectId } = request.params as { projectId: string };
    const cred = await requireProjectPermission(hub, projectId, getCredential(request), 'owner.decision');
    if (cred.actor_kind !== 'browser' && cred.actor_kind !== 'control') {
      throw new ProtocolError('FORBIDDEN', 'Human browser or control session is required to approve a delivery plan.');
    }
    if (hub.serviceStatus?.().desired_service === 'stopped') {
      throw new ProtocolError('MAINTENANCE_ACTIVE', 'Service stopped.');
    }
    const handle = requireProjectHandle(hub, projectId);
    const body = request.body as { approval_id?: unknown; plan?: AutonomousPlanSpec } | null;
    if (!body || typeof body.approval_id !== 'string' || !body.approval_id.trim() || !body.plan) {
      throw new ProtocolError('INVALID_ARGUMENT', 'approval_id and plan are required.');
    }
    const approvalId = body.approval_id.trim();
    const planSpec = body.plan;
    const sessionRef = cred.actor.control_session_ref ?? `${cred.actor_kind}:${cred.actor.actor_ref}`;
    const projSettings = hub.readProjectSettings(handle.project_id);
    const effectiveLangPolicy =
      projSettings.machine_defaults.design_content_languages ?? 'en';
    const requiredLanguages: Array<'en' | 'zh-CN'> | undefined =
      effectiveLangPolicy === 'en+zh-CN' ? ['en', 'zh-CN'] : undefined;

    // Inherit durable Settings `role_seats` when the submitted plan omits adapters, default card models,
    // or explicit role_seat_routing (preserving any explicit caller overrides without cross-family mixing).
    let effectivePlan: AutonomousPlanSpec = planSpec;
    const roleSeats = projSettings.role_seats;
    if (roleSeats && Array.isArray(planSpec.cards)) {
      const primaryHost = roleSeats.primary_host;
      const implSeat = roleSeats.seats.implementation;
      const repairSeat = roleSeats.seats.repair;
      const complexSeat = roleSeats.seats.complex_repair;
      const internalSeat = roleSeats.seats.internal_review;

      const settingsImplAdapterId = canonicalizeExecutionAdapterId(implSeat.adapter_id);
      // Host internal independent review is always enabled across the core 5 roles (legacy `enabled: false` is ignored).
      const settingsInternalAdapterId = resolveHostInternalReviewerAdapterId(internalSeat.adapter_id, primaryHost);

      const effectiveWorkerAdapterId =
        typeof planSpec.worker_adapter_id === 'string' && planSpec.worker_adapter_id.trim()
          ? canonicalizeExecutionAdapterId(planSpec.worker_adapter_id)
          : settingsImplAdapterId;

      // R1-01: Host internal independent review is ALWAYS active across the core 5 seats on every newly approved plan.
      // Legacy `internal_reviewer_adapter_id: null` or card-level `internal_independent_review_enabled: false` MUST NOT silently produce a zero-review run.
      const effectiveInternalReviewerAdapterId =
        typeof planSpec.internal_reviewer_adapter_id === 'string' && planSpec.internal_reviewer_adapter_id.trim()
          ? canonicalizeExecutionAdapterId(planSpec.internal_reviewer_adapter_id)
          : settingsInternalAdapterId;

      const workerMatchesSettings = effectiveWorkerAdapterId === settingsImplAdapterId;
      const internalMatchesSettings =
        effectiveInternalReviewerAdapterId !== null &&
        settingsInternalAdapterId !== null &&
        effectiveInternalReviewerAdapterId === settingsInternalAdapterId;

      const derivedRouting: FrozenRoleSeatRouting | undefined =
        planSpec.role_seat_routing ??
        (workerMatchesSettings || internalMatchesSettings
          ? {
              primary_host: primaryHost,
              ...(workerMatchesSettings
                ? {
                    implementation: {
                      adapter_id: settingsImplAdapterId,
                      model_id: implSeat.model_id ?? null,
                      reasoning_effort: implSeat.reasoning_effort ?? null,
                    },
                    repair: {
                      adapter_id: canonicalizeExecutionAdapterId(repairSeat.adapter_id),
                      model_id: repairSeat.model_id ?? null,
                      reasoning_effort: repairSeat.reasoning_effort ?? null,
                    },
                    complex_repair: {
                      adapter_id: canonicalizeExecutionAdapterId(complexSeat.adapter_id),
                      model_id: complexSeat.model_id ?? null,
                      reasoning_effort: complexSeat.reasoning_effort ?? null,
                    },
                  }
                : {}),
              ...(internalMatchesSettings
                ? {
                    internal_review: {
                      adapter_id: settingsInternalAdapterId,
                      model_id: internalSeat.model_id ?? null,
                      reasoning_effort: internalSeat.reasoning_effort ?? null,
                      enabled: true,
                    },
                  }
                : {}),
            }
          : undefined);

      // R1-02: Derive full frozen external reviewer routing strictly from effective Global/Project external_reviewer_pool.
      // Respect seat `purposes` (only `card_review`-eligible seats participate in card execution),
      // preserve `seat_id`, `model_id`, `reasoning_effort`, `tags`, `priority`, and pool selection `strategy` (`priority` / `round_robin`).
      const enabledExternalSeats = (projSettings.external_reviewer_pool ?? [])
        .filter((s) => s.enabled && (s.status === 'available' || s.status === 'activated'))
        .sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100) || (a.seat_id ?? a.adapter_id).localeCompare(b.seat_id ?? b.adapter_id));
      const cardEligibleExternalSeats = enabledExternalSeats.filter(
        (s) => !Array.isArray(s.purposes) || s.purposes.length === 0 || s.purposes.includes('card_review'),
      );
      const poolStrategy = projSettings.review_pool_policy?.strategy === 'round_robin' ? 'round_robin' : 'priority';
      const tagPriorities: Record<string, number> = {};
      for (const tg of projSettings.review_pool_policy?.tags ?? []) {
        if (tg?.tag_id && typeof tg.priority === 'number' && Number.isFinite(tg.priority)) {
          tagPriorities[tg.tag_id] = Math.trunc(tg.priority);
        }
      }

      // Compute deterministic, idempotency-safe round-robin offset across runs in this project.
      let roundRobinOffset = 0;
      if (poolStrategy === 'round_robin') {
        try {
          const existingRun = handle.project_db
            .prepare('SELECT frozen_body FROM runs WHERE project_id=? AND approval_id=? LIMIT 1')
            .get(handle.project_id, approvalId) as { frozen_body?: string } | undefined;
          if (existingRun?.frozen_body) {
            const parsedExisting = JSON.parse(existingRun.frozen_body) as {
              external_review_routing?: { round_robin_offset?: number };
            };
            if (typeof parsedExisting.external_review_routing?.round_robin_offset === 'number') {
              roundRobinOffset = parsedExisting.external_review_routing.round_robin_offset;
            }
          } else {
            const row = handle.project_db
              .prepare('SELECT COUNT(*) AS cnt FROM runs WHERE project_id=?')
              .get(handle.project_id) as { cnt?: number } | undefined;
            roundRobinOffset = typeof row?.cnt === 'number' && Number.isFinite(row.cnt) ? Math.max(0, row.cnt) : 0;
          }
        } catch {
          roundRobinOffset = 0;
        }
      }

      const explicitExternalAdapter =
        typeof planSpec.external_reviewer_adapter_id === 'string' && planSpec.external_reviewer_adapter_id.trim()
          ? canonicalizeExecutionAdapterId(planSpec.external_reviewer_adapter_id)
          : null;

      // P1-2: ALWAYS derive frozen `external_review_routing` strictly from effective Global/Project settings;
      // NEVER accept caller-supplied `planSpec.external_review_routing` (which could wipe or bypass the configured pool).
      let derivedExternalRouting: FrozenExternalReviewerRouting | undefined = undefined;
      if (explicitExternalAdapter) {
        const matchedSeat = cardEligibleExternalSeats.find(
          (s) => canonicalizeExecutionAdapterId(s.adapter_id) === explicitExternalAdapter,
        );
        if (!matchedSeat) {
          throw new ProtocolError(
            'INVALID_ARGUMENT',
            `External reviewer adapter "${explicitExternalAdapter}" is not enabled for card_review in the configured external reviewer pool.`,
            'EXTERNAL_REVIEWER_NOT_IN_POOL',
          );
        }
        derivedExternalRouting = {
          strategy: 'priority',
          round_robin_offset: 0,
          seats: [
            {
              seat_id: matchedSeat.seat_id ?? matchedSeat.adapter_id,
              adapter_id: canonicalizeExecutionAdapterId(matchedSeat.adapter_id),
              model_id: matchedSeat.model_id ?? null,
              reasoning_effort: matchedSeat.reasoning_effort ?? null,
              priority: matchedSeat.priority ?? 100,
              purposes: Array.isArray(matchedSeat.purposes) ? [...matchedSeat.purposes] : ['card_review'],
              tags: Array.isArray(matchedSeat.tags) ? [...matchedSeat.tags] : [],
            },
          ],
          ...(Object.keys(tagPriorities).length > 0 ? { tag_priorities: tagPriorities } : {}),
        };
      } else if (cardEligibleExternalSeats.length > 0) {
        derivedExternalRouting = {
          strategy: poolStrategy,
          round_robin_offset: roundRobinOffset,
          seats: cardEligibleExternalSeats.map((s) => ({
            seat_id: s.seat_id ?? s.adapter_id,
            adapter_id: canonicalizeExecutionAdapterId(s.adapter_id),
            model_id: s.model_id ?? null,
            reasoning_effort: s.reasoning_effort ?? null,
            priority: s.priority ?? 100,
            purposes: Array.isArray(s.purposes) ? [...s.purposes] : ['card_review'],
            tags: Array.isArray(s.tags) ? [...s.tags] : [],
          })),
          ...(Object.keys(tagPriorities).length > 0 ? { tag_priorities: tagPriorities } : {}),
        };
      }

      const firstCardSelectedExternal = derivedExternalRouting
        ? selectExternalReviewSeatForCard({
            routing: derivedExternalRouting,
            card: planSpec.cards[0] ?? null,
            card_index: 0,
            purpose: 'card_review',
          })
        : null;
      const effectiveExternalReviewerAdapterId: string | null =
        explicitExternalAdapter ?? firstCardSelectedExternal?.adapter_id ?? null;

      const effectiveCards = planSpec.cards.map((card, cardIndex) => {
        if (!card || typeof card !== 'object') return card;
        const rawModel = typeof card.model === 'string' ? card.model.trim() : '';
        const nextModel = workerMatchesSettings && implSeat.model_id && (!rawModel || rawModel === 'default')
          ? implSeat.model_id
          : card.model;
        const cardExternalSeat = derivedExternalRouting
          ? selectExternalReviewSeatForCard({
              routing: derivedExternalRouting,
              card,
              card_index: cardIndex,
              purpose: 'card_review',
            })
          : null;
        const cardHasExternal = Boolean(cardExternalSeat || effectiveExternalReviewerAdapterId);
        const prevVp = card.verification_policy ?? {};
        return {
          ...card,
          model: nextModel,
          verification_policy: {
            ...prevVp,
            internal_independent_review_enabled: true,
            external_reviewer_configured: cardHasExternal,
            external_review_mode: cardHasExternal ? ('required' as const) : ('optional' as const),
          },
        };
      });

      const { external_review_routing: _ignoredCallerExternalRouting, ...planSpecBase } = planSpec;
      effectivePlan = {
        ...planSpecBase,
        worker_adapter_id: effectiveWorkerAdapterId,
        internal_reviewer_adapter_id: effectiveInternalReviewerAdapterId,
        external_reviewer_adapter_id: effectiveExternalReviewerAdapterId,
        cards: effectiveCards,
        ...(derivedRouting ? { role_seat_routing: derivedRouting } : {}),
        ...(derivedExternalRouting ? { external_review_routing: derivedExternalRouting } : {}),
      };
    }

    const result = await withControlPlaneWriteLockAsync(hub.getControlContext()?.control_root ?? null, async () =>
      approveAndStartPlan({
        project_db: handle.project_db,
        control_db: hub.getControlContext()?.control_db ?? null,
        project_id: handle.project_id,
        approval_id: approvalId,
        actor_ref: cred.actor.actor_ref,
        session_ref: sessionRef,
        plan: effectivePlan,
        ...(requiredLanguages ? { required_languages: requiredLanguages } : {}),
      }),
    );
    hub.notifyRunApproved();
    return result;
  });

  // 12. Live authoritative delivery run status & ledger inspection (Items 01, 02, 04).
  app.get('/api/v1/projects/:projectId/runs/:runId/status', async (request) => {
    const { projectId, runId } = request.params as { projectId: string; runId: string };
    await requireProjectPermission(hub, projectId, getCredential(request), 'plan.read');
    const handle = requireProjectHandle(hub, projectId);
    const run = handle.project_db
      .prepare(
        `SELECT r.run_id, r.project_id, r.approval_id, r.snapshot_id, r.intent, r.wait_reason, r.created_at, ri.milestone_id
         FROM runs r
         JOIN run_identities ri ON ri.run_id = r.run_id
         WHERE r.project_id=? AND r.run_id=?`,
      )
      .get(projectId, runId) as Record<string, unknown> | undefined;
    if (!run) {
      throw new ProtocolError('INVALID_ARGUMENT', `Run "${runId}" not found for project "${projectId}".`);
    }
    const steps = handle.project_db
      .prepare('SELECT node_id, dependencies, promotions, mode, lifecycle, active_attempt_id, disposition FROM steps WHERE run_id=? ORDER BY node_id ASC')
      .all(runId);
    const attempts = handle.project_db
      .prepare('SELECT attempt_id, step_id, execution_session_ref, status, created_at FROM attempts WHERE run_id=? ORDER BY created_at ASC')
      .all(runId);
    const outbox = handle.project_db
      .prepare('SELECT attempt_id, reservation_id, account_reservation_id, delivery, wait_reason, native_session_id, native_turn_id, acknowledgement, guard_evidence, updated_at FROM outbox WHERE run_id=? ORDER BY updated_at ASC')
      .all(runId);
    const reservations = handle.project_db
      .prepare('SELECT reservation_id, attempt_id, class, status, phase, settlement_body, settlement_result, blocked_reason FROM budget_reservations WHERE run_id=?')
      .all(runId);
    const verifications = handle.project_db
      .prepare('SELECT verification_id, attempt_id, candidate_digest, passed, summary, recorded_at FROM verification_receipts WHERE run_id=? ORDER BY recorded_at ASC')
      .all(runId);
    const promotions = handle.project_db
      .prepare('SELECT promotion_id, step_id, card_id, attempt_id, candidate_digest, phase, applied_paths_json, updated_at FROM promotions WHERE run_id=? ORDER BY updated_at ASC')
      .all(runId);
    const cardAcceptances = handle.project_db
      .prepare('SELECT card_id, package_id, attempt_id, candidate_digest, status, accepted_at FROM card_acceptances WHERE run_id=? ORDER BY accepted_at ASC')
      .all(runId);
    const packageIntegrations = handle.project_db
      .prepare('SELECT integration_id, package_id, status, recorded_at FROM package_integrations WHERE run_id=? ORDER BY recorded_at ASC')
      .all(runId);
    const presentations = handle.project_db
      .prepare('SELECT presentation_id, challenge_id, candidate_digest, expires_at, status, created_at, decided_at FROM acceptance_presentations WHERE run_id=? ORDER BY created_at ASC')
      .all(runId);
    const usageEntries = handle.project_db
      .prepare("SELECT entry_id, collected_attempt_id, original_digest, observation, details, observed_by, recorded_at FROM usage_entries WHERE kind='meter' ORDER BY recorded_at ASC")
      .all();
    const safeTable = (name: string): boolean =>
      Boolean(handle.project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
    const obligations = safeTable('external_effect_obligations')
      ? handle.project_db
          .prepare('SELECT obligation_id, run_id, attempt_id, step_id, target_key, effect_kind, status, evidence_json, created_at, resolved_at FROM external_effect_obligations WHERE run_id=? ORDER BY created_at ASC')
          .all(runId)
      : [];
    const reviewOutbox = safeTable('review_outbox')
      ? handle.project_db
          .prepare('SELECT review_id, card_id, step_id, stage, implementer_attempt_id, reviewer_adapter_id, reviewer_session_ref, candidate_digest, reservation_id, account_reservation_id, delivery, updated_at FROM review_outbox WHERE run_id=? ORDER BY updated_at ASC')
          .all(runId)
      : [];
    const reviewReceipts = safeTable('review_receipts')
      ? handle.project_db
          .prepare('SELECT review_id, card_id, step_id, implementer_attempt_id, implementer_session_ref, candidate_digest, stage, reviewer_adapter_id, reviewer_session_ref, outcome, summary, recorded_at FROM review_receipts WHERE run_id=? ORDER BY recorded_at ASC')
          .all(runId)
      : [];
    return {
      run,
      steps,
      attempts,
      outbox,
      budget_reservations: reservations,
      verification_receipts: verifications,
      promotions,
      card_acceptances: cardAcceptances,
      package_integrations: packageIntegrations,
      acceptance_presentations: presentations,
      usage_entries: usageEntries,
      external_effect_obligations: obligations,
      review_outbox: reviewOutbox,
      review_receipts: reviewReceipts,
      capability_reports: hub.getCapabilityReports(),
    };
  });

  // 13. External-effect obligations read-back & authorized resolution (Track C / old 07).
  app.get('/api/v1/projects/:projectId/obligations', async (request) => {
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(hub, projectId, getCredential(request), 'plan.read');
    const handle = requireProjectHandle(hub, projectId);
    const hasTable = Boolean(
      handle.project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='external_effect_obligations'").get(),
    );
    if (!hasTable) return { project_id: handle.project_id, obligations: [] };
    const query = request.query as { run_id?: string; status?: string };
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (query.run_id?.trim()) {
      clauses.push('run_id=?');
      params.push(query.run_id.trim());
    }
    if (query.status?.trim()) {
      clauses.push('status=?');
      params.push(query.status.trim());
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const obligations = handle.project_db
      .prepare(`SELECT obligation_id, run_id, attempt_id, step_id, target_key, effect_kind, status, evidence_json, created_at, resolved_at FROM external_effect_obligations ${where} ORDER BY created_at ASC`)
      .all(...params);
    return { project_id: handle.project_id, obligations };
  });

  app.post('/api/v1/projects/:projectId/obligations/:obligationId/resolve', async (request) => {
    const { projectId, obligationId } = request.params as { projectId: string; obligationId: string };
    const cred = await requireProjectPermission(hub, projectId, getCredential(request), 'owner.decision');
    if (cred.actor_kind !== 'browser' && cred.actor_kind !== 'control') {
      throw new ProtocolError('FORBIDDEN', 'Human browser or control session is required to resolve external effect obligations.');
    }
    if (hub.serviceStatus?.().desired_service === 'stopped') {
      throw new ProtocolError('MAINTENANCE_ACTIVE', 'Service stopped.');
    }
    const handle = requireProjectHandle(hub, projectId);
    const body = request.body as {
      resolution?: 'verified_applied' | 'verified_absent' | 'resolved_manual';
      evidence?: Record<string, unknown>;
    } | null;
    if (
      !body ||
      (body.resolution !== 'verified_applied' && body.resolution !== 'verified_absent' && body.resolution !== 'resolved_manual')
    ) {
      throw new ProtocolError('INVALID_ARGUMENT', 'resolution must be verified_applied, verified_absent, or resolved_manual.');
    }
    const resolution = body.resolution;
    const rawEvidence = body.evidence && typeof body.evidence === 'object' ? body.evidence : {};
    const resolved = await withControlPlaneWriteLockAsync(hub.getControlContext()?.control_root ?? null, async () =>
      resolveExternalEffectObligation({
        project_db: handle.project_db,
        obligation_id: obligationId,
        resolution,
        evidence: {
          ...rawEvidence,
          resolved_by_actor_ref: cred.actor.actor_ref,
          resolved_at: new Date().toISOString(),
        },
      }),
    );
    hub.notifyRunApproved();
    return { project_id: handle.project_id, obligation: resolved };
  });

  app.get('/api/v1/capabilities/readiness', async (request) => {
    requireAuthenticated(getCredential(request));
    return { capability_reports: hub.getCapabilityReports() };
  });

  app.post('/api/v1/settings/probe-adapters', async (request) => {
    requireHumanOwnerActor(getCredential(request), 'settings.read');
    const body = (request.body ?? {}) as { adapter_id?: unknown } | null;
    if (body !== null && (typeof body !== 'object' || Array.isArray(body))) {
      throw new ProtocolError('INVALID_ARGUMENT', 'Request body must be a JSON object.');
    }
    let adapterId: string | undefined;
    if (body && body.adapter_id !== undefined && body.adapter_id !== null && body.adapter_id !== '') {
      if (typeof body.adapter_id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(body.adapter_id.trim())) {
        throw new ProtocolError('INVALID_ARGUMENT', 'adapter_id must be a valid adapter slug.');
      }
      adapterId = body.adapter_id.trim();
    }
    const capability_reports = await hub.probeAdapters(adapterId, { forceCatalogRefresh: true });
    return {
      capability_reports,
      adapter_catalog: hub.readAdapterCatalog(),
      probed_at: new Date().toISOString(),
    };
  });

  // 14. Authorized, metered CLI behavioral qualification entry (Track B / old 02).
  //     Idempotent by `(project_id, approval_id)` + canonical `request_digest`:
  //     - Retrying the same `approval_id` with identical payload returns the original `qualification_run_id`,
  //       original receipt, and original ledger charges with ZERO duplicate metered calls!
  //     - Retrying the same `approval_id` with a different payload rejects with `IDEMPOTENCY_CONFLICT` (0 calls).
  //     - Explicit re-verification uses a new distinct `approval_id`.
  const inFlightQualifications = new Map<string, { request_digest: string; promise: Promise<Record<string, unknown>> }>();
  app.post('/api/v1/projects/:projectId/capabilities/qualify-codex', async (request) => {
    const { projectId } = request.params as { projectId: string };
    const cred = await requireProjectPermission(hub, projectId, getCredential(request), 'owner.decision');
    if (cred.actor_kind !== 'browser' && cred.actor_kind !== 'control') {
      throw new ProtocolError('FORBIDDEN', 'Human browser or control session is required to authorize CLI qualification.');
    }
    if (hub.serviceStatus?.().desired_service === 'stopped') {
      throw new ProtocolError('MAINTENANCE_ACTIVE', 'Service stopped.');
    }
    const handle = requireProjectHandle(hub, projectId);
    const ctrlCtx = hub.getControlContext();
    if (!ctrlCtx) {
      throw new ProtocolError('PROJECT_UNAVAILABLE', 'Control context unavailable for qualification.');
    }
    const body = (request.body ?? {}) as {
      executable?: string;
      model?: string;
      timeout_ms?: number;
      approval_id?: string;
      operation_id?: string;
    };
    const headerIdemKey = request.headers['idempotency-key'];
    const callerApprovalId =
      (typeof body.approval_id === 'string' && body.approval_id.trim()) ||
      (typeof body.operation_id === 'string' && body.operation_id.trim()) ||
      (typeof headerIdemKey === 'string' && headerIdemKey.trim()) ||
      '';
    if (!callerApprovalId) {
      throw new ProtocolError(
        'INVALID_ARGUMENT',
        'Explicit approval_id (or operation_id / Idempotency-Key header) is required before metered qualification.',
      );
    }

    const executable = resolveCodexExecutable(typeof body.executable === 'string' ? body.executable : undefined);
    await withControlPlaneWriteLockAsync(ctrlCtx.control_root, async () => {
      ensureAutonomousDeliverySchema(handle.project_db, ctrlCtx.control_db);

      handle.project_db.exec(`
        CREATE TABLE IF NOT EXISTS qualification_operations (
          project_id TEXT NOT NULL,
          approval_id TEXT NOT NULL,
          request_digest TEXT NOT NULL,
          qualification_run_id TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('running','completed','failed')),
          response_json TEXT,
          owner_instance_id TEXT,
          owner_pid INTEGER,
          owner_process_identity_json TEXT,
          heartbeat_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY(project_id, approval_id)
        );
      `);
      const qualCols = handle.project_db.prepare('PRAGMA table_info(qualification_operations)').all() as Array<{ name: string }>;
      if (!qualCols.some((c) => c.name === 'owner_instance_id')) {
        handle.project_db.exec('ALTER TABLE qualification_operations ADD COLUMN owner_instance_id TEXT');
      }
      if (!qualCols.some((c) => c.name === 'owner_pid')) {
        handle.project_db.exec('ALTER TABLE qualification_operations ADD COLUMN owner_pid INTEGER');
      }
      if (!qualCols.some((c) => c.name === 'owner_process_identity_json')) {
        handle.project_db.exec('ALTER TABLE qualification_operations ADD COLUMN owner_process_identity_json TEXT');
      }
      if (!qualCols.some((c) => c.name === 'heartbeat_at')) {
        handle.project_db.exec('ALTER TABLE qualification_operations ADD COLUMN heartbeat_at TEXT');
      }
    });

    const qualApprovalId = callerApprovalId;
    const normalizedModel = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : 'default';
    const normalizedTimeout = typeof body.timeout_ms === 'number' && Number.isFinite(body.timeout_ms) ? body.timeout_ms : null;
    const requestDigest = canonicalDigest({
      executable,
      model: normalizedModel,
      timeout_ms: normalizedTimeout,
    });
    const inFlightKey = `${handle.project_id}:${qualApprovalId}`;

    // Coalesce concurrent retries of the exact same in-flight `(project_id, approval_id)`!
    const activeInFlight = inFlightQualifications.get(inFlightKey);
    if (activeInFlight) {
      if (activeInFlight.request_digest !== requestDigest) {
        throw new ProtocolError(
          'IDEMPOTENCY_CONFLICT',
          `approval_id "${qualApprovalId}" is already bound to a different qualification request.`,
        );
      }
      const res = await activeInFlight.promise;
      return { ...res, replayed: true };
    }

    const qualRunId = randomUUID();
    const qualSnapId = randomUUID();
    const qualScopeId = handle.project_id;
    const now = new Date().toISOString();

    const ownerBirth = inspectProcessBirth(process.pid, ctrlCtx.control_root).identity;
    const ownerBirthJson = ownerBirth ? JSON.stringify(ownerBirth) : null;

    // Reconcile any previously crashed/restarted `status='running'` qualification operations TWO-PHASE:
    // CLI capability probes execute OUTSIDE the write lock; Phase 2 re-verifies identity under FIFO lock!
    await reconcileQualificationOperationsAsync({
      project_db: handle.project_db,
      control_db: ctrlCtx.control_db,
      control_root: ctrlCtx.control_root,
      current_instance_id: ctrlCtx.instance_id ?? null,
      active_keys: new Set(inFlightQualifications.keys()),
    });

    // Atomically check/claim durable idempotency under the shared FIFO control-plane write lock!
    const existingOp = await withControlPlaneWriteLockAsync(ctrlCtx.control_root, async () => {
      return atomic(handle.project_db, () => {
        const existing = handle.project_db
          .prepare(
            'SELECT request_digest, qualification_run_id, status, response_json FROM qualification_operations WHERE project_id=? AND approval_id=?',
          )
          .get(handle.project_id, qualApprovalId) as
          | { request_digest: string; qualification_run_id: string; status: string; response_json: string | null }
          | undefined;
        if (existing) return existing;

        handle.project_db
          .prepare(
            `INSERT INTO qualification_operations(
               project_id, approval_id, request_digest, qualification_run_id, status, response_json,
               owner_instance_id, owner_pid, owner_process_identity_json, heartbeat_at, created_at, updated_at)
             VALUES(?,?,?,?,'running',NULL,?,?,?,?,?,?)`,
          )
          .run(
            handle.project_id,
            qualApprovalId,
            requestDigest,
            qualRunId,
            ctrlCtx.instance_id ?? null,
            process.pid,
            ownerBirthJson,
            now,
            now,
            now,
          );
        handle.project_db
          .prepare('INSERT OR IGNORE INTO run_identities(run_id, project_id, milestone_id, provenance) VALUES(?,?,?,?)')
          .run(qualRunId, handle.project_id, 'CLI-QUALIFICATION', JSON.stringify({ kind: 'cli_qualification', actor_ref: cred.actor.actor_ref }));
        handle.project_db
          .prepare('INSERT OR IGNORE INTO binding_identities(run_id, generation, control_session_ref, provenance) VALUES(?,1,?,?)')
          .run(qualRunId, cred.actor.control_session_ref ?? cred.actor.actor_ref, '{}');
        handle.project_db
          .prepare(
            `INSERT INTO runs(run_id, project_id, snapshot_id, approval_id, resource_scope_id, maintenance_epoch, intent, wait_reason, frozen_body, created_at)
             VALUES(?,?,?,?,?,1,'running',NULL,?,?)`,
          )
          .run(
            qualRunId,
            handle.project_id,
            qualSnapId,
            qualApprovalId,
            qualScopeId,
            JSON.stringify({ kind: 'cli_qualification_v1', executable, model: normalizedModel, request_digest: requestDigest, actor_ref: cred.actor.actor_ref, approved_at: now }),
            now,
          );
        return null;
      });
    });

    if (existingOp) {
      if (existingOp.request_digest !== requestDigest) {
        throw new ProtocolError(
          'IDEMPOTENCY_CONFLICT',
          `approval_id "${qualApprovalId}" is already bound to a different qualification request.`,
        );
      }
      if ((existingOp.status === 'completed' || existingOp.status === 'failed') && existingOp.response_json) {
        const parsed = JSON.parse(existingOp.response_json) as Record<string, unknown>;
        return { ...parsed, replayed: true };
      }
      throw new ProtocolError(
        'CONFLICT',
        `Qualification approval_id "${qualApprovalId}" (run ${existingOp.qualification_run_id}) is already ${existingOp.status}; use a new approval_id to explicitly re-verify.`,
      );
    }

    const executeQualification = (async (): Promise<Record<string, unknown>> => {
      const attemptByRes = new Map<string, { attemptId: string; sessionRef: string; stepLabel: string }>();
      const hasCtrlAcct = Boolean(
        ctrlCtx.control_db &&
          ctrlCtx.control_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='account_reservations'").get(),
      );

      try {
        const qualOut = await qualifyCodexExecutable({
          executable,
          qualification_root: ctrlCtx.control_root,
          qualification_run_id: qualRunId,
          approval_id: qualApprovalId,
          ...(typeof process.env.CODEX_HOME === 'string' && process.env.CODEX_HOME ? { codex_home: process.env.CODEX_HOME } : {}),
          ...(normalizedModel !== 'default' ? { model: normalizedModel } : {}),
          ...(normalizedTimeout !== null ? { timeout_ms: normalizedTimeout } : {}),
          meter: {
            async admitCall(req) {
              return await withControlPlaneWriteLockAsync(ctrlCtx.control_root, async () => {
                const attemptId = randomUUID();
                const sessionRef = randomUUID();
                const reservationId = randomUUID();
                const accountReservationId = hasCtrlAcct ? randomUUID() : null;
                const opId = `qual:${qualRunId}:${attemptId}`;
                const ts = new Date().toISOString();
                const reqBody = JSON.stringify({
                  kind: 'cli_qualification',
                  step_label: req.step_label,
                  executable_path: req.executable_path,
                  executable_sha256: req.executable_sha256,
                  observed_version: req.observed_version,
                });
                const admBody = JSON.stringify({ admitted_at: ts, role: 'cli_qualification', owner_instance_id: ctrlCtx.instance_id ?? null });
                const appBody = JSON.stringify({ approval_id: qualApprovalId });
                const holdBody = JSON.stringify({ units: 1, held_at: ts });
                const capBasis = JSON.stringify({ account_group_id: 'default-local', observed_at: ts });
                const amounts = JSON.stringify([{ metric: 'qualification_call', amount: 1 }]);
                const resRecs = JSON.stringify([{ scope: qualScopeId, group: 'default-local' }]);

                atomic(handle.project_db, () => {
                  handle.project_db
                    .prepare('INSERT OR IGNORE INTO attempt_identities(attempt_id, run_id, logical_step_key, provenance) VALUES(?,?,?,?)')
                    .run(attemptId, qualRunId, `qual:${req.step_label}`, reqBody);
                  handle.project_db
                    .prepare(
                      `INSERT OR IGNORE INTO execution_sessions(
                         execution_session_ref, run_id, worker_route_id, execution_environment_id,
                         launch_binding_generation, native_session_id, native_thread_id, native_turn_id,
                         native_request_id, status, evidence)
                       VALUES(?,?,?,'local',1,NULL,NULL,NULL,NULL,'active',?)`,
                    )
                    .run(sessionRef, qualRunId, 'codex-cli', JSON.stringify([{ step_label: req.step_label }]));
                  handle.project_db
                    .prepare('INSERT OR IGNORE INTO execution_session_attempts(execution_session_ref, run_id, attempt_id, logical_step_key, provenance) VALUES(?,?,?,?,?)')
                    .run(sessionRef, qualRunId, attemptId, `qual:${req.step_label}`, reqBody);
                  handle.project_db
                    .prepare(
                      `INSERT INTO budget_reservations(
                         reservation_id, operation_id, project_id, run_id, attempt_id,
                         account_group_id, resource_scope_id, class, evidence_ref,
                         capacity_basis, request_body, admission_body, approval, hold,
                         amounts, resource_records, status, phase, receipt_id,
                         settlement_body, settlement_result, blocked_reason)
                       VALUES(?,?,?,?,?,?,?,'overhead',?,?,?,?,?,?,?,?,'held','confirmed',NULL,NULL,NULL,NULL)`,
                    )
                    .run(
                      reservationId, opId, handle.project_id, qualRunId, attemptId,
                      'default-local', qualScopeId, `qual-res:${reservationId}`,
                      capBasis, reqBody, admBody, appBody, holdBody, amounts, resRecs,
                    );
                });

                if (accountReservationId && ctrlCtx.control_db) {
                  try {
                    atomic(ctrlCtx.control_db, () => {
                      ctrlCtx.control_db!
                        .prepare(
                          `INSERT INTO account_reservations(
                             reservation_id, operation_id, project_id, run_id, attempt_id,
                             account_group_id, resource_scope_id, class, evidence_ref,
                             capacity_basis, request_body, admission_body, approval, hold,
                             amounts, resource_records, status, phase, receipt_id,
                             settlement_body, settlement_result, blocked_reason)
                           VALUES(?,?,?,?,?,?,?,'overhead',?,?,?,?,?,?,?,?,'held','confirmed',NULL,NULL,NULL,NULL)`,
                        )
                        .run(
                          accountReservationId, opId, handle.project_id, qualRunId, attemptId,
                          'default-local', qualScopeId, `qual-res:${reservationId}`,
                          capBasis, reqBody, admBody, appBody, holdBody, amounts, resRecs,
                        );
                    });
                  } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    atomic(handle.project_db, () => {
                      handle.project_db
                        .prepare("UPDATE budget_reservations SET status='released', blocked_reason=? WHERE reservation_id=? AND status='held'")
                        .run(`account_reservation_failed:${msg}`, reservationId);
                    });
                    return { ok: false, reason: `account_reservation_failed:${msg}` };
                  }
                }

                attemptByRes.set(reservationId, { attemptId, sessionRef, stepLabel: req.step_label });
                return { ok: true, reservation_id: reservationId, account_reservation_id: accountReservationId };
              });
            },
            async settleCall(res) {
              const meta = attemptByRes.get(res.reservation_id);
              if (!meta) return;
              await settleAttemptLedgerAsync({
                project_db: handle.project_db,
                control_db: ctrlCtx.control_db,
                control_root: ctrlCtx.control_root,
                project_id: handle.project_id,
                run_id: qualRunId,
                step_id: `qual:${meta.stepLabel}`,
                attempt_id: meta.attemptId,
                session_ref: meta.sessionRef,
                adapter_id: 'codex-cli',
                model: normalizedModel,
                worker_status: res.status,
                duration_ms: 0,
                native_session_id: null,
                native_turn_id: meta.attemptId,
                usage: res.usage,
                exit_code: res.status === 'completed' ? 0 : 1,
              });
            },
          },
        });

        const payload: Record<string, unknown> = {
          qualification_run_id: qualRunId,
          approval_id: qualApprovalId,
          metered_calls: qualOut.metered_calls,
          receipt_path: qualOut.receipt_path,
          receipt: qualOut.receipt,
          probe: qualOut.probe,
          replayed: false,
        };
        const finishedAt = new Date().toISOString();
        await withControlPlaneWriteLockAsync(ctrlCtx.control_root, async () => {
          atomic(handle.project_db, () => {
            handle.project_db
              .prepare("UPDATE qualification_operations SET status='completed', response_json=?, updated_at=? WHERE project_id=? AND approval_id=?")
              .run(JSON.stringify(payload), finishedAt, handle.project_id, qualApprovalId);
            handle.project_db
              .prepare("UPDATE runs SET intent='completed' WHERE run_id=?")
              .run(qualRunId);
          });
        });
        hub.notifyRunApproved();
        try {
          await hub.probeAdapters('codex-cli');
        } catch {
          // Non-fatal: receipt is persisted; subsequent probe refreshes readiness cache.
        }
        return payload;
      } catch (err) {
        const failedAt = new Date().toISOString();
        await withControlPlaneWriteLockAsync(ctrlCtx.control_root, async () => {
          atomic(handle.project_db, () => {
            handle.project_db
              .prepare("UPDATE budget_reservations SET status='released', blocked_reason='qualification_failed' WHERE run_id=? AND status='held'")
              .run(qualRunId);
            handle.project_db
              .prepare("UPDATE qualification_operations SET status='failed', updated_at=? WHERE project_id=? AND approval_id=?")
              .run(failedAt, handle.project_id, qualApprovalId);
            handle.project_db
              .prepare("UPDATE runs SET intent='terminated', wait_reason='qualification_failed' WHERE run_id=?")
              .run(qualRunId);
          });
          if (hasCtrlAcct && ctrlCtx.control_db) {
            atomic(ctrlCtx.control_db, () => {
              ctrlCtx.control_db!
                .prepare("UPDATE account_reservations SET status='released', blocked_reason='qualification_failed' WHERE run_id=? AND status='held'")
                .run(qualRunId);
            });
          }
        });
        throw err;
      } finally {
        inFlightQualifications.delete(inFlightKey);
      }
    })();

    inFlightQualifications.set(inFlightKey, { request_digest: requestDigest, promise: executeQualification });
    return await executeQualification;
  });

  mountAgyQualificationRoute(app, hub, getCredential);
}
