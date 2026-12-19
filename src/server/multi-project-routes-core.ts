import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { HttpApp, HttpRequest } from './http-compat.ts';
import {
  decideCandidateReverification,
  evaluateAcceptance,
  recordTrustedAcceptanceDecision,
  refreshExpiredPresentationsIfNeeded,
} from '../application/acceptance.ts';
import { appendProjectDomainEvent } from '../application/autonomous-runner.ts';
import {
  listBoundedEvents,
  readBoundedArtifactExcerpt,
} from '../application/bounded-views.ts';
import {
  buildMilestoneCloseout,
  readCloseoutSnapshotByDigest,
} from '../application/closeout.ts';
import { issueControlDecisionReceipt } from '../application/control.ts';
import { decideRevisionProposal } from '../application/fault-governance.ts';
import { buildProjectOverview } from '../application/progress.ts';
import {
  DEFAULT_REVIEW_POOL_POLICY,
  HOST_SEAT_PRESETS,
  MACHINE_ONLY_SETTING_KEYS,
  normalizeReviewDefaultValue,
  PROJECT_OVERRIDABLE_SETTING_KEYS,
  RECOMMENDED_REVIEW_TAGS,
  validateExternalReviewerPool,
  validateInternalReviewSeat,
  validateReviewPoolPolicy,
  validateRoleSeatMatrix,
} from '../application/runtime-settings.ts';
import { withControlPlaneWriteLockAsync } from '../application/write-coordinator.ts';
import enCatalog from '../locales/en.json' with { type: 'json' };
import zhCatalog from '../locales/zh-CN.json' with { type: 'json' };
import type { Locale } from '../locales/messages.ts';
import { canonicalDigest } from '../protocol/canonical-json.ts';
import { ProtocolError } from '../protocol/errors.ts';
import {
  extractBearerToken,
  extractRequestSessionDescriptor,
  UI_SESSION_COOKIE_NAME,
  type Credential,
} from './auth.ts';
import {
  BROWSER_SESSION_TTL_SECONDS,
  DELEGABLE_UI_SCOPES,
  parseLocaleParam,
  requireAuthenticated,
  requireHumanOwnerActor,
  requireProjectHandle,
  requireProjectPermission,
  type ManagedProjectHandle,
  type MultiProjectHub,
} from './multi-project-hub.ts';
import {
  buildPlanNodeDetails,
  buildRuntimeTelemetry,
  publishAtomicPlanBilingualBundle,
} from './ui-projections.ts';

export function mountMultiProjectCoreRoutes(
  app: HttpApp,
  hub: MultiProjectHub,
  getCredential: (request: HttpRequest) => Credential | undefined,
  isControlTokenActive?: (token: string) => boolean | Promise<boolean>,
): void {

  app.post('/api/v1/ui/session/pair', async (request, reply) => {
    const secFetchSite = request.headers['sec-fetch-site'];
    if (secFetchSite === 'cross-site') {
      throw new ProtocolError('FORBIDDEN', 'Cross-site pairing request denied.');
    }
    const origin = request.headers.origin;
    if (hub.allowed_origin && origin !== undefined && origin !== hub.allowed_origin) {
      throw new ProtocolError('FORBIDDEN', 'Pairing origin mismatch.');
    }
    const body = request.body as {
      pairing_code?: unknown;
      include_project_bindings?: unknown;
      session_mode?: unknown;
    } | null;
    if (!body || typeof body.pairing_code !== 'string' || !body.pairing_code.trim()) {
      throw new ProtocolError('INVALID_ARGUMENT', 'pairing_code is required.');
    }
    if (body.session_mode !== undefined && body.session_mode !== 'cookie' && body.session_mode !== 'bearer') {
      throw new ProtocolError('INVALID_ARGUMENT', 'session_mode must be "cookie" or "bearer".');
    }
    const sessionMode: 'cookie' | 'bearer' = body.session_mode === 'cookie' ? 'cookie' : 'bearer';
    if (sessionMode === 'cookie' && hub.allowed_origin) {
      if (origin !== hub.allowed_origin) {
        throw new ProtocolError('FORBIDDEN', 'Cookie pairing requires exact allowed Origin header.');
      }
      const host = request.headers.host;
      let expectedHost: string | null = null;
      try { expectedHost = new URL(hub.allowed_origin).host; } catch { expectedHost = null; }
      if (!host || !expectedHost || host.toLowerCase() !== expectedHost.toLowerCase()) {
        throw new ProtocolError('FORBIDDEN', 'Cookie pairing Host mismatch.');
      }
    }
    const issued = await hub.consumePairingCode(body.pairing_code.trim(), sessionMode);
    if (!issued) {
      throw new ProtocolError('FORBIDDEN', 'Pairing code is invalid, expired, or already used.');
    }
    const bindings = body.include_project_bindings === true
      ? {
          project_bindings: issued.project_ids.flatMap((id) => {
            const project = hub.getProject(id);
            return project?.project_root ? [{ project_id: id, canonical_root: project.project_root }] : [];
          }),
        }
      : {};
    if (issued.session_mode === 'cookie') {
      reply.header(
        'set-cookie',
        `${UI_SESSION_COOKIE_NAME}=${encodeURIComponent(issued.cookie_token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${BROWSER_SESSION_TTL_SECONDS}`,
      );
      return {
        session_mode: 'cookie' as const,
        origin_key: issued.origin_key,
        csrf_token: issued.csrf_token,
        expires_at: issued.expires_at,
        absolute_expires_at: issued.absolute_expires_at,
        active_sessions: hub.countActivePairedSessions(),
        ui_locale: hub.getLocale(),
        ...bindings,
      };
    }
    return {
      session_mode: 'bearer' as const,
      bearer_token: issued.bearer_token,
      csrf_token: issued.csrf_token,
      expires_at: issued.expires_at,
      absolute_expires_at: issued.absolute_expires_at,
      active_sessions: hub.countActivePairedSessions(),
      ui_locale: hub.getLocale(),
      ...bindings,
    };
  });

  app.get('/api/v1/ui/session/current', async (request) => {
    const cred = requireAuthenticated(getCredential(request));
    if (cred.actor_kind !== 'browser') {
      throw new ProtocolError('FORBIDDEN', 'Browser session is required.');
    }
    const desc = extractRequestSessionDescriptor(request);
    const meta = desc ? hub.getPairedSessionMeta(desc) : null;
    return {
      authenticated: true,
      csrf_token: cred.csrf_token ?? null,
      ui_locale: hub.getLocale(),
      active_sessions: hub.countActivePairedSessions(),
      ...(meta
        ? {
            session_id: meta.session_id,
            created_at: meta.created_at,
            expires_at: meta.expires_at,
            absolute_expires_at: meta.absolute_expires_at,
          }
        : {}),
    };
  });

  app.post('/api/v1/ui/session/logout', async (request, reply) => {
    const cred = requireAuthenticated(getCredential(request));
    if (cred.actor_kind !== 'browser') {
      throw new ProtocolError('FORBIDDEN', 'Browser session is required to log out.');
    }
    const body = (request.body as { all?: unknown } | null) ?? {};
    const revokeAll = body.all === true;
    let revokedCount = 0;
    let revokedPairingTickets = 0;
    if (revokeAll) {
      const res = hub.revokeAllPairedSessions();
      revokedCount = res.revoked_sessions;
      revokedPairingTickets = res.revoked_pairing_tickets;
    } else {
      const desc = extractRequestSessionDescriptor(request);
      if (desc && hub.revokePairedSession(desc)) revokedCount = 1;
    }
    reply.header(
      'set-cookie',
      `${UI_SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
    );
    return {
      ok: true,
      scope: revokeAll ? 'all' : 'current',
      revoked_count: revokedCount,
      revoked_pairing_tickets: revokedPairingTickets,
      remaining_sessions: hub.countActivePairedSessions(),
    };
  });

  // 0b. Authenticated host/control action to issue a single-use browser pairing code strictly within
  //     the issuer's OWN held & delegable scopes AND actual per-project authorization!
  app.post('/api/v1/host/ui-pairing-code', async (request) => {
    const cred = requireAuthenticated(getCredential(request));
    if (cred.actor_kind !== 'control') {
      throw new ProtocolError('FORBIDDEN', 'Authenticated control session is required to issue browser pairing codes.');
    }
    const body = (request.body as { scopes?: unknown; project_ids?: unknown } | null) ?? {};
    const issuerHeld = cred.scopes.filter(
      (s) => cred.actor.permissions.includes(s) && DELEGABLE_UI_SCOPES.has(s),
    );
    const explicitScopes = Array.isArray(body.scopes);
    let requestedScopes: string[];
    if (explicitScopes) {
      const requested = (body.scopes as unknown[]).filter((s): s is string => typeof s === 'string');
      if (requested.length === 0 || requested.some((s) => !issuerHeld.includes(s))) {
        throw new ProtocolError('FORBIDDEN', 'Requested browser pairing scopes exceed issuer delegable permissions.');
      }
      requestedScopes = [...new Set(requested)];
    } else {
      requestedScopes = [...new Set(issuerHeld)];
    }
    if (requestedScopes.length === 0) {
      throw new ProtocolError('FORBIDDEN', 'Control session holds no delegable UI permissions.');
    }

    const GLOBAL_ONLY_SCOPES = new Set(['settings.read', 'settings.update']);
    const projectScopesMap: Record<string, string[]> = {};
    let authorizedProjectIds: string[] | null = null;
    let effectiveProjectScopes: Record<string, string[]> | undefined;

    if (body.project_ids !== undefined) {
      if (!Array.isArray(body.project_ids)) {
        throw new ProtocolError('INVALID_ARGUMENT', 'project_ids must be a non-empty array of project IDs.');
      }
      const requestedProjects = [...new Set(body.project_ids.filter((p): p is string => typeof p === 'string' && p.trim().length > 0))];
      if (requestedProjects.length === 0 || requestedProjects.length !== body.project_ids.length) {
        throw new ProtocolError('INVALID_ARGUMENT', 'project_ids must contain non-empty project IDs.');
      }
      for (const pid of requestedProjects) {
        const allowedForProject: string[] = [];
        for (const perm of requestedScopes) {
          if (await hub.authorize(pid, cred, perm)) {
            allowedForProject.push(perm);
          }
        }
        if (allowedForProject.length === 0 || (explicitScopes && allowedForProject.length < requestedScopes.length)) {
          throw new ProtocolError('FORBIDDEN', `Issuer is not authorized to delegate access to project "${pid}".`);
        }
        projectScopesMap[pid] = allowedForProject;
      }
      authorizedProjectIds = requestedProjects;
      effectiveProjectScopes = projectScopesMap;
    } else {
      // Omitting `project_ids` MUST NEVER widen a project-scoped issuer to unauthorized projects!
      // Enumerate all candidate projects (strictly bounded by issuer's own authorized_project_ids if set,
      // otherwise all registered projects) and compute exact per-project delegable permissions.
      const registeredIds = hub.listProjects().map((p) => p.project_id);
      const candidateProjects = Array.isArray(cred.authorized_project_ids)
        ? [...new Set(cred.authorized_project_ids)]
        : registeredIds;
      for (const pid of candidateProjects) {
        const allowedForProject: string[] = [];
        for (const perm of requestedScopes) {
          if (await hub.authorize(pid, cred, perm)) {
            allowedForProject.push(perm);
          }
        }
        if (allowedForProject.length > 0) {
          projectScopesMap[pid] = allowedForProject;
        }
      }
      if (Array.isArray(cred.authorized_project_ids) || registeredIds.length > 0) {
        authorizedProjectIds = Object.keys(projectScopesMap);
        effectiveProjectScopes = projectScopesMap;
        const hasGlobalSettingsPerm = requestedScopes.some((s) => GLOBAL_ONLY_SCOPES.has(s));
        if (authorizedProjectIds.length === 0 && !hasGlobalSettingsPerm) {
          throw new ProtocolError('FORBIDDEN', 'Issuer is not authorized for any registered project.');
        }
      }
    }

    const browserPerms = effectiveProjectScopes
      ? [
          ...new Set([
            ...requestedScopes.filter((s) => GLOBAL_ONLY_SCOPES.has(s)),
            ...Object.values(effectiveProjectScopes).flat(),
          ]),
        ]
      : requestedScopes;
    if (browserPerms.length === 0) {
      throw new ProtocolError('FORBIDDEN', 'No delegable permissions remain after project authorization checks.');
    }

    const host = request.headers.host;
    let derivedOrigin = 'http://127.0.0.1';
    if (host) {
      try { derivedOrigin = new URL(`http://${host}`).origin; } catch { derivedOrigin = `http://${host}`; }
    }
    const origin = hub.allowed_origin ?? derivedOrigin;
    const browserToken = `mf-ui-${randomUUID()}-${randomUUID()}`;
    const csrfToken = `mf-csrf-${randomUUID()}`;
    const rawControlToken = extractBearerToken(request);
    const issuerTokenSha256 = rawControlToken
      ? createHash('sha256').update(rawControlToken, 'utf8').digest('hex')
      : null;
    const issued = hub.issuePairingCode({
      bearer_token: browserToken,
      csrf_token: csrfToken,
      authorized_project_ids: authorizedProjectIds,
      issuer_token_sha256: issuerTokenSha256,
      ...(rawControlToken && isControlTokenActive
        ? { verify_issuer_live: () => isControlTokenActive(rawControlToken) }
        : {}),
      credential: {
        actor_kind: 'browser',
        scopes: browserPerms,
        csrf_token: csrfToken,
        allowed_origin: origin,
        ...(authorizedProjectIds !== null ? { authorized_project_ids: authorizedProjectIds } : {}),
        ...(effectiveProjectScopes ? { project_scopes: effectiveProjectScopes } : {}),
        actor: {
          ...cred.actor,
          execution_session_ref: null,
          permissions: browserPerms,
        },
      },
    });
    return {
      pairing_code: issued.pairing_code,
      expires_at: issued.expires_at,
      delegated_scopes: browserPerms,
      authorized_project_ids: authorizedProjectIds,
      ...(effectiveProjectScopes ? { project_scopes: effectiveProjectScopes } : {}),
      url: `${origin}/#pair=${encodeURIComponent(issued.pairing_code)}`,
    };
  });

  const maybeRefreshExpiredPresentations = async (handle: ManagedProjectHandle, runId?: string | null) => {
    if (!handle.project_root || !existsSync(handle.project_root)) return [];
    if (hub.serviceStatus?.().desired_service === 'stopped') return [];
    try {
      return await withControlPlaneWriteLockAsync(hub.getControlContext()?.control_root ?? null, async () => {
        const renewals = refreshExpiredPresentationsIfNeeded({
          project_db: handle.project_db,
          project_id: handle.project_id,
          formal_root: handle.project_root,
          ...(runId ? { run_id: runId } : {}),
        });
        for (const r of renewals) {
          if (r.renewed_presentation) {
            appendProjectDomainEvent(handle.project_db, handle.project_id, 'acceptance_presentation_renewed', {
              run_id: r.run_id,
              milestone_id: r.milestone_id,
              expired_presentation_id: r.expired_presentation_id,
              expired_challenge_id: r.expired_challenge_id,
              presentation_id: r.renewed_presentation.presentation_id,
              challenge_id: r.renewed_presentation.challenge_id,
              candidate_digest: r.renewed_presentation.candidate_digest,
              expires_at: r.renewed_presentation.expires_at,
              trigger: 'web_ui_refresh',
            });
          } else if (r.requires_reverification) {
            appendProjectDomainEvent(handle.project_db, handle.project_id, 'acceptance_candidate_reverification_required', {
              run_id: r.run_id,
              milestone_id: r.milestone_id,
              expired_presentation_id: r.expired_presentation_id,
              expired_challenge_id: r.expired_challenge_id,
              reason: r.error ?? 'candidate_drifted_requires_reverification',
              trigger: 'web_ui_refresh',
            });
          }
        }
        return renewals;
      });
    } catch {
      return [];
    }
  };

  // 1. UI bootstrap — filters projects STRICTLY to those authorized for this credential!
  app.get('/api/v1/ui/bootstrap', async (request) => {
    const cred = requireAuthenticated(getCredential(request));
    const query = request.query as Record<string, unknown>;
    const uiLocale = parseLocaleParam(query.ui_locale, hub.getLocale());
    const designLanguage = parseLocaleParam(query.design_language, uiLocale);

    const capReports = hub.getCapabilityReports();
    const displayNames = hub.getProjectDisplayNames();
    const authorizedProjects = [];
    for (const p of hub.listProjects()) {
      const ok = await hub.authorize(p.project_id, cred, 'plan.read');
      if (!ok) continue;
      await maybeRefreshExpiredPresentations(p);
      const ov = buildProjectOverview({
        project_db: p.project_db,
        project_id: p.project_id,
        ui_locale: uiLocale,
        design_language: designLanguage,
        ...(p.hierarchy ? { hierarchy: p.hierarchy } : {}),
      });
      const cfg = hub.readProjectSettings(p.project_id);
      const telemetry = buildRuntimeTelemetry(p, cfg, capReports);
      const proposal = hub.getProjectConfigProposal(p.project_id) as { status?: string } | null;
      const customTitle = displayNames[p.project_id];
      authorizedProjects.push({
        project_id: ov.project_id,
        title: customTitle || ov.title,
        display_name: customTitle ?? null,
        workspace_name: customTitle || telemetry.workspace_name,
        workspace_path: telemetry.workspace_path,
        purpose: ov.purpose,
        source_updated_at: ov.source_updated_at,
        run_intent: ov.active_run?.intent ?? 'idle',
        progress_percent: ov.progress.percent,
        progress_label: ov.progress.label,
        pending_decisions_count: ov.pending_decisions.length,
        host_issues_count: ov.host_tracked_issues.length,
        has_custom_project_settings: hub.hasProjectCustomSettings(p.project_id),
        has_pending_config_proposal: proposal?.status === 'pending',
        runtime_telemetry: telemetry,
      });
    }
    return {
      ui_locale: uiLocale,
      design_language: designLanguage,
      catalogs: { en: enCatalog, 'zh-CN': zhCatalog },
      projects: authorizedProjects,
      model_calls_triggered: 0,
    };
  });

  // 2. Persist UI locale toggle with strictly ZERO model or translation calls!
  app.post('/api/v1/ui/locale', async (request) => {
    requireHumanOwnerActor(getCredential(request), 'settings.update');
    if (hub.serviceStatus?.().desired_service === 'stopped') {
      throw new ProtocolError('MAINTENANCE_ACTIVE', 'Service stopped.');
    }
    const body = request.body as { locale?: unknown } | null;
    if (!body || (body.locale !== 'en' && body.locale !== 'zh-CN')) {
      throw new ProtocolError('INVALID_ARGUMENT', 'locale must be "en" or "zh-CN".');
    }
    const updated = await hub.setLocale(body.locale);
    return { ui_locale: updated, model_calls_triggered: 0 };
  });

  // 3. Strictly isolated & authorized per-project overview.
  app.get('/api/v1/projects/:projectId/overview', async (request) => {
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(hub, projectId, getCredential(request), 'plan.read');
    const query = request.query as Record<string, unknown>;
    const handle = requireProjectHandle(hub, projectId);
    await maybeRefreshExpiredPresentations(handle);
    const uiLocale = parseLocaleParam(query.ui_locale, hub.getLocale());
    const designLanguage = parseLocaleParam(query.design_language, uiLocale);
    const overview = buildProjectOverview({
      project_db: handle.project_db,
      project_id: handle.project_id,
      ui_locale: uiLocale,
      design_language: designLanguage,
      ...(handle.hierarchy ? { hierarchy: handle.hierarchy } : {}),
    });
    const cfg = hub.readProjectSettings(handle.project_id);
    const telemetry = buildRuntimeTelemetry(handle, cfg, hub.getCapabilityReports());
    const customDisplayName = hub.getProjectDisplayNames()[handle.project_id] ?? null;
    return {
      ...overview,
      ...(customDisplayName ? { display_name: customDisplayName, title: customDisplayName } : { display_name: null }),
      workspace_name: telemetry.workspace_name,
      workspace_path: telemetry.workspace_path,
      runtime_telemetry: telemetry,
    };
  });

  // 4. Authorized plan tree + bilingual bundle freshness + per-node details endpoint.
  app.get('/api/v1/projects/:projectId/plan', async (request) => {
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(hub, projectId, getCredential(request), 'plan.read');
    const query = request.query as Record<string, unknown>;
    const handle = requireProjectHandle(hub, projectId);
    const uiLocale = parseLocaleParam(query.ui_locale, hub.getLocale());
    const designLanguage = parseLocaleParam(query.design_language, uiLocale);
    const overview = buildProjectOverview({
      project_db: handle.project_db,
      project_id: handle.project_id,
      ui_locale: uiLocale,
      design_language: designLanguage,
      ...(handle.hierarchy ? { hierarchy: handle.hierarchy } : {}),
    });
    return {
      project_id: overview.project_id,
      source_updated_at: overview.source_updated_at,
      plan_tree: overview.plan_tree,
      bundle_freshness: overview.bundle_freshness,
      node_details: buildPlanNodeDetails(handle, designLanguage),
    };
  });

  // 4b. Atomic bilingual bundle publisher bound strictly to (run_id, plan_digest, locale).
  app.post('/api/v1/projects/:projectId/plan/bilingual-bundle', async (request) => {
    const { projectId } = request.params as { projectId: string };
    const cred = requireAuthenticated(getCredential(request));
    if (cred.actor_kind !== 'browser' && cred.actor_kind !== 'control') {
      throw new ProtocolError('FORBIDDEN', 'Human browser or control session is required to publish bilingual plan bundles.');
    }
    const canPropose = await hub.authorize(projectId, cred, 'plan.propose');
    const canDecide = canPropose || (await hub.authorize(projectId, cred, 'owner.decision'));
    if (!canDecide) {
      throw new ProtocolError('FORBIDDEN', 'plan.propose or owner.decision authority is required.');
    }
    if (hub.serviceStatus?.().desired_service === 'stopped') {
      throw new ProtocolError('MAINTENANCE_ACTIVE', 'Service stopped.');
    }
    const handle = requireProjectHandle(hub, projectId);
    const body = request.body as {
      run_id?: unknown;
      locale?: unknown;
      milestone?: { title?: string };
      packages?: Record<string, { title: string }>;
      cards?: Record<string, { title: string; initial_prompt: string; review_prompt?: string }>;
      reviews?: Record<string, { summary: string; findings: Array<{ title: string; detail: string }> }>;
    } | null;
    if (!body || typeof body.run_id !== 'string' || !body.run_id.trim()) {
      throw new ProtocolError('INVALID_ARGUMENT', 'run_id is required.');
    }
    if (body.locale !== 'zh-CN') {
      throw new ProtocolError('INVALID_ARGUMENT', 'locale must be "zh-CN".');
    }
    if (!body.milestone || typeof body.milestone.title !== 'string' || !body.packages || !body.cards) {
      throw new ProtocolError('INVALID_ARGUMENT', 'milestone, packages, and cards translations are all required atomically.');
    }
    const controlRoot = hub.getControlContext()?.control_root ?? null;
    const published = await withControlPlaneWriteLockAsync(controlRoot, async () =>
      publishAtomicPlanBilingualBundle({
        project_db: handle.project_db,
        project_id: handle.project_id,
        run_id: body.run_id as string,
        locale: 'zh-CN',
        milestone: { title: body.milestone!.title! },
        packages: body.packages!,
        cards: body.cards!,
        ...(body.reviews ? { reviews: body.reviews } : {}),
        actor_ref: cred.actor.actor_ref,
      }),
    );
    return { project_id: handle.project_id, ...published };
  });

  // 5. Authorized pending Owner decisions ("待我决定").
  app.get('/api/v1/projects/:projectId/decisions', async (request) => {
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(hub, projectId, getCredential(request), 'plan.read');
    const handle = requireProjectHandle(hub, projectId);
    await maybeRefreshExpiredPresentations(handle);
    const overview = buildProjectOverview({
      project_db: handle.project_db,
      project_id: handle.project_id,
      ui_locale: hub.getLocale(),
      ...(handle.hierarchy ? { hierarchy: handle.hierarchy } : {}),
    });
    return {
      project_id: handle.project_id,
      source_updated_at: overview.source_updated_at,
      pending_decisions: overview.pending_decisions,
    };
  });

  // 5b. Explicit overnight/expired acceptance presentation renewal endpoint (0 model calls).
  app.post('/api/v1/projects/:projectId/acceptance/refresh', async (request) => {
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(hub, projectId, getCredential(request), 'plan.read');
    if (hub.serviceStatus?.().desired_service === 'stopped') {
      throw new ProtocolError('MAINTENANCE_ACTIVE', 'Service stopped.');
    }
    const handle = requireProjectHandle(hub, projectId);
    const body = (request.body ?? {}) as { run_id?: string | null };
    const renewals = await maybeRefreshExpiredPresentations(handle, typeof body.run_id === 'string' ? body.run_id : null);
    return {
      project_id: handle.project_id,
      renewals,
      model_calls_triggered: 0,
    };
  });

  // 6. Batch Owner decision submission — strictly requires human browser session + explicit 'owner.decision' grant!
  app.post('/api/v1/projects/:projectId/decisions/batch', async (request) => {
    const cred = requireAuthenticated(getCredential(request));
    if (cred.actor_kind !== 'browser') {
      throw new ProtocolError('FORBIDDEN', 'Verified interactive human browser session is required for Owner decisions.');
    }
    if (hub.serviceStatus?.().desired_service === 'stopped') {
      throw new ProtocolError('MAINTENANCE_ACTIVE', 'Service stopped.');
    }
    const { projectId } = request.params as { projectId: string };
    const handle = requireProjectHandle(hub, projectId);
    const hasOwnerDecisionGrant = await hub.authorize(handle.project_id, cred, 'owner.decision');
    if (!hasOwnerDecisionGrant) {
      throw new ProtocolError('FORBIDDEN', 'Explicit owner.decision authority on this project is required.');
    }
    const body = request.body as {
      decisions?: Array<{
        decision_kind: 'revision_proposal' | 'acceptance_presentation' | 'candidate_reverification';
        id: string;
        choice: 'adopted' | 'rejected' | 'accept' | 'changes_requested' | 'reverify' | 'abandon_run';
        feedback?: string;
        reopen_card_ids?: string[];
      }>;
    } | null;

    if (!body || !Array.isArray(body.decisions) || body.decisions.length === 0 || body.decisions.length > 50) {
      throw new ProtocolError('INVALID_ARGUMENT', 'decisions must be a non-empty array of at most 50 items.');
    }

    const sessionRef = cred.actor.control_session_ref ?? `browser:${cred.actor.actor_ref}`;
    const results: Array<{
      id: string;
      decision_kind: string;
      ok: boolean;
      status?: string;
      closeout_snapshot_digest?: string | null;
      error?: string;
    }> = [];

    const controlRoot = hub.getControlContext()?.control_root ?? null;
    for (const item of body.decisions) {
      try {
        if (item.decision_kind === 'revision_proposal') {
          if (item.choice !== 'adopted' && item.choice !== 'rejected') {
            throw new ProtocolError('INVALID_ARGUMENT', 'revision_proposal choice must be "adopted" or "rejected".');
          }
          const res = await withControlPlaneWriteLockAsync(controlRoot, async () => {
            const propRow = handle.project_db
              .prepare('SELECT run_id, project_id FROM revision_proposals WHERE proposal_id=?')
              .get(item.id) as { run_id: string; project_id: string } | undefined;
            if (!propRow || propRow.project_id !== handle.project_id) {
              throw new ProtocolError('FORBIDDEN', 'Revision proposal does not belong to this project.');
            }
            const receipt = issueControlDecisionReceipt({
              project_db: handle.project_db,
              scope_kind: 'revision_decision',
              run_id: propRow.run_id,
              target_id: item.id,
              decision: item.choice as 'adopted' | 'rejected',
              verified_actor_ref: cred.actor.actor_ref,
              verified_session_ref: sessionRef,
            });
            return decideRevisionProposal({
              project_db: handle.project_db,
              proposal_id: item.id,
              decision: item.choice as 'adopted' | 'rejected',
              decision_receipt_id: receipt.receipt_id,
            });
          });
          results.push({ id: item.id, decision_kind: item.decision_kind, ok: true, status: res.status });
        } else if (item.decision_kind === 'acceptance_presentation') {
          if (item.choice !== 'accept' && item.choice !== 'changes_requested') {
            throw new ProtocolError('INVALID_ARGUMENT', 'acceptance_presentation choice must be "accept" or "changes_requested".');
          }
          const evalRes = await withControlPlaneWriteLockAsync(controlRoot, async () => {
            const presRow = handle.project_db
              .prepare('SELECT presentation_id, project_id, challenge_id FROM acceptance_presentations WHERE presentation_id=?')
              .get(item.id) as { presentation_id: string; project_id: string; challenge_id: string } | undefined;
            if (!presRow || presRow.project_id !== handle.project_id) {
              throw new ProtocolError('FORBIDDEN', 'Acceptance presentation does not belong to this project.');
            }
            const receipt = recordTrustedAcceptanceDecision({
              project_db: handle.project_db,
              challenge_id: presRow.challenge_id,
              decision: item.choice as 'accept' | 'changes_requested',
              verified_actor_ref: cred.actor.actor_ref,
              verified_session_ref: sessionRef,
              ...(item.reopen_card_ids ? { reopen_card_ids: item.reopen_card_ids } : {}),
              feedback_text: item.feedback ?? null,
            });
            return evaluateAcceptance({
              project_db: handle.project_db,
              formal_root: handle.project_root,
              presentation_id: presRow.presentation_id,
              decision_receipt_id: receipt.receipt_id,
            });
          });
          results.push({
            id: item.id,
            decision_kind: item.decision_kind,
            ok: true,
            status: evalRes.status,
            closeout_snapshot_digest: evalRes.closeout_snapshot_digest ?? null,
          });
        } else if (item.decision_kind === 'candidate_reverification') {
          if (item.choice !== 'reverify' && item.choice !== 'abandon_run') {
            throw new ProtocolError('INVALID_ARGUMENT', 'candidate_reverification choice must be "reverify" or "abandon_run".');
          }
          const revRes = await withControlPlaneWriteLockAsync(controlRoot, async () => {
            const out = decideCandidateReverification({
              project_db: handle.project_db,
              project_id: handle.project_id,
              run_id: item.id,
              decision: item.choice as 'reverify' | 'abandon_run',
              verified_actor_ref: cred.actor.actor_ref,
              verified_session_ref: sessionRef,
              feedback_text: item.feedback ?? null,
            });
            appendProjectDomainEvent(
              handle.project_db,
              handle.project_id,
              item.choice === 'reverify' ? 'candidate_reverification_requested' : 'candidate_reverification_abandoned',
              {
                run_id: out.run_id,
                milestone_id: out.milestone_id,
                decision: out.decision,
                actor_ref: cred.actor.actor_ref,
                feedback_text: item.feedback ?? null,
              },
            );
            return out;
          });
          results.push({
            id: item.id,
            decision_kind: item.decision_kind,
            ok: true,
            status: revRes.status,
          });
        } else {
          throw new ProtocolError('INVALID_ARGUMENT', 'Unknown decision_kind.');
        }
      } catch (err) {
        if (err instanceof ProtocolError && err.code === 'FORBIDDEN' && body.decisions.length === 1) {
          throw err;
        }
        results.push({
          id: item.id,
          decision_kind: item.decision_kind,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return { project_id: handle.project_id, results };
  });

  const loadVerifiedImmutableSnapshot = (
    handle: ManagedProjectHandle,
    snapshotDigest: string,
    requestedMilestone: string | null,
    requestedRun: string | null,
  ) => {
    const snap = readCloseoutSnapshotByDigest(handle.project_db, snapshotDigest);
    if (!snap || snap.project_id !== handle.project_id) {
      throw new ProtocolError('INVALID_ARGUMENT', `Closeout snapshot "${snapshotDigest}" was not found for project "${handle.project_id}".`);
    }
    if (requestedRun && snap.run_id !== requestedRun) {
      throw new ProtocolError(
        'INVALID_ARGUMENT',
        `Closeout snapshot "${snapshotDigest}" belongs to run "${snap.run_id}", not "${requestedRun}".`,
      );
    }
    if (requestedMilestone && snap.milestone_id !== requestedMilestone) {
      throw new ProtocolError(
        'INVALID_ARGUMENT',
        `Closeout snapshot "${snapshotDigest}" belongs to milestone "${snap.milestone_id}", not "${requestedMilestone}".`,
      );
    }
    const recomputed = canonicalDigest({
      project_id: snap.project_id,
      milestone_id: snap.milestone_id,
      run_id: snap.run_id,
      scores: snap.scores,
      facts: snap.facts,
      late_facts_count: snap.late_facts_count,
      next_step_proposal: snap.next_step_proposal,
    });
    if (recomputed !== snap.snapshot_digest) {
      throw new ProtocolError('EVIDENCE_INVALID', `Stored closeout snapshot "${snapshotDigest}" failed digest integrity check.`);
    }
    return snap;
  };

  // 7. Milestone closeout projection — strictly READ-ONLY on GET (`persist_snapshot: false`),
  //    strictly scoped to the requested milestone when `run_id` is omitted, AND supports exact
  //    immutable historical snapshot read-back by `snapshot_digest`!
  app.get('/api/v1/projects/:projectId/closeout', async (request) => {
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(hub, projectId, getCredential(request), 'plan.read');
    const query = request.query as { milestone_id?: string; run_id?: string; snapshot_digest?: string };
    const handle = requireProjectHandle(hub, projectId);
    const requestedMilestone = query.milestone_id?.trim() || null;
    const requestedRun = query.run_id?.trim() || null;
    const requestedSnapshotDigest = query.snapshot_digest?.trim() || null;

    if (requestedSnapshotDigest) {
      return loadVerifiedImmutableSnapshot(handle, requestedSnapshotDigest, requestedMilestone, requestedRun);
    }

    let runRow: { run_id: string; milestone_id: string } | undefined;
    if (requestedRun) {
      runRow = handle.project_db
        .prepare('SELECT r.run_id, ri.milestone_id FROM runs r JOIN run_identities ri ON ri.run_id = r.run_id WHERE r.project_id=? AND r.run_id=?')
        .get(projectId, requestedRun) as { run_id: string; milestone_id: string } | undefined;
      if (!runRow) {
        throw new ProtocolError('INVALID_ARGUMENT', `Run "${requestedRun}" was not found for project "${projectId}".`);
      }
      if (requestedMilestone && runRow.milestone_id !== requestedMilestone) {
        throw new ProtocolError(
          'INVALID_ARGUMENT',
          `Run "${requestedRun}" belongs to milestone "${runRow.milestone_id}", not "${requestedMilestone}".`,
        );
      }
    } else if (requestedMilestone) {
      runRow = handle.project_db
        .prepare(
          `SELECT r.run_id, ri.milestone_id
           FROM runs r
           JOIN run_identities ri ON ri.run_id = r.run_id
           WHERE r.project_id=? AND ri.milestone_id=?
           ORDER BY r.created_at DESC, r.run_id DESC
           LIMIT 1`,
        )
        .get(projectId, requestedMilestone) as { run_id: string; milestone_id: string } | undefined;
      if (!runRow) {
        throw new ProtocolError('INVALID_ARGUMENT', `No run found for milestone "${requestedMilestone}" in project "${projectId}".`);
      }
    } else {
      const syntheticProbes = new Set(['CLI-QUALIFICATION', 'AGY-CLI-QUALIFICATION', 'AGY-CLI-DIAGNOSTIC']);
      const candidates = handle.project_db
        .prepare('SELECT r.run_id, ri.milestone_id FROM runs r JOIN run_identities ri ON ri.run_id = r.run_id WHERE r.project_id=? ORDER BY r.created_at DESC, r.run_id DESC LIMIT 15')
        .all(projectId) as Array<{ run_id: string; milestone_id: string }>;
      runRow = candidates.find((c) => !syntheticProbes.has(c.milestone_id)) ?? candidates[0];
      if (!runRow) {
        throw new ProtocolError('INVALID_ARGUMENT', 'No run found for closeout.');
      }
    }
    const projection = buildMilestoneCloseout({
      project_db: handle.project_db,
      project_id: handle.project_id,
      milestone_id: runRow.milestone_id,
      run_id: runRow.run_id,
      persist_snapshot: false,
    });
    const hasSnapTable = Boolean(
      handle.project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_closeout_snapshots'").get(),
    );
    const publishedSnapshots = hasSnapTable
      ? (handle.project_db
          .prepare(
            `SELECT snapshot_id, milestone_id, run_id, version, snapshot_digest, created_at
             FROM project_closeout_snapshots
             WHERE project_id=? AND run_id=?
             ORDER BY version ASC, created_at ASC`,
          )
          .all(handle.project_id, runRow.run_id) as Array<{
            snapshot_id: string;
            milestone_id: string;
            run_id: string;
            version: number;
            snapshot_digest: string;
            created_at: string;
          }>)
      : [];
    return {
      ...projection,
      published_snapshots: publishedSnapshots,
    };
  });

  // 7b. List immutable published closeout snapshots for a project/milestone/run.
  app.get('/api/v1/projects/:projectId/closeout/snapshots', async (request) => {
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(hub, projectId, getCredential(request), 'plan.read');
    const query = request.query as { milestone_id?: string; run_id?: string };
    const handle = requireProjectHandle(hub, projectId);
    const hasSnapTable = Boolean(
      handle.project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_closeout_snapshots'").get(),
    );
    if (!hasSnapTable) return { project_id: handle.project_id, snapshots: [] };
    const conditions = ['project_id=?'];
    const params: unknown[] = [handle.project_id];
    if (query.milestone_id?.trim()) {
      conditions.push('milestone_id=?');
      params.push(query.milestone_id.trim());
    }
    if (query.run_id?.trim()) {
      conditions.push('run_id=?');
      params.push(query.run_id.trim());
    }
    const snapshots = handle.project_db
      .prepare(
        `SELECT snapshot_id, milestone_id, run_id, version, snapshot_digest, created_at
         FROM project_closeout_snapshots
         WHERE ${conditions.join(' AND ')}
         ORDER BY created_at ASC, version ASC`,
      )
      .all(...params);
    return { project_id: handle.project_id, snapshots };
  });

  // 7c. Direct public read-back of an immutable signed closeout snapshot by digest.
  app.get('/api/v1/projects/:projectId/closeout/snapshots/:digest', async (request) => {
    const { projectId, digest } = request.params as { projectId: string; digest: string };
    await requireProjectPermission(hub, projectId, getCredential(request), 'plan.read');
    const query = request.query as { milestone_id?: string; run_id?: string };
    const handle = requireProjectHandle(hub, projectId);
    return loadVerifiedImmutableSnapshot(
      handle,
      decodeURIComponent(digest),
      query.milestone_id?.trim() || null,
      query.run_id?.trim() || null,
    );
  });

  // 8. Bounded artifact excerpt reader (authorized by positive public registration, indistinguishable denial for sealed/unknown!).
  app.get('/api/v1/projects/:projectId/artifacts/:digest', async (request) => {
    const { projectId, digest } = request.params as { projectId: string; digest: string };
    await requireProjectPermission(hub, projectId, getCredential(request), 'plan.read');
    const query = request.query as { offset?: string; max_bytes?: string };
    const handle = requireProjectHandle(hub, projectId);
    const offset = query.offset !== undefined ? Number(query.offset) : 0;
    const maxBytes = query.max_bytes !== undefined ? Number(query.max_bytes) : 16384;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      throw new ProtocolError('INVALID_ARGUMENT', 'Invalid offset or max_bytes.');
    }
    return readBoundedArtifactExcerpt({
      project_db: handle.project_db,
      project_root: handle.project_root,
      digest: decodeURIComponent(digest),
      offset,
      max_bytes: maxBytes,
    });
  });

  // 9. Bounded indexed SQLite event paging endpoint.
  app.get('/api/v1/projects/:projectId/events', async (request) => {
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(hub, projectId, getCredential(request), 'plan.read');
    const query = request.query as { cursor?: string; limit?: string };
    const handle = requireProjectHandle(hub, projectId);
    const limit = query.limit !== undefined ? Number(query.limit) : 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new ProtocolError('INVALID_ARGUMENT', 'limit must be an integer between 1 and 100.');
    }
    return listBoundedEvents({
      project_db: handle.project_db,
      project_id: handle.project_id,
      cursor: query.cursor ?? null,
      limit,
    });
  });

  // 10. Machine global settings + Project override settings views & authorized durable updates!
  app.get('/api/v1/settings/machine', async (request) => {
    requireHumanOwnerActor(getCredential(request), 'settings.read');
    const cfg = hub.readMachineSettings();
    const keys = [...Object.keys(cfg.machine_defaults)].sort();
    const resolved_fields = keys.map((key) => ({
      key,
      scope: MACHINE_ONLY_SETTING_KEYS.has(key) ? ('machine_only' as const) : ('project_overridable' as const),
      effective_value: cfg.machine_defaults[key],
      default_value: cfg.machine_defaults[key] ?? null,
      origin: 'machine_default' as const,
    }));
    let capability_reports = hub.getCapabilityReports();
    if (capability_reports.length === 0) {
      try {
        capability_reports = await hub.probeAdapters();
      } catch {
        capability_reports = [];
      }
    }
    return {
      scope: 'machine' as const,
      machine_only_keys: [...MACHINE_ONLY_SETTING_KEYS],
      project_overridable_keys: [...PROJECT_OVERRIDABLE_SETTING_KEYS],
      resolved_fields,
      role_seats: cfg.role_seats ?? HOST_SEAT_PRESETS.codex.role_seats,
      internal_review_seat: cfg.internal_review_seat,
      external_reviewer_pool: cfg.external_reviewer_pool,
      external_reviewer_pool_origin: 'inherited' as const,
      review_pool_policy: cfg.review_pool_policy ?? DEFAULT_REVIEW_POOL_POLICY,
      recommended_review_tags: RECOMMENDED_REVIEW_TAGS,
      adapter_catalog: hub.readAdapterCatalog(),
      host_presets: HOST_SEAT_PRESETS,
      capability_reports,
    };
  });

  app.post('/api/v1/settings/review-seats', async (request) => {
    const cred = requireHumanOwnerActor(getCredential(request), 'settings.update');
    if (hub.serviceStatus?.().desired_service === 'stopped') {
      throw new ProtocolError('MAINTENANCE_ACTIVE', 'Service stopped.');
    }
    const body = request.body as {
      role_seats?: unknown;
      internal_review_seat?: unknown;
      external_reviewer_pool?: unknown;
      review_pool_policy?: unknown;
    } | null;
    if (
      body?.role_seats === undefined &&
      body?.internal_review_seat === undefined &&
      body?.external_reviewer_pool === undefined &&
      body?.review_pool_policy === undefined
    ) {
      throw new ProtocolError('INVALID_ARGUMENT', 'Provide role_seats, internal_review_seat, external_reviewer_pool, and/or review_pool_policy.');
    }
    const validatedRoleSeats =
      body?.role_seats !== undefined ? validateRoleSeatMatrix(body.role_seats) : undefined;
    const validatedInternal =
      body?.internal_review_seat !== undefined ? validateInternalReviewSeat(body.internal_review_seat) : undefined;
    const validatedExternal =
      body?.external_reviewer_pool !== undefined ? validateExternalReviewerPool(body.external_reviewer_pool) : undefined;
    const validatedPoolPolicy =
      body?.review_pool_policy !== undefined ? validateReviewPoolPolicy(body.review_pool_policy) : undefined;
    await hub.updateReviewSeats(
      {
        scope: 'machine',
        project_id: null,
        ...(validatedRoleSeats !== undefined ? { role_seats: validatedRoleSeats } : {}),
        ...(validatedInternal !== undefined ? { internal_review_seat: validatedInternal } : {}),
        ...(validatedExternal !== undefined ? { external_reviewer_pool: validatedExternal } : {}),
        ...(validatedPoolPolicy !== undefined ? { review_pool_policy: validatedPoolPolicy } : {}),
      },
      cred.actor.actor_ref,
    );
    const updated = hub.readMachineSettings();
    return {
      scope: 'machine' as const,
      role_seats: updated.role_seats ?? HOST_SEAT_PRESETS.codex.role_seats,
      internal_review_seat: updated.internal_review_seat,
      external_reviewer_pool: updated.external_reviewer_pool,
      external_reviewer_pool_origin: 'inherited' as const,
      review_pool_policy: updated.review_pool_policy ?? DEFAULT_REVIEW_POOL_POLICY,
      persisted: true,
    };
  });

  app.get('/api/v1/projects/:projectId/settings', async (request) => {
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(hub, projectId, getCredential(request), 'project.settings.read');
    const handle = requireProjectHandle(hub, projectId);
    const cfg = hub.readProjectSettings(handle.project_id);
    const machineCfg = hub.readMachineSettings();
    const keys = [...new Set([...Object.keys(cfg.machine_defaults), ...Object.keys(cfg.project_overrides)])].sort();
    const resolved_fields = keys.map((key) => {
      const isMachineOnly = MACHINE_ONLY_SETTING_KEYS.has(key);
      const overridden = !isMachineOnly && Object.hasOwn(cfg.project_overrides, key);
      return {
        key,
        scope: isMachineOnly ? ('machine_only' as const) : ('project_overridable' as const),
        effective_value: overridden ? cfg.project_overrides[key] : cfg.machine_defaults[key],
        default_value: cfg.machine_defaults[key] ?? null,
        origin: overridden ? ('project_override' as const) : ('inherited' as const),
      };
    });
    return {
      project_id: handle.project_id,
      machine_only_keys: [...MACHINE_ONLY_SETTING_KEYS],
      project_overridable_keys: [...PROJECT_OVERRIDABLE_SETTING_KEYS],
      resolved_fields,
      role_seats: cfg.role_seats ?? HOST_SEAT_PRESETS.codex.role_seats,
      internal_review_seat: cfg.internal_review_seat,
      external_reviewer_pool: cfg.external_reviewer_pool,
      external_reviewer_pool_origin: cfg.external_reviewer_pool_origin ?? 'inherited',
      global_external_reviewer_pool: machineCfg.external_reviewer_pool,
      review_pool_policy: cfg.review_pool_policy ?? DEFAULT_REVIEW_POOL_POLICY,
      recommended_review_tags: RECOMMENDED_REVIEW_TAGS,
      adapter_catalog: hub.readAdapterCatalog(),
      host_presets: HOST_SEAT_PRESETS,
      capability_reports: hub.getCapabilityReports(),
      has_custom_project_settings: hub.hasProjectCustomSettings(handle.project_id),
      pending_config_proposal: hub.getProjectConfigProposal(handle.project_id),
    };
  });

  app.post('/api/v1/settings/defaults', async (request) => {
    const cred = requireHumanOwnerActor(getCredential(request), 'settings.update');
    if (hub.serviceStatus?.().desired_service === 'stopped') {
      throw new ProtocolError('MAINTENANCE_ACTIVE', 'Service stopped.');
    }
    const body = request.body as { key?: string; value?: unknown } | null;
    if (!body?.key || typeof body.key !== 'string') {
      throw new ProtocolError('INVALID_ARGUMENT', 'Setting key is required.');
    }
    const effectiveValue =
      body.key === 'review_default'
        ? (normalizeReviewDefaultValue(body.value) ?? body.value)
        : body.value;
    await hub.updateMachineSetting(body.key, effectiveValue, cred.actor.actor_ref);
    return { key: body.key, value: effectiveValue, persisted: true };
  });

  app.post('/api/v1/projects/:projectId/settings/override', async (request) => {
    const { projectId } = request.params as { projectId: string };
    const cred = await requireProjectPermission(hub, projectId, getCredential(request), 'project.settings.update');
    if (cred.actor_kind !== 'browser' && cred.actor_kind !== 'control') {
      throw new ProtocolError('FORBIDDEN', 'Human browser or control authority required to update project overrides.');
    }
    if (hub.serviceStatus?.().desired_service === 'stopped') {
      throw new ProtocolError('MAINTENANCE_ACTIVE', 'Service stopped.');
    }
    const body = request.body as { key?: string; value?: unknown } | null;
    if (!body?.key || typeof body.key !== 'string') {
      throw new ProtocolError('INVALID_ARGUMENT', 'Override key is required.');
    }
    if (MACHINE_ONLY_SETTING_KEYS.has(body.key)) {
      throw new ProtocolError('INVALID_ARGUMENT', `Setting "${body.key}" is machine-wide only and cannot be overridden per project.`);
    }
    requireProjectHandle(hub, projectId);
    const effectiveValue =
      body.key === 'review_default'
        ? (normalizeReviewDefaultValue(body.value) ?? body.value)
        : body.value;
    await hub.updateProjectOverride(projectId, body.key, effectiveValue, cred.actor.actor_ref);
    return { project_id: projectId, key: body.key, value: effectiveValue, origin: 'project_override' as const, persisted: true };
  });

  app.post('/api/v1/projects/:projectId/settings/reset-override', async (request) => {
    const { projectId } = request.params as { projectId: string };
    const cred = await requireProjectPermission(hub, projectId, getCredential(request), 'project.settings.update');
    if (cred.actor_kind !== 'browser' && cred.actor_kind !== 'control') {
      throw new ProtocolError('FORBIDDEN', 'Human browser or control authority required to reset project overrides.');
    }
    if (hub.serviceStatus?.().desired_service === 'stopped') {
      throw new ProtocolError('MAINTENANCE_ACTIVE', 'Service stopped.');
    }
    const body = request.body as { key?: string } | null;
    if (!body?.key || typeof body.key !== 'string') {
      throw new ProtocolError('INVALID_ARGUMENT', 'Override key is required.');
    }
    if (MACHINE_ONLY_SETTING_KEYS.has(body.key)) {
      throw new ProtocolError('INVALID_ARGUMENT', `Setting "${body.key}" is machine-wide only and has no per-project override.`);
    }
    requireProjectHandle(hub, projectId);
    await hub.resetOverride(projectId, body.key, cred.actor.actor_ref);
    return { project_id: projectId, key: body.key, origin: 'inherited' as const, persisted: true };
  });

  app.post('/api/v1/projects/:projectId/settings/review-seats', async (request) => {
    const { projectId } = request.params as { projectId: string };
    const body = request.body as {
      scope?: unknown;
      role_seats?: unknown;
      internal_review_seat?: unknown;
      external_reviewer_pool?: unknown;
      review_pool_policy?: unknown;
    } | null;
    const scope = body?.scope === 'machine' ? 'machine' : body?.scope === 'project' ? 'project' : null;
    if (!scope) {
      throw new ProtocolError('INVALID_ARGUMENT', 'scope must be "project" or "machine".');
    }
    if (
      body?.role_seats === undefined &&
      body?.internal_review_seat === undefined &&
      body?.external_reviewer_pool === undefined &&
      body?.review_pool_policy === undefined
    ) {
      throw new ProtocolError('INVALID_ARGUMENT', 'Provide role_seats, internal_review_seat, external_reviewer_pool, and/or review_pool_policy.');
    }
    let cred: Credential;
    if (scope === 'machine') {
      cred = requireHumanOwnerActor(getCredential(request), 'settings.update');
    } else {
      cred = await requireProjectPermission(hub, projectId, getCredential(request), 'project.settings.update');
      if (cred.actor_kind !== 'browser' && cred.actor_kind !== 'control') {
        throw new ProtocolError('FORBIDDEN', 'Human browser or control authority required to update project review seats.');
      }
    }
    if (hub.serviceStatus?.().desired_service === 'stopped') {
      throw new ProtocolError('MAINTENANCE_ACTIVE', 'Service stopped.');
    }
    const handle = requireProjectHandle(hub, projectId);
    const validatedRoleSeats =
      body?.role_seats !== undefined ? validateRoleSeatMatrix(body.role_seats) : undefined;
    const validatedInternal =
      body?.internal_review_seat !== undefined ? validateInternalReviewSeat(body.internal_review_seat) : undefined;
    const validatedExternal =
      body?.external_reviewer_pool !== undefined ? validateExternalReviewerPool(body.external_reviewer_pool) : undefined;
    const validatedPoolPolicy =
      body?.review_pool_policy !== undefined ? validateReviewPoolPolicy(body.review_pool_policy) : undefined;
    await hub.updateReviewSeats(
      {
        scope,
        project_id: scope === 'project' ? handle.project_id : null,
        ...(validatedRoleSeats !== undefined ? { role_seats: validatedRoleSeats } : {}),
        ...(validatedInternal !== undefined ? { internal_review_seat: validatedInternal } : {}),
        ...(validatedExternal !== undefined ? { external_reviewer_pool: validatedExternal } : {}),
        ...(validatedPoolPolicy !== undefined ? { review_pool_policy: validatedPoolPolicy } : {}),
      },
      cred.actor.actor_ref,
    );
    const updated = hub.readProjectSettings(handle.project_id);
    const machineCfg = hub.readMachineSettings();
    return {
      project_id: handle.project_id,
      scope,
      role_seats: updated.role_seats ?? HOST_SEAT_PRESETS.codex.role_seats,
      internal_review_seat: updated.internal_review_seat,
      external_reviewer_pool: updated.external_reviewer_pool,
      external_reviewer_pool_origin: updated.external_reviewer_pool_origin ?? 'inherited',
      global_external_reviewer_pool: machineCfg.external_reviewer_pool,
      review_pool_policy: updated.review_pool_policy ?? DEFAULT_REVIEW_POOL_POLICY,
      persisted: true,
    };
  });

  app.post('/api/v1/projects/:projectId/settings/review-seats/reset', async (request) => {
    const { projectId } = request.params as { projectId: string };
    const cred = await requireProjectPermission(hub, projectId, getCredential(request), 'project.settings.update');
    if (cred.actor_kind !== 'browser' && cred.actor_kind !== 'control') {
      throw new ProtocolError('FORBIDDEN', 'Human browser or control authority required to reset project review seats.');
    }
    if (hub.serviceStatus?.().desired_service === 'stopped') {
      throw new ProtocolError('MAINTENANCE_ACTIVE', 'Service stopped.');
    }
    const body = request.body as { target?: unknown } | null;
    if (
      body?.target !== 'role_seats' &&
      body?.target !== 'internal_review_seat' &&
      body?.target !== 'external_reviewer_pool' &&
      body?.target !== 'all_seats'
    ) {
      throw new ProtocolError('INVALID_ARGUMENT', 'target must be "role_seats", "internal_review_seat", "external_reviewer_pool", or "all_seats".');
    }
    const handle = requireProjectHandle(hub, projectId);
    await hub.resetReviewSeatOverride(handle.project_id, body.target, cred.actor.actor_ref);
    const updated = hub.readProjectSettings(handle.project_id);
    return {
      project_id: handle.project_id,
      target: body.target,
      role_seats: updated.role_seats ?? HOST_SEAT_PRESETS.codex.role_seats,
      internal_review_seat: updated.internal_review_seat,
      external_reviewer_pool: updated.external_reviewer_pool,
      external_reviewer_pool_origin: updated.external_reviewer_pool_origin ?? 'inherited',
      persisted: true,
    };
  });

  // 10b. Web UI project registration, drag-reorder, and safe console removal (browser human owner ONLY — NEVER host chat!).
  app.post('/api/v1/projects/register', async (request) => {
    const cred = requireHumanOwnerActor(getCredential(request), 'settings.update');
    if (cred.actor_kind !== 'browser') {
      throw new ProtocolError(
        'FORBIDDEN',
        'New projects must be added from the Web UI Projects Launcher; host chat cannot register projects directly.',
      );
    }
    if (hub.serviceStatus?.().desired_service === 'stopped') {
      throw new ProtocolError('MAINTENANCE_ACTIVE', 'Service stopped.');
    }
    const body = request.body as { workspace_path?: unknown; display_name?: unknown } | null;
    if (!body || typeof body.workspace_path !== 'string' || !body.workspace_path.trim()) {
      throw new ProtocolError('INVALID_ARGUMENT', 'workspace_path is required.');
    }
    const displayName = typeof body.display_name === 'string' && body.display_name.trim()
      ? body.display_name.trim()
      : null;
    const res = await hub.registerProjectFromUi(
      { workspace_path: body.workspace_path, display_name: displayName },
      cred.actor.actor_ref,
    );
    const sessionDesc = extractRequestSessionDescriptor(request);
    if (sessionDesc) {
      hub.grantProjectToPairedSession(sessionDesc, res.project_id);
    }
    return { ...res, persisted: true };
  });

  app.post('/api/v1/projects/order', async (request) => {
    const cred = requireHumanOwnerActor(getCredential(request), 'settings.update');
    if (cred.actor_kind !== 'browser') {
      throw new ProtocolError('FORBIDDEN', 'Authenticated human browser session is required to reorder projects.');
    }
    if (hub.serviceStatus?.().desired_service === 'stopped') {
      throw new ProtocolError('MAINTENANCE_ACTIVE', 'Service stopped.');
    }
    const body = request.body as { project_ids?: unknown } | null;
    if (!body || !Array.isArray(body.project_ids)) {
      throw new ProtocolError('INVALID_ARGUMENT', 'project_ids array is required.');
    }
    const order = await hub.updateProjectDisplayOrder(
      body.project_ids.filter((x): x is string => typeof x === 'string'),
      cred.actor.actor_ref,
    );
    return { project_ids: order, persisted: true };
  });

  app.post('/api/v1/projects/:projectId/remove', async (request) => {
    const { projectId } = request.params as { projectId: string };
    const cred = await requireProjectPermission(hub, projectId, getCredential(request), 'project.settings.update');
    if (cred.actor_kind !== 'browser') {
      throw new ProtocolError('FORBIDDEN', 'Authenticated human browser session is required to remove a project from the console.');
    }
    if (hub.serviceStatus?.().desired_service === 'stopped') {
      throw new ProtocolError('MAINTENANCE_ACTIVE', 'Service stopped.');
    }
    requireProjectHandle(hub, projectId);
    const res = await hub.removeProjectFromUi(projectId, cred.actor.actor_ref);
    return { ...res, local_files_deleted: false };
  });

  // 10c. Host read-only project context + controlled initial project config proposals (for unconfigured projects)!
  app.get('/api/v1/projects/:projectId/host-context', async (request) => {
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(hub, projectId, getCredential(request), 'plan.read');
    const handle = requireProjectHandle(hub, projectId);
    const projCfg = hub.readProjectSettings(handle.project_id);
    const machineCfg = hub.readMachineSettings();
    const displayNames = hub.getProjectDisplayNames();
    const hasCustom = hub.hasProjectCustomSettings(handle.project_id);
    const langPolicy = String(machineCfg.machine_defaults.design_content_languages ?? 'en');
    return {
      project_id: handle.project_id,
      workspace_path: handle.project_root,
      display_name: displayNames[handle.project_id] ?? null,
      has_custom_project_settings: hasCustom,
      capabilities_policy: {
        can_register_projects_from_chat: false,
        can_propose_initial_project_config: !hasCustom,
      },
      effective_settings: {
        design_content_languages: langPolicy,
        required_plan_locales: langPolicy === 'en+zh-CN' ? ['en', 'zh-CN'] : ['en'],
        total_active_operations: Number(machineCfg.machine_defaults.total_active_operations ?? 4),
        writing_attempts_per_project: Number(
          projCfg.project_overrides.writing_attempts_per_project ??
            projCfg.machine_defaults.writing_attempts_per_project ??
            1,
        ),
        review_default: String(
          projCfg.project_overrides.review_default ??
            projCfg.machine_defaults.review_default ??
            'when_configured',
        ),
        role_seats: projCfg.role_seats ?? HOST_SEAT_PRESETS.codex.role_seats,
        external_reviewer_pool: projCfg.external_reviewer_pool,
        review_pool_policy: projCfg.review_pool_policy ?? DEFAULT_REVIEW_POOL_POLICY,
      },
      global_external_reviewer_catalog: machineCfg.external_reviewer_pool,
      pending_config_proposal: hub.getProjectConfigProposal(handle.project_id),
    };
  });

  app.post('/api/v1/projects/:projectId/settings/config-proposal', async (request) => {
    const { projectId } = request.params as { projectId: string };
    const cred = requireAuthenticated(getCredential(request));
    if (cred.actor_kind !== 'control' && cred.actor_kind !== 'browser') {
      throw new ProtocolError('FORBIDDEN', 'Authenticated host control or human browser session is required.');
    }
    const canPropose =
      (await hub.authorize(projectId, cred, 'plan.propose')) ||
      (await hub.authorize(projectId, cred, 'project.settings.update'));
    if (!canPropose) {
      throw new ProtocolError('FORBIDDEN', `Credential is not authorized to propose project config for "${projectId}".`);
    }
    if (hub.serviceStatus?.().desired_service === 'stopped') {
      throw new ProtocolError('MAINTENANCE_ACTIVE', 'Service stopped.');
    }
    requireProjectHandle(hub, projectId);
    const body = request.body as {
      source_host?: unknown;
      rationale?: unknown;
      proposed_overrides?: unknown;
    } | null;
    const proposal = await hub.proposeProjectConfig(
      projectId,
      {
        source_host: body?.source_host,
        rationale: body?.rationale,
        proposed_overrides: body?.proposed_overrides,
      },
      cred.actor.actor_ref,
    );
    return { project_id: projectId, proposal, applied: false };
  });

  app.post('/api/v1/projects/:projectId/settings/config-proposal/decide', async (request) => {
    const { projectId } = request.params as { projectId: string };
    const cred = await requireProjectPermission(hub, projectId, getCredential(request), 'project.settings.update');
    if (cred.actor_kind !== 'browser') {
      throw new ProtocolError('FORBIDDEN', 'Only a human browser session can adopt or dismiss a host config proposal.');
    }
    if (hub.serviceStatus?.().desired_service === 'stopped') {
      throw new ProtocolError('MAINTENANCE_ACTIVE', 'Service stopped.');
    }
    requireProjectHandle(hub, projectId);
    const body = request.body as { proposal_id?: unknown; decision?: unknown } | null;
    if (!body || typeof body.proposal_id !== 'string' || !body.proposal_id.trim()) {
      throw new ProtocolError('INVALID_ARGUMENT', 'proposal_id is required.');
    }
    if (body.decision !== 'adopt' && body.decision !== 'dismiss') {
      throw new ProtocolError('INVALID_ARGUMENT', 'decision must be "adopt" or "dismiss".');
    }
    const result = await hub.decideProjectConfigProposal(
      projectId,
      body.proposal_id.trim(),
      body.decision,
      cred.actor.actor_ref,
    );
    return { project_id: projectId, ...(result as Record<string, unknown>) };
  });

  // 11. Public idempotent plan approval & autonomous delivery start entry (Item 01).
}
