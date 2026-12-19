import type Database from 'better-sqlite3';
import {
  computeProjectProgress,
  formatItemLocator,
  type MilestoneKind,
  type MilestoneProgressInput,
  type PackageProgressInput,
  type ProjectProgressView,
} from '../domain/progress/metrics.ts';
import type { Locale } from '../locales/messages.ts';
import {
  evaluatePlanBilingualCompleteness,
  type LocalizedCardEntry,
  type LocalizedTitleEntry,
  type PlanContentLocale,
} from './autonomous-runner-plan.ts';
import { buildMilestoneCloseout } from './closeout.ts';

export interface LocalizedReviewBundleEntry {
  summary: string;
  findings: Array<{ title: string; detail: string }>;
}

export interface AtomicPlanLocalizationResolution {
  active_language: Locale;
  available_languages: Locale[];
  bilingual_complete: boolean;
  missing_fields: string[];
  bundle_id: string | null;
  bundle_digest: string | null;
  milestone_title: string | null;
  package_titles: Map<string, string>;
  cards: Map<string, LocalizedCardEntry>;
  reviews: Map<string, LocalizedReviewBundleEntry>;
}

interface ParsedDeliveryPlanLike {
  kind?: string;
  milestone_id?: string;
  title?: string;
  plan_digest?: string;
  design_content_languages?: string[];
  localized?: Partial<Record<string, LocalizedTitleEntry>>;
  packages?: string[];
  package_specs?: Array<{
    package_id?: string;
    title?: string;
    localized?: Partial<Record<string, LocalizedTitleEntry>>;
  }>;
  cards?: Array<{
    card_id?: string;
    step_id?: string;
    package_id?: string;
    title?: string;
    initial_prompt?: string;
    review_prompt?: string;
    localized?: Partial<Record<string, LocalizedCardEntry>>;
  }>;
}

interface StoredPlanBilingualBody {
  milestone?: { title?: string };
  packages?: Record<string, { title?: string }>;
  cards?: Record<string, { title?: string; initial_prompt?: string; review_prompt?: string }>;
  reviews?: Record<string, { summary?: string; findings?: Array<{ title?: string; detail?: string }> }>;
}

function mergePlanWithSidecarBundle(
  plan: ParsedDeliveryPlanLike,
  locale: PlanContentLocale,
  bundleBody: StoredPlanBilingualBody,
): ParsedDeliveryPlanLike {
  return {
    ...plan,
    localized: {
      ...(plan.localized ?? {}),
      ...(bundleBody.milestone?.title ? { [locale]: { title: bundleBody.milestone.title } } : {}),
    },
    package_specs: (plan.package_specs ?? []).map((ps) => {
      const pid = ps.package_id ?? '';
      const locTitle = pid ? bundleBody.packages?.[pid]?.title : undefined;
      return {
        ...ps,
        ...(locTitle
          ? { localized: { ...(ps.localized ?? {}), [locale]: { title: locTitle } } }
          : {}),
      };
    }),
    cards: (plan.cards ?? []).map((c) => {
      const cid = c.card_id ?? '';
      const locCard = cid ? bundleBody.cards?.[cid] : undefined;
      return {
        ...c,
        ...(locCard
          ? {
              localized: {
                ...(c.localized ?? {}),
                [locale]: {
                  title: locCard.title ?? '',
                  initial_prompt: locCard.initial_prompt ?? '',
                  ...(locCard.review_prompt ? { review_prompt: locCard.review_prompt } : {}),
                },
              },
            }
          : {}),
      };
    }),
  };
}

/** Resolve atomic bilingual content for a delivery plan run.
 * STRICT ATOMICITY: a non-English language is applied ONLY if English baseline AND EVERY
 * milestone, package, and card field (title, initial_prompt, and review_prompt when present)
 * are 100% present and non-empty. Partial translations are NEVER applied! */
export function resolveAtomicPlanLocalization(
  project_db: Database.Database,
  runId: string | undefined,
  plan: ParsedDeliveryPlanLike,
  designLanguage: Locale,
): AtomicPlanLocalizationResolution {
  const available: Locale[] = [];
  const enCheck = evaluatePlanBilingualCompleteness(plan, ['en']);
  if (enCheck.complete_languages.includes('en')) available.push('en');

  let effectivePlan: ParsedDeliveryPlanLike = plan;
  let matchedBundleId: string | null = null;
  let matchedBundleDigest: string | null = typeof plan.plan_digest === 'string' ? plan.plan_digest : null;
  const sidecarReviews = new Map<string, LocalizedReviewBundleEntry>();

  const loadSidecarRow = (): { bundle_id: string; bundle_digest: string; parsed: StoredPlanBilingualBody } | null => {
    if (!runId || typeof plan.plan_digest !== 'string' || !tableExists(project_db, 'plan_bilingual_bundles')) return null;
    const row = project_db
      .prepare(
        `SELECT bundle_id, bundle_digest, body_json
         FROM plan_bilingual_bundles
         WHERE run_id=? AND plan_digest=? AND locale='zh-CN'
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(runId, plan.plan_digest) as { bundle_id: string; bundle_digest: string; body_json: string } | undefined;
    if (!row) return null;
    try {
      return { bundle_id: row.bundle_id, bundle_digest: row.bundle_digest, parsed: JSON.parse(row.body_json) as StoredPlanBilingualBody };
    } catch {
      return null;
    }
  };

  const extractSidecarReviews = (parsed: StoredPlanBilingualBody): void => {
    if (!parsed.reviews || typeof parsed.reviews !== 'object') return;
    for (const [revId, entry] of Object.entries(parsed.reviews)) {
      if (!entry || typeof entry !== 'object') continue;
      const summary = typeof entry.summary === 'string' ? entry.summary.trim() : '';
      const findings = Array.isArray(entry.findings)
        ? entry.findings.map((f) => ({
            title: typeof f?.title === 'string' ? f.title.trim() : '',
            detail: typeof f?.detail === 'string' ? f.detail.trim() : '',
          }))
        : [];
      sidecarReviews.set(revId, { summary, findings });
    }
  };

  const zhEmbedded = evaluatePlanBilingualCompleteness(plan, ['en', 'zh-CN']);
  const sidecar = loadSidecarRow();
  if (zhEmbedded.atomic_complete) {
    if (!available.includes('zh-CN')) available.push('zh-CN');
    if (sidecar) extractSidecarReviews(sidecar.parsed);
  } else if (sidecar) {
    const merged = mergePlanWithSidecarBundle(plan, 'zh-CN', sidecar.parsed);
    const sidecarCheck = evaluatePlanBilingualCompleteness(merged, ['en', 'zh-CN']);
    if (sidecarCheck.atomic_complete) {
      effectivePlan = merged;
      matchedBundleId = sidecar.bundle_id;
      matchedBundleDigest = sidecar.bundle_digest;
      if (!available.includes('zh-CN')) available.push('zh-CN');
      extractSidecarReviews(sidecar.parsed);
    }
  }

  const targetCheck = evaluatePlanBilingualCompleteness(effectivePlan, ['en', designLanguage]);
  const isCompleteForTarget = available.includes(designLanguage);
  const activeLanguage: Locale = isCompleteForTarget ? designLanguage : 'en';

  const packageTitles = new Map<string, string>();
  const cards = new Map<string, LocalizedCardEntry>();
  let milestoneTitle: string | null = null;

  if (activeLanguage !== 'en' && isCompleteForTarget) {
    milestoneTitle = effectivePlan.localized?.[activeLanguage]?.title?.trim() || null;
    for (const ps of effectivePlan.package_specs ?? []) {
      if (ps.package_id && ps.localized?.[activeLanguage]?.title?.trim()) {
        packageTitles.set(ps.package_id.trim(), ps.localized[activeLanguage]!.title.trim());
      }
    }
    for (const c of effectivePlan.cards ?? []) {
      const cid = c.card_id?.trim();
      const loc = c.localized?.[activeLanguage];
      if (cid && loc && loc.title?.trim() && loc.initial_prompt?.trim()) {
        cards.set(cid, {
          title: loc.title.trim(),
          initial_prompt: loc.initial_prompt.trim(),
          ...(loc.review_prompt?.trim() ? { review_prompt: loc.review_prompt.trim() } : {}),
        });
      }
    }
  }

  return {
    active_language: activeLanguage,
    available_languages: available,
    bilingual_complete: isCompleteForTarget,
    missing_fields: isCompleteForTarget ? [] : targetCheck.missing_fields,
    bundle_id: matchedBundleId,
    bundle_digest: matchedBundleDigest,
    milestone_title: milestoneTitle,
    package_titles: packageTitles,
    cards,
    reviews: activeLanguage === 'zh-CN' ? sidecarReviews : new Map(),
  };
}

export interface ActiveSeatView {
  seat_kind: 'control_host' | 'worker' | 'reviewer';
  session_ref: string;
  label: string;
  model_id: string | null;
  status: string;
  generation: number | null;
  native_ref: string | null;
}

export interface PendingDecisionItem {
  decision_kind: 'acceptance_presentation' | 'revision_proposal' | 'approval_challenge' | 'candidate_reverification';
  id: string;
  project_id: string;
  run_id: string;
  title: string;
  summary: string;
  locator: string;
  created_at: string;
  details: Record<string, unknown>;
}

export interface HostTrackedIssue {
  issue_kind: 'blocked_step' | 'unresolved_effect' | 'account_window_wait' | 'repeated_fault';
  id: string;
  project_id: string;
  run_id: string;
  step_id: string | null;
  status: string;
  summary: string;
  locator: string;
  updated_at: string;
}

export interface BilingualBundleFreshness {
  ui_locale: Locale;
  design_language: Locale;
  available_languages: Locale[];
  bundle_id: string | null;
  bundle_digest: string | null;
  freshness: 'fresh' | 'stale' | 'untranslated' | 'no_bundle';
  model_calls_triggered: 0;
}

export interface PlanTreeNode {
  kind: 'project' | 'milestone' | 'package' | 'card';
  id: string;
  title: string;
  locator: string;
  percent: number | null;
  status: string;
  milestone_kind?: MilestoneKind;
  deliverable_summary?: string | null;
  children: PlanTreeNode[];
}

export interface ProjectOverviewProjection {
  project_id: string;
  title: string;
  purpose: string;
  background: string;
  ui_locale: Locale;
  design_language: Locale;
  /** Authoritative monotonic mutation timestamp from durable records — NEVER bumped by poll, NEVER moves backwards! */
  source_updated_at: string;
  active_run: {
    run_id: string;
    intent: string;
    wait_reason: string | null;
    created_at: string;
  } | null;
  progress: ProjectProgressView;
  control_binding: {
    generation: number;
    control_session_ref: string;
    status: string;
  } | null;
  worker_sessions: ActiveSeatView[];
  pending_decisions: PendingDecisionItem[];
  host_tracked_issues: HostTrackedIssue[];
  bundle_freshness: BilingualBundleFreshness;
  plan_tree: PlanTreeNode;
}

export interface ProjectHierarchyDefinition {
  project_id: string;
  title: string;
  purpose?: string;
  background?: string;
  source_updated_at?: string;
  milestones: Array<{
    milestone_id: string;
    title: string;
    milestone_kind?: MilestoneKind;
    formally_accepted?: boolean;
    packages: Array<{
      package_id: string;
      title: string;
      cards: Array<{
        card_id: string;
        step_id?: string;
        title: string;
        deliverable_summary?: string | null;
      }>;
    }>;
  }>;
}

function tableExists(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function maxTimestamp(candidates: readonly (string | null | undefined)[]): string {
  const valid = candidates.filter((c): c is string => typeof c === 'string' && c.trim().length > 0).sort();
  return valid.length > 0 ? valid[valid.length - 1]! : '1970-01-01T00:00:00.000Z';
}

/** Build the complete, strictly project-scoped Progress & Plan projection:
 * - NEVER mutates DB or stamps wall-clock `new Date()` on read/poll.
 * - Includes resolution/decision/invalidation timestamps so `source_updated_at` NEVER moves backwards!
 * - Preserves earlier milestones' accepted cards per milestone/run (starting M2 never erases M1's progress!).
 * - Projects EVERY blocked step into `host_tracked_issues` (including ordinary blocked steps!).
 * - Evaluates project-scoped 4-way `(ui_locale x design_language)` translation freshness with 0 model calls. */
export function buildProjectOverview(input: {
  project_db: Database.Database;
  project_id: string;
  ui_locale?: Locale;
  design_language?: Locale;
  hierarchy?: ProjectHierarchyDefinition;
}): ProjectOverviewProjection {
  const uiLocale: Locale = input.ui_locale ?? 'en';
  const designLanguage: Locale = input.design_language ?? uiLocale;
  const projectId = input.project_id;
  const timestamps: (string | null | undefined)[] = [input.hierarchy?.source_updated_at];

  // 1. Latest run scoped strictly to project_id (plus max durable timestamps across ALL project mutations!).
  const latestRun = tableExists(input.project_db, 'runs')
    ? (input.project_db
        .prepare('SELECT run_id, intent, wait_reason, frozen_body, created_at FROM runs WHERE project_id=? ORDER BY created_at DESC LIMIT 1')
        .get(projectId) as
        | { run_id: string; intent: string; wait_reason: string | null; frozen_body: string; created_at: string }
        | undefined)
    : undefined;
  if (latestRun) timestamps.push(latestRun.created_at);

  // Include ALL monotonic mutation watermarks for this project (decided proposals, decided acceptances, events)!
  if (tableExists(input.project_db, 'revision_proposals')) {
    const rpTs = input.project_db
      .prepare('SELECT MAX(COALESCE(decided_at, created_at)) AS ts FROM revision_proposals WHERE project_id=?')
      .get(projectId) as { ts: string | null } | undefined;
    if (rpTs?.ts) timestamps.push(rpTs.ts);
  }
  if (tableExists(input.project_db, 'acceptance_presentations')) {
    const apTs = input.project_db
      .prepare('SELECT MAX(COALESCE(decided_at, created_at)) AS ts FROM acceptance_presentations WHERE project_id=?')
      .get(projectId) as { ts: string | null } | undefined;
    if (apTs?.ts) timestamps.push(apTs.ts);
  }
  if (tableExists(input.project_db, 'project_closeout_facts')) {
    const cfTs = input.project_db
      .prepare('SELECT MAX(recorded_at) AS ts FROM project_closeout_facts WHERE project_id=?')
      .get(projectId) as { ts: string | null } | undefined;
    if (cfTs?.ts) timestamps.push(cfTs.ts);
  }
  if (latestRun) {
    // Include monotonic resolution timestamps across ALL obligations, holds & faults (resolved or active!)
    // so resolving a blocker NEVER moves source_updated_at backwards!
    if (tableExists(input.project_db, 'external_effect_obligations')) {
      const obTs = input.project_db
        .prepare('SELECT MAX(COALESCE(resolved_at, created_at)) AS ts FROM external_effect_obligations WHERE run_id=?')
        .get(latestRun.run_id) as { ts: string | null } | undefined;
      if (obTs?.ts) timestamps.push(obTs.ts);
    }
    if (tableExists(input.project_db, 'account_window_holds')) {
      const holdTs = input.project_db
        .prepare('SELECT MAX(COALESCE(resumed_at, created_at)) AS ts FROM account_window_holds WHERE run_id=?')
        .get(latestRun.run_id) as { ts: string | null } | undefined;
      if (holdTs?.ts) timestamps.push(holdTs.ts);
    }
    if (tableExists(input.project_db, 'fault_counters')) {
      const fcTs = input.project_db
        .prepare('SELECT MAX(updated_at) AS ts FROM fault_counters WHERE run_id=?')
        .get(latestRun.run_id) as { ts: string | null } | undefined;
      if (fcTs?.ts) timestamps.push(fcTs.ts);
    }
  }
  if (tableExists(input.project_db, 'events')) {
    const evRow = input.project_db
      .prepare('SELECT body FROM events WHERE aggregate_id=? ORDER BY sequence DESC LIMIT 1')
      .get(projectId) as { body: string } | undefined;
    if (evRow) {
      try {
        const parsed = JSON.parse(evRow.body) as { occurred_at?: string };
        if (parsed.occurred_at) timestamps.push(parsed.occurred_at);
      } catch { /* ignore */ }
    }
  }

  // 2. Active control binding (separate identity from worker execution_sessions!).
  const activeBinding =
    latestRun && tableExists(input.project_db, 'bindings')
      ? (input.project_db
          .prepare("SELECT generation, control_session_ref, status FROM bindings WHERE run_id=? AND status='active' ORDER BY generation DESC LIMIT 1")
          .get(latestRun.run_id) as { generation: number; control_session_ref: string; status: string } | undefined)
      : undefined;

  // 3. Worker sessions (execution_sessions) scoped to latestRun.
  const workerSessions: ActiveSeatView[] = [];
  if (latestRun && tableExists(input.project_db, 'execution_sessions')) {
    const rows = input.project_db
      .prepare(
        `SELECT execution_session_ref, worker_route_id, launch_binding_generation, native_thread_id, native_session_id, status
         FROM execution_sessions WHERE run_id=? ORDER BY execution_session_ref`,
      )
      .all(latestRun.run_id) as {
        execution_session_ref: string;
        worker_route_id: string;
        launch_binding_generation: number;
        native_thread_id: string | null;
        native_session_id: string | null;
        status: string;
      }[];
    for (const r of rows) {
      workerSessions.push({
        seat_kind: 'worker',
        session_ref: r.execution_session_ref,
        label: r.worker_route_id,
        model_id: null,
        status: r.status,
        generation: r.launch_binding_generation,
        native_ref: r.native_thread_id ?? r.native_session_id,
      });
    }
  }

  // 4. Per-milestone card acceptances & step lifecycles (preserving earlier milestones when M2 starts!).
  // Map milestone_id -> latest run_id for that milestone!
  const latestRunPerMilestone = new Map<string, string>();
  const latestFrozenBodyPerMilestone = new Map<string, string>();
  if (tableExists(input.project_db, 'runs') && tableExists(input.project_db, 'run_identities')) {
    const mRuns = input.project_db
      .prepare(
        `SELECT ri.milestone_id, r.run_id, r.frozen_body
         FROM runs r
         JOIN run_identities ri ON ri.run_id = r.run_id
         WHERE r.project_id = ?
         ORDER BY r.created_at ASC`,
      )
      .all(projectId) as { milestone_id: string; run_id: string; frozen_body: string }[];
    for (const mr of mRuns) {
      latestRunPerMilestone.set(mr.milestone_id, mr.run_id);
      latestFrozenBodyPerMilestone.set(mr.milestone_id, mr.frozen_body);
    }
  }

  const acceptedCardsByMilestone = new Map<string, Set<string>>();
  if (tableExists(input.project_db, 'card_acceptances') && tableExists(input.project_db, 'runs')) {
    for (const [msId, msRunId] of latestRunPerMilestone.entries()) {
      const rows = input.project_db
        .prepare("SELECT card_id, COALESCE(invalidated_at, accepted_at) AS ts, status FROM card_acceptances WHERE run_id=?")
        .all(msRunId) as { card_id: string; ts: string; status: string }[];
      const set = new Set<string>();
      for (const r of rows) {
        timestamps.push(r.ts);
        if (r.status === 'accepted') set.add(r.card_id);
      }
      acceptedCardsByMilestone.set(msId, set);
    }
  }

  const stepLifecycleByMilestone = new Map<string, Map<string, { lifecycle: 'pending' | 'ready' | 'running' | 'blocked' | 'completed'; disposition: string | null }>>();
  if (tableExists(input.project_db, 'steps')) {
    for (const [msId, msRunId] of latestRunPerMilestone.entries()) {
      const rows = input.project_db
        .prepare('SELECT node_id, lifecycle, disposition FROM steps WHERE run_id=?')
        .all(msRunId) as { node_id: string; lifecycle: 'pending' | 'ready' | 'running' | 'blocked' | 'completed'; disposition: string | null }[];
      const m = new Map<string, { lifecycle: 'pending' | 'ready' | 'running' | 'blocked' | 'completed'; disposition: string | null }>();
      for (const r of rows) m.set(r.node_id, { lifecycle: r.lifecycle, disposition: r.disposition });
      stepLifecycleByMilestone.set(msId, m);
    }
  }

  // Formal milestone acceptance comes STRICTLY from `acceptance_presentations.status = 'accepted'` bound to that milestone's run!
  const acceptedMilestones = new Set<string>();
  if (tableExists(input.project_db, 'acceptance_presentations')) {
    const rows = input.project_db
      .prepare("SELECT milestone_id, run_id, COALESCE(decided_at, created_at) AS ts FROM acceptance_presentations WHERE project_id=? AND status='accepted'")
      .all(projectId) as { milestone_id: string; run_id: string; ts: string }[];
    for (const r of rows) {
      timestamps.push(r.ts);
      const msRun = latestRunPerMilestone.get(r.milestone_id);
      if (!msRun || msRun === r.run_id) {
        acceptedMilestones.add(r.milestone_id);
      }
    }
  }

  // 5. Build 4-level progress hierarchy:
  // Prefer explicit hierarchy -> then registered versioned definitions (`definition_heads` + `definition_revisions`) -> then run-derived steps!
  let hierarchy: ProjectHierarchyDefinition;
  if (input.hierarchy) {
    hierarchy = input.hierarchy;
  } else {
    const loaded = loadRegisteredHierarchy(input.project_db, projectId, acceptedMilestones);
    if (loaded) {
      hierarchy = loaded;
    } else {
      const syntheticProbeMilestones = new Set([
        'CLI-QUALIFICATION',
        'AGY-CLI-QUALIFICATION',
        'AGY-CLI-DIAGNOSTIC',
      ]);
      const syntheticProbeKinds = new Set([
        'cli_qualification',
        'agy_cli_qualification',
        'agy_reviewer_diagnostic',
      ]);
      const derivedMilestones: ProjectHierarchyDefinition['milestones'] = [];
      for (const msId of latestRunPerMilestone.keys()) {
        const msRunId = latestRunPerMilestone.get(msId);
        const msSteps = [...(stepLifecycleByMilestone.get(msId)?.keys() ?? [])];
        let parsedBody: ParsedDeliveryPlanLike | null = null;
        const rawBody = latestFrozenBodyPerMilestone.get(msId);
        if (rawBody) {
          try {
            parsedBody = JSON.parse(rawBody);
          } catch { /* ignore */ }
        }
        // Exclude synthetic internal capability-probe / diagnostic runs with zero delivery steps from user milestones.
        if (
          msSteps.length === 0 &&
          (syntheticProbeMilestones.has(msId) || (parsedBody?.kind && syntheticProbeKinds.has(parsedBody.kind)))
        ) {
          continue;
        }
        if (parsedBody && Array.isArray(parsedBody.cards) && parsedBody.cards.length > 0) {
          const locRes = resolveAtomicPlanLocalization(input.project_db, msRunId, parsedBody, designLanguage);
          const pkgTitleById = new Map<string, string>();
          const pkgOrder: string[] = [];
          for (const ps of parsedBody.package_specs ?? []) {
            if (typeof ps?.package_id === 'string' && ps.package_id.trim()) {
              const pid = ps.package_id.trim();
              if (!pkgTitleById.has(pid)) pkgOrder.push(pid);
              const enTitle = typeof ps.title === 'string' && ps.title.trim() ? ps.title.trim() : pid;
              pkgTitleById.set(pid, locRes.package_titles.get(pid) ?? enTitle);
            }
          }
          for (const pid of parsedBody.packages ?? []) {
            if (typeof pid === 'string' && pid.trim() && !pkgTitleById.has(pid.trim())) {
              pkgOrder.push(pid.trim());
              pkgTitleById.set(pid.trim(), locRes.package_titles.get(pid.trim()) ?? pid.trim());
            }
          }
          const cardsByPkg = new Map<string, Array<{ card_id: string; step_id?: string; title: string; deliverable_summary?: string | null }>>();
          for (const c of parsedBody.cards) {
            if (typeof c?.card_id !== 'string' || !c.card_id.trim()) continue;
            const cid = c.card_id.trim();
            const pid = typeof c.package_id === 'string' && c.package_id.trim() ? c.package_id.trim() : `${msId}-P1`;
            if (!pkgTitleById.has(pid)) {
              pkgOrder.push(pid);
              pkgTitleById.set(pid, locRes.package_titles.get(pid) ?? pid);
            }
            const list = cardsByPkg.get(pid) ?? [];
            const locCard = locRes.cards.get(cid);
            const promptText = locCard?.initial_prompt ?? (typeof c.initial_prompt === 'string' ? c.initial_prompt : '');
            const firstLine = promptText ? promptText.split('\n')[0]?.trim() || null : null;
            const enCardTitle = typeof c.title === 'string' && c.title.trim() ? c.title.trim() : cid;
            list.push({
              card_id: cid,
              step_id: typeof c.step_id === 'string' && c.step_id.trim() ? c.step_id.trim() : cid,
              title: locCard?.title ?? enCardTitle,
              deliverable_summary: firstLine,
            });
            cardsByPkg.set(pid, list);
          }
          const enMsTitle = typeof parsedBody.title === 'string' && parsedBody.title.trim() ? parsedBody.title.trim() : msId;
          derivedMilestones.push({
            milestone_id: msId,
            title: locRes.milestone_title ?? enMsTitle,
            formally_accepted: acceptedMilestones.has(msId),
            packages: pkgOrder.map((pid) => ({
              package_id: pid,
              title: pkgTitleById.get(pid) ?? pid,
              cards: cardsByPkg.get(pid) ?? [],
            })),
          });
        } else {
          derivedMilestones.push({
            milestone_id: msId,
            title: typeof parsedBody?.title === 'string' && parsedBody.title.trim() ? parsedBody.title.trim() : msId,
            formally_accepted: acceptedMilestones.has(msId),
            packages: msSteps.length > 0
              ? [{ package_id: `${msId}-P1`, title: 'Default Package', cards: msSteps.map((s) => ({ card_id: s, step_id: s, title: s, deliverable_summary: null })) }]
              : [],
          });
        }
      }
      hierarchy = {
        project_id: projectId,
        title: `Project ${projectId.slice(0, 8)}`,
        purpose: '',
        background: '',
        milestones: derivedMilestones,
      };
    }
  }

  const milestoneInputs: MilestoneProgressInput[] = hierarchy.milestones.map((m) => {
    const msAcceptedCards = acceptedCardsByMilestone.get(m.milestone_id) ?? new Set<string>();
    const msSteps = stepLifecycleByMilestone.get(m.milestone_id) ?? new Map();
    const packages: PackageProgressInput[] = m.packages.map((p) => ({
      package_id: p.package_id,
      milestone_id: m.milestone_id,
      title: p.title,
      cards: p.cards.map((c) => {
        const key = c.step_id ?? c.card_id;
        const formallyAccepted = msAcceptedCards.has(c.card_id) || msAcceptedCards.has(key);
        const stepInfo = msSteps.get(key);
        const lifecycle = stepInfo?.lifecycle ?? (formallyAccepted ? 'completed' : 'pending');
        return {
          card_id: c.card_id,
          package_id: p.package_id,
          title: c.title,
          lifecycle,
          formally_accepted: formallyAccepted,
          deliverable_summary: c.deliverable_summary ?? null,
        };
      }),
    }));
    return {
      milestone_id: m.milestone_id,
      project_id: projectId,
      title: m.title,
      ...(m.milestone_kind ? { milestone_kind: m.milestone_kind } : {}),
      formally_accepted: Boolean(m.formally_accepted) || acceptedMilestones.has(m.milestone_id),
      packages,
    };
  });

  const progress = computeProjectProgress({
    project_id: projectId,
    title: hierarchy.title,
    milestones: milestoneInputs,
  });

  // 6. Pending decisions ("待我决定") scoped strictly to project_id (including eligible cards for changes_requested!).
  const pendingDecisions: PendingDecisionItem[] = [];
  if (tableExists(input.project_db, 'acceptance_presentations')) {
    const rows = input.project_db
      .prepare(
        `SELECT presentation_id, run_id, milestone_id, challenge_id, candidate_digest, expected_packages_json, expires_at, created_at
         FROM acceptance_presentations WHERE project_id=? AND status='presented' ORDER BY created_at DESC, rowid DESC`,
      )
      .all(projectId) as {
        presentation_id: string;
        run_id: string;
        milestone_id: string;
        challenge_id: string;
        candidate_digest: string;
        expected_packages_json: string;
        expires_at: string;
        created_at: string;
      }[];
    const nowMs = Date.now();
    // Family P (D12): Pending list MUST show at most ONE active acceptance entry per (run_id, milestone_id).
    const seenPresentationKeys = new Set<string>();
    for (const r of rows) {
      const expMs = Date.parse(r.expires_at);
      if (Number.isFinite(expMs) && expMs <= nowMs) {
        // Never advertise an expired challenge as an actionable pending acceptance decision!
        continue;
      }
      const dedupKey = `${r.run_id}:${r.milestone_id}`;
      if (seenPresentationKeys.has(dedupKey)) {
        continue;
      }
      seenPresentationKeys.add(dedupKey);
      const eligibleCards = tableExists(input.project_db, 'card_acceptances')
        ? (input.project_db.prepare('SELECT card_id FROM card_acceptances WHERE run_id=? ORDER BY card_id').all(r.run_id) as { card_id: string }[]).map((c) => c.card_id)
        : [];
      let reviewEvidenceStatus: 'passed' | 'failed' | 'unknown' | 'insufficient_evidence' = 'unknown';
      try {
        const closeoutView = buildMilestoneCloseout({
          project_db: input.project_db,
          project_id: projectId,
          milestone_id: r.milestone_id,
          run_id: r.run_id,
        });
        reviewEvidenceStatus = closeoutView.scores.business_outcome;
      } catch { /* fallback unknown if closeout schema absent */ }
      pendingDecisions.push({
        decision_kind: 'acceptance_presentation',
        id: r.presentation_id,
        project_id: projectId,
        run_id: r.run_id,
        title: `Milestone acceptance: ${r.milestone_id}`,
        summary:
          reviewEvidenceStatus === 'insufficient_evidence'
            ? `Candidate ${r.candidate_digest.slice(0, 19)} ready for Owner acceptance [insufficient_evidence]`
            : `Candidate ${r.candidate_digest.slice(0, 19)} ready for Owner acceptance`,
        locator: formatItemLocator({ project_id: projectId, milestone_id: r.milestone_id }),
        created_at: r.created_at,
        details: {
          milestone_id: r.milestone_id,
          challenge_id: r.challenge_id,
          candidate_digest: r.candidate_digest,
          expected_packages: JSON.parse(r.expected_packages_json),
          eligible_cards: eligibleCards,
          expires_at: r.expires_at,
          review_evidence_status: reviewEvidenceStatus,
          evidence_insufficient: reviewEvidenceStatus === 'insufficient_evidence',
        },
      });
    }
  }

  // 6b. Pending candidate reverification decisions: surface runs in `candidate_reverification_required`
  // with explicit `reverify` and `abandon_run` actions so runs never stall invisibly!
  if (tableExists(input.project_db, 'runs')) {
    const hasRunIdent = tableExists(input.project_db, 'run_identities');
    const reverifyRuns = input.project_db
      .prepare(
        hasRunIdent
          ? `SELECT r.run_id, r.created_at, ri.milestone_id
             FROM runs r
             LEFT JOIN run_identities ri ON ri.run_id = r.run_id
             WHERE r.project_id=? AND r.intent='running' AND r.wait_reason='candidate_reverification_required'
             ORDER BY r.created_at DESC`
          : `SELECT run_id, created_at, NULL AS milestone_id
             FROM runs
             WHERE project_id=? AND intent='running' AND wait_reason='candidate_reverification_required'
             ORDER BY created_at DESC`,
      )
      .all(projectId) as Array<{ run_id: string; created_at: string; milestone_id: string | null }>;

    for (const rr of reverifyRuns) {
      const milestoneId = rr.milestone_id ?? 'M1';
      let latestStale: {
        presentation_id: string;
        challenge_id: string;
        candidate_digest: string;
        scope_paths_json: string;
        expected_packages_json: string;
        decided_at: string | null;
        created_at: string;
      } | undefined;
      if (tableExists(input.project_db, 'acceptance_presentations')) {
        latestStale = input.project_db
          .prepare(
            `SELECT presentation_id, challenge_id, candidate_digest, scope_paths_json, expected_packages_json, decided_at, created_at
             FROM acceptance_presentations
             WHERE run_id=? AND status='stale'
             ORDER BY COALESCE(decided_at, created_at) DESC, rowid DESC
             LIMIT 1`,
          )
          .get(rr.run_id) as typeof latestStale;
      }
      pendingDecisions.push({
        decision_kind: 'candidate_reverification',
        id: rr.run_id,
        project_id: projectId,
        run_id: rr.run_id,
        title:
          uiLocale === 'zh-CN'
            ? `候选已变化，需要重新核验：${milestoneId}`
            : `Candidate changed — reverification required: ${milestoneId}`,
        summary:
          uiLocale === 'zh-CN'
            ? '授权范围内的文件在呈交过期后发生变化。请选择「重新核验」（按普通返工沿用原批准额度重跑冻结检查与独立审核）或「放弃本次运行」。'
            : 'Authorized candidate files changed after acceptance expiry. Choose Reverify (re-runs frozen checks and independent review under the original approval budget) or Abandon Run.',
        locator: formatItemLocator({ project_id: projectId, milestone_id: milestoneId }),
        created_at: latestStale?.decided_at ?? latestStale?.created_at ?? rr.created_at,
        details: {
          milestone_id: milestoneId,
          wait_reason: 'candidate_reverification_required',
          actions: ['reverify', 'abandon_run'],
          expired_presentation_id: latestStale?.presentation_id ?? null,
          expired_challenge_id: latestStale?.challenge_id ?? null,
          previous_candidate_digest: latestStale?.candidate_digest ?? null,
          scope_paths: latestStale ? JSON.parse(latestStale.scope_paths_json) : [],
          expected_packages: latestStale ? JSON.parse(latestStale.expected_packages_json) : [],
        },
      });
    }
  }

  if (tableExists(input.project_db, 'revision_proposals')) {
    const rows = input.project_db
      .prepare(
        `SELECT proposal_id, run_id, step_id, fault_key, facts_summary, recommended_fix, alternatives_json, impact_scope_json, created_at
         FROM revision_proposals WHERE project_id=? AND status='pending_owner' ORDER BY created_at ASC`,
      )
      .all(projectId) as {
        proposal_id: string;
        run_id: string;
        step_id: string;
        fault_key: string;
        facts_summary: string;
        recommended_fix: string;
        alternatives_json: string;
        impact_scope_json: string;
        created_at: string;
      }[];
    for (const r of rows) {
      pendingDecisions.push({
        decision_kind: 'revision_proposal',
        id: r.proposal_id,
        project_id: projectId,
        run_id: r.run_id,
        title: `Design revision proposal: ${r.step_id} (${r.fault_key})`,
        summary: r.recommended_fix,
        locator: formatItemLocator({ project_id: projectId, card_id: r.step_id }),
        created_at: r.created_at,
        details: {
          step_id: r.step_id,
          fault_key: r.fault_key,
          facts_summary: r.facts_summary,
          recommended_fix: r.recommended_fix,
          alternatives: JSON.parse(r.alternatives_json),
          impact_scope: JSON.parse(r.impact_scope_json),
        },
      });
    }
  }

  // 7. Host-tracked issues ("主持跟进"): project EVERY blocked step PLUS specific effects/holds/faults!
  const hostIssues: HostTrackedIssue[] = [];
  const coveredBlockedSteps = new Set<string>();
  if (latestRun) {
    if (tableExists(input.project_db, 'external_effect_obligations')) {
      const obs = input.project_db
        .prepare("SELECT obligation_id, step_id, target_key, effect_kind, created_at FROM external_effect_obligations WHERE run_id=? AND status='unresolved' ORDER BY created_at")
        .all(latestRun.run_id) as { obligation_id: string; step_id: string; target_key: string; effect_kind: string; created_at: string }[];
      for (const ob of obs) {
        timestamps.push(ob.created_at);
        coveredBlockedSteps.add(ob.step_id);
        hostIssues.push({
          issue_kind: 'unresolved_effect',
          id: ob.obligation_id,
          project_id: projectId,
          run_id: latestRun.run_id,
          step_id: ob.step_id,
          status: 'unresolved',
          summary: `Unresolved ${ob.effect_kind}: ${ob.target_key}`,
          locator: formatItemLocator({ project_id: projectId, card_id: ob.step_id }),
          updated_at: ob.created_at,
        });
      }
    }

    if (tableExists(input.project_db, 'account_window_holds')) {
      const holds = input.project_db
        .prepare("SELECT hold_id, account_group_id, reason, window_reset_at, affected_step_ids_json, created_at FROM account_window_holds WHERE run_id=? AND status='waiting' ORDER BY created_at")
        .all(latestRun.run_id) as { hold_id: string; account_group_id: string; reason: string; window_reset_at: string; affected_step_ids_json: string; created_at: string }[];
      for (const h of holds) {
        timestamps.push(h.created_at);
        const affected = JSON.parse(h.affected_step_ids_json) as string[];
        for (const sid of affected) coveredBlockedSteps.add(sid);
        hostIssues.push({
          issue_kind: 'account_window_wait',
          id: h.hold_id,
          project_id: projectId,
          run_id: latestRun.run_id,
          step_id: affected[0] ?? null,
          status: 'waiting',
          summary: `${h.reason} on ${h.account_group_id}; resumes at ${h.window_reset_at}`,
          locator: formatItemLocator({ project_id: projectId, card_id: affected[0] ?? null }),
          updated_at: h.created_at,
        });
      }
    }

    if (tableExists(input.project_db, 'fault_counters')) {
      const faults = input.project_db
        .prepare('SELECT logical_node_id, fault_key, consecutive_no_progress, adjudication_status, updated_at FROM fault_counters WHERE run_id=? AND consecutive_no_progress >= 2 ORDER BY updated_at DESC')
        .all(latestRun.run_id) as { logical_node_id: string; fault_key: string; consecutive_no_progress: number; adjudication_status: string; updated_at: string }[];
      for (const flt of faults) {
        timestamps.push(flt.updated_at);
        coveredBlockedSteps.add(flt.logical_node_id);
        hostIssues.push({
          issue_kind: 'repeated_fault',
          id: `${flt.logical_node_id}:${flt.fault_key}`,
          project_id: projectId,
          run_id: latestRun.run_id,
          step_id: flt.logical_node_id,
          status: flt.adjudication_status,
          summary: `Stopped after ${flt.consecutive_no_progress} no-progress rounds (${flt.fault_key}, adjudication=${flt.adjudication_status})`,
          locator: formatItemLocator({ project_id: projectId, card_id: flt.logical_node_id }),
          updated_at: flt.updated_at,
        });
      }
    }

    // ALSO surface EVERY ordinary blocked step (e.g. path_conflict, missing capability, etc.) so nothing disappears!
    if (tableExists(input.project_db, 'steps')) {
      const blockedRows = input.project_db
        .prepare("SELECT node_id, disposition FROM steps WHERE run_id=? AND lifecycle='blocked' ORDER BY node_id")
        .all(latestRun.run_id) as { node_id: string; disposition: string | null }[];
      for (const br of blockedRows) {
        if (coveredBlockedSteps.has(br.node_id)) continue;
        hostIssues.push({
          issue_kind: 'blocked_step',
          id: `blocked:${latestRun.run_id}:${br.node_id}`,
          project_id: projectId,
          run_id: latestRun.run_id,
          step_id: br.node_id,
          status: br.disposition ?? 'blocked',
          summary: `Step ${br.node_id} blocked (${br.disposition ?? 'awaiting host resolution'})`,
          locator: formatItemLocator({ project_id: projectId, card_id: br.node_id }),
          updated_at: latestRun.created_at,
        });
      }
    }
  }

  // 8. Project-scoped bilingual material bundle freshness (4-way ui_locale x design_language, ZERO model calls!).
  const bundleFreshness = computeBundleFreshness(input.project_db, projectId, uiLocale, designLanguage);

  // 9. Collapsible 4-level plan tree with stable exact locators.
  const planTree: PlanTreeNode = {
    kind: 'project',
    id: projectId,
    title: progress.title,
    locator: formatItemLocator({ project_id: projectId }),
    percent: progress.percent,
    status: latestRun?.intent ?? 'idle',
    children: progress.milestones.map((m) => ({
      kind: 'milestone' as const,
      id: m.milestone_id,
      title: m.title,
      locator: formatItemLocator({ project_id: projectId, milestone_id: m.milestone_id }),
      percent: m.percent,
      status: m.acceptance_status,
      milestone_kind: m.milestone_kind,
      children: m.packages.map((p) => ({
        kind: 'package' as const,
        id: p.package_id,
        title: p.title,
        locator: formatItemLocator({ project_id: projectId, milestone_id: m.milestone_id, package_id: p.package_id }),
        percent: p.percent,
        status: p.empty ? 'empty' : p.accepted_cards === p.total_cards ? 'accepted' : 'in_progress',
        children: p.cards.map((c) => ({
          kind: 'card' as const,
          id: c.card_id,
          title: c.title,
          locator: formatItemLocator({ project_id: projectId, milestone_id: m.milestone_id, package_id: p.package_id, card_id: c.card_id }),
          percent: c.percent,
          status: c.formally_accepted ? 'accepted' : c.lifecycle,
          deliverable_summary: c.deliverable_summary,
          children: [],
        })),
      })),
    })),
  };

  return {
    project_id: projectId,
    title: hierarchy.title,
    purpose: hierarchy.purpose ?? '',
    background: hierarchy.background ?? '',
    ui_locale: uiLocale,
    design_language: designLanguage,
    source_updated_at: maxTimestamp(timestamps),
    active_run: latestRun
      ? {
          run_id: latestRun.run_id,
          intent: latestRun.intent,
          wait_reason: latestRun.wait_reason,
          created_at: latestRun.created_at,
        }
      : null,
    progress,
    control_binding: activeBinding ?? null,
    worker_sessions: workerSessions,
    pending_decisions: pendingDecisions,
    host_tracked_issues: hostIssues,
    bundle_freshness: bundleFreshness,
    plan_tree: planTree,
  };
}

function loadRegisteredHierarchy(
  project_db: Database.Database,
  projectId: string,
  acceptedMilestones: Set<string>,
): ProjectHierarchyDefinition | null {
  const hasHeads = tableExists(project_db, 'definition_heads');
  const hasRevs = tableExists(project_db, 'definition_revisions');
  if (!hasRevs) return null;

  const headRows = hasHeads
    ? (project_db
        .prepare(
          `SELECT dr.entity_id, dr.parent_id, dr.body
           FROM definition_heads dh
           JOIN definition_revisions dr ON dr.entity_id = dh.entity_id AND dr.revision = dh.head_revision
           ORDER BY dr.state_version ASC, dr.entity_id ASC`,
        )
        .all() as { entity_id: string; parent_id: string | null; body: string }[])
    : [];

  // Identify historical imports from `baseline_imports` (even when not yet re-published into `definition_heads`!).
  const importedMilestoneIds = new Set<string>();
  const extraRows: { entity_id: string; parent_id: string | null; body: string }[] = [];
  const seenEntityIds = new Set(headRows.map((r) => r.entity_id));

  if (tableExists(project_db, 'baseline_imports')) {
    const impRows = project_db
      .prepare('SELECT milestone_id FROM baseline_imports WHERE project_id=?')
      .all(projectId) as { milestone_id: string }[];
    for (const ir of impRows) importedMilestoneIds.add(ir.milestone_id);

    if (importedMilestoneIds.size > 0) {
      const latestRevs = project_db
        .prepare(
          `SELECT dr.entity_id, dr.parent_id, dr.body
           FROM definition_revisions dr
           INNER JOIN (
             SELECT entity_id, MAX(revision) AS max_rev FROM definition_revisions GROUP BY entity_id
           ) latest ON latest.entity_id = dr.entity_id AND latest.max_rev = dr.revision
           ORDER BY dr.state_version ASC, dr.entity_id ASC`,
        )
        .all() as { entity_id: string; parent_id: string | null; body: string }[];
      const importedPkgIds = new Set<string>();
      for (const r of latestRevs) {
        if (importedMilestoneIds.has(r.entity_id) && !seenEntityIds.has(r.entity_id)) {
          seenEntityIds.add(r.entity_id);
          extraRows.push(r);
        }
      }
      for (const r of latestRevs) {
        if (r.parent_id && importedMilestoneIds.has(r.parent_id)) {
          importedPkgIds.add(r.entity_id);
          if (!seenEntityIds.has(r.entity_id)) {
            seenEntityIds.add(r.entity_id);
            extraRows.push(r);
          }
        }
      }
      for (const r of latestRevs) {
        if (r.parent_id && importedPkgIds.has(r.parent_id) && !seenEntityIds.has(r.entity_id)) {
          seenEntityIds.add(r.entity_id);
          extraRows.push(r);
        }
      }
    }
  }

  // Also recognize inserted revision milestones linked from adopted/recorded revision_proposals!
  const insertedRevisionMilestoneIds = new Set<string>();
  if (tableExists(project_db, 'revision_proposals')) {
    const propRows = project_db
      .prepare('SELECT impact_scope_json FROM revision_proposals WHERE project_id=?')
      .all(projectId) as { impact_scope_json: string }[];
    for (const pr of propRows) {
      try {
        const chg = JSON.parse(pr.impact_scope_json) as {
          inserted_milestone_id?: string;
          milestone_id?: string;
          milestone_kind?: string;
        };
        if (typeof chg.inserted_milestone_id === 'string' && chg.inserted_milestone_id) {
          insertedRevisionMilestoneIds.add(chg.inserted_milestone_id);
        } else if (chg.milestone_kind === 'inserted_revision' && typeof chg.milestone_id === 'string') {
          insertedRevisionMilestoneIds.add(chg.milestone_id);
        }
      } catch { /* ignore */ }
    }
  }

  const rows = [...headRows, ...extraRows];
  if (rows.length === 0) return null;

  let foundProjectRoot = false;
  let projectTitle = `Project ${projectId.slice(0, 8)}`;
  let projectPurpose = '';
  let projectBackground = '';
  const milestones: Array<{ id: string; title: string; milestone_kind: MilestoneKind }> = [];
  const packagesByMs = new Map<string, Array<{ id: string; title: string }>>();
  const cardsByPkg = new Map<string, Array<{ id: string; title: string; deliverable_summary?: string | null }>>();

  for (const r of rows) {
    let parsed: {
      kind?: string;
      display_id?: string;
      title?: string;
      purpose?: string;
      background?: string;
      deliverable_summary?: string | null;
      milestone_kind?: unknown;
      provenance?: Array<{ source_kind?: string; origin_entity_id?: string | null; origin_revision?: string | null }>;
    };
    try {
      parsed = JSON.parse(r.body);
    } catch {
      continue;
    }
    const kind = parsed.kind;
    if (kind === 'project') {
      foundProjectRoot = true;
      projectTitle = parsed.title ?? projectTitle;
      projectPurpose = parsed.purpose ?? projectPurpose;
      projectBackground = parsed.background ?? projectBackground;
    } else if (kind === 'milestone') {
      let milestoneKind: MilestoneKind = 'primary';
      if (importedMilestoneIds.has(r.entity_id)) {
        milestoneKind = 'historical_import';
      } else if (
        parsed.milestone_kind === 'primary' ||
        parsed.milestone_kind === 'inserted_revision' ||
        parsed.milestone_kind === 'historical_import'
      ) {
        milestoneKind = parsed.milestone_kind;
      } else if (
        Array.isArray(parsed.provenance) &&
        parsed.provenance.some((p) => p?.source_kind === 'baseline_import' || p?.source_kind === 'legacy')
      ) {
        milestoneKind = 'historical_import';
      } else if (
        insertedRevisionMilestoneIds.has(r.entity_id) ||
        (Array.isArray(parsed.provenance) &&
          parsed.provenance.some(
            (p) =>
              typeof p?.origin_revision === 'string' &&
              /^(?:inserted_revision|revision_milestone|revision)(?:[:/_-]|$)/i.test(p.origin_revision.trim()),
          )) ||
        (typeof parsed.display_id === 'string' && /^(?:REV|REVISION|INSERTED)[-_]/i.test(parsed.display_id.trim()))
      ) {
        milestoneKind = 'inserted_revision';
      }
      milestones.push({ id: r.entity_id, title: parsed.title ?? r.entity_id, milestone_kind: milestoneKind });
    } else if (kind === 'package' && r.parent_id) {
      const list = packagesByMs.get(r.parent_id) ?? [];
      list.push({ id: r.entity_id, title: parsed.title ?? r.entity_id });
      packagesByMs.set(r.parent_id, list);
    } else if (kind === 'card' && r.parent_id) {
      const list = cardsByPkg.get(r.parent_id) ?? [];
      list.push({ id: r.entity_id, title: parsed.title ?? r.entity_id, deliverable_summary: parsed.deliverable_summary ?? null });
      cardsByPkg.set(r.parent_id, list);
    }
  }
  if (milestones.length === 0 && !foundProjectRoot) return null;

  return {
    project_id: projectId,
    title: projectTitle,
    purpose: projectPurpose,
    background: projectBackground,
    milestones: milestones.map((m) => ({
      milestone_id: m.id,
      title: m.title,
      milestone_kind: m.milestone_kind,
      formally_accepted: acceptedMilestones.has(m.id),
      packages: (packagesByMs.get(m.id) ?? []).map((p) => ({
        package_id: p.id,
        title: p.title,
        cards: (cardsByPkg.get(p.id) ?? []).map((c) => ({
          card_id: c.id,
          step_id: c.id,
          title: c.title,
          deliverable_summary: c.deliverable_summary ?? null,
        })),
      })),
    })),
  };
}

function computePlanBundleFreshnessFallback(
  project_db: Database.Database,
  project_id: string,
  uiLocale: Locale,
  designLanguage: Locale,
): BilingualBundleFreshness {
  if (tableExists(project_db, 'runs')) {
    const candidates = project_db
      .prepare('SELECT run_id, frozen_body FROM runs WHERE project_id=? ORDER BY created_at DESC LIMIT 15')
      .all(project_id) as Array<{ run_id: string; frozen_body: string }>;
    for (const c of candidates) {
      let parsed: ParsedDeliveryPlanLike | null = null;
      try {
        parsed = JSON.parse(c.frozen_body) as ParsedDeliveryPlanLike;
      } catch {
        continue;
      }
      if (parsed && Array.isArray(parsed.cards) && parsed.cards.length > 0) {
        const res = resolveAtomicPlanLocalization(project_db, c.run_id, parsed, designLanguage);
        return {
          ui_locale: uiLocale,
          design_language: designLanguage,
          available_languages: res.available_languages,
          bundle_id: res.bundle_id,
          bundle_digest: res.bundle_digest,
          freshness: res.bilingual_complete ? 'fresh' : 'untranslated',
          model_calls_triggered: 0,
        };
      }
    }
  }
  return {
    ui_locale: uiLocale,
    design_language: designLanguage,
    available_languages: [],
    bundle_id: null,
    bundle_digest: null,
    freshness: 'no_bundle',
    model_calls_triggered: 0,
  };
}

function computeBundleFreshness(
  project_db: Database.Database,
  project_id: string,
  uiLocale: Locale,
  designLanguage: Locale,
): BilingualBundleFreshness {
  if (!tableExists(project_db, 'design_bundles')) {
    return computePlanBundleFreshnessFallback(project_db, project_id, uiLocale, designLanguage);
  }
  const latest = project_db
    .prepare('SELECT bundle_id, digest, body, translations, state_version FROM design_bundles WHERE project_id=? ORDER BY state_version DESC LIMIT 1')
    .get(project_id) as { bundle_id: string; digest: string; body: string; translations: string; state_version: number } | undefined;

  if (!latest) {
    return computePlanBundleFreshnessFallback(project_db, project_id, uiLocale, designLanguage);
  }

  let selectedLanguages: Locale[] = [];
  let sourceRevisions: Array<{ id?: string; revision?: number }> = [];
  try {
    const parsedBody = JSON.parse(latest.body) as { selected_languages?: Locale[]; source_revisions?: Array<{ id?: string; revision?: number }> };
    if (Array.isArray(parsedBody.selected_languages)) {
      selectedLanguages = parsedBody.selected_languages.filter((l): l is Locale => l === 'en' || l === 'zh-CN');
    }
    if (Array.isArray(parsedBody.source_revisions)) {
      sourceRevisions = parsedBody.source_revisions;
    }
  } catch { /* ignore */ }

  let parsedTranslations: Record<string, unknown> | unknown[] = {};
  try {
    parsedTranslations = JSON.parse(latest.translations);
  } catch { /* ignore */ }

  // Project-scoped staleness check: check ONLY definition_heads belonging to this bundle/project!
  let isStale = false;
  if (tableExists(project_db, 'definition_heads')) {
    if (sourceRevisions.length > 0) {
      for (const ref of sourceRevisions) {
        if (!ref.id) continue;
        const head = project_db
          .prepare('SELECT head_revision, state_version FROM definition_heads WHERE entity_id=?')
          .get(ref.id) as { head_revision: number; state_version: number } | undefined;
        if (head && (head.state_version > latest.state_version || (ref.revision !== undefined && head.head_revision > ref.revision))) {
          isStale = true;
          break;
        }
      }
    } else {
      const newer = project_db
        .prepare(
          `SELECT 1 AS ok FROM definition_heads dh
           JOIN design_bundles db ON db.bundle_id = dh.bundle_id
           WHERE db.project_id = ? AND dh.state_version > ? LIMIT 1`,
        )
        .get(project_id, latest.state_version);
      isStale = Boolean(newer);
    }
  }

  // Verify translation availability for `designLanguage` (either source language matches OR translations carry that locale!).
  const declaredLang = selectedLanguages.includes(designLanguage);
  let translationPresent = declaredLang;
  if (declaredLang && selectedLanguages.length > 1) {
    // When multi-language bundle is declared, verify `translations` actually includes entries for non-primary language if populated.
    if (Array.isArray(parsedTranslations) && parsedTranslations.length > 0) {
      const hasEntryForLang = parsedTranslations.some(
        (t) => t && typeof t === 'object' && (t as { locale?: string }).locale === designLanguage,
      );
      if (designLanguage !== selectedLanguages[0] && !hasEntryForLang) {
        translationPresent = false;
      }
    } else if (parsedTranslations && typeof parsedTranslations === 'object' && !Array.isArray(parsedTranslations) && Object.keys(parsedTranslations).length > 0) {
      if (designLanguage !== selectedLanguages[0] && !Object.hasOwn(parsedTranslations, designLanguage)) {
        translationPresent = false;
      }
    }
  }

  const freshness: BilingualBundleFreshness['freshness'] = isStale
    ? 'stale'
    : translationPresent
      ? 'fresh'
      : 'untranslated';

  return {
    ui_locale: uiLocale,
    design_language: designLanguage,
    available_languages: selectedLanguages,
    bundle_id: latest.bundle_id,
    bundle_digest: latest.digest,
    freshness,
    model_calls_triggered: 0,
  };
}
