import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type Database from 'better-sqlite3';
import {
  evaluatePlanBilingualCompleteness,
  type LocalizedCardEntry,
  type LocalizedTitleEntry,
} from '../application/autonomous-runner-plan.ts';
import { resolveAtomicPlanLocalization, type LocalizedReviewBundleEntry } from '../application/progress.ts';
import { evaluateReviewVerdictBilingualCompleteness } from '../application/verification.ts';
import type { ReviewVerdictLocalizedMap } from '../domain/execution/adapters.ts';
import { formatItemLocator } from '../domain/progress/metrics.ts';
import type { Locale } from '../locales/messages.ts';
import { canonicalDigest } from '../protocol/canonical-json.ts';
import { ProtocolError } from '../protocol/errors.ts';
import { SECRET_MARKERS } from '../release/leak-scan.ts';
import { atomic } from '../storage/project-store.ts';
import type { ManagedProjectHandle, ProjectSettingsProjection } from './multi-project-hub.ts';

function tableExists(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

interface ParsedPlanBody {
  kind?: string;
  milestone_id?: string;
  title?: string;
  plan_digest?: string;
  design_content_languages?: string[];
  localized?: Partial<Record<string, LocalizedTitleEntry>>;
  worker_adapter_id?: string;
  internal_reviewer_adapter_id?: string;
  account_group_id?: string;
  budget_limit_units?: number;
  packages?: string[];
  package_specs?: Array<{
    package_id?: string;
    title?: string;
    localized?: Partial<Record<string, LocalizedTitleEntry>>;
    integration_checks?: Array<{
      id?: string;
      executable?: string;
      argv?: string[];
      timeout_seconds?: number;
      network_policy?: string;
    }>;
  }>;
  cards?: Array<{
    card_id?: string;
    step_id?: string;
    package_id?: string;
    title?: string;
    localized?: Partial<Record<string, LocalizedCardEntry>>;
    mode?: string;
    depends_on?: string[];
    allowed_paths?: string[];
    extra_readonly_paths?: string[];
    model?: string;
    max_repair_rounds?: number;
    initial_prompt?: string;
    review_prompt?: string;
    checks?: Array<{
      id?: string;
      executable?: string;
      argv?: string[];
      timeout_seconds?: number;
      network_policy?: string;
    }>;
  }>;
}

export interface RuntimeTelemetryProjection {
  workspace_name: string;
  workspace_path: string;
  running_tasks: number;
  ready_tasks: number;
  blocked_tasks: number;
  completed_tasks: number;
  pending_tasks: number;
  total_tasks: number;
  writing_attempts_limit: number;
  total_active_operations_limit: number;
  budget_settled: number;
  budget_held: number;
  budget_used: number;
  budget_limit: number | null;
  worker_adapter_id: string | null;
  internal_reviewer_adapter_id: string | null;
  account_group_id: string | null;
  seats: {
    internal_review_enabled: boolean;
    external_reviewers_total: number;
    external_reviewers_enabled: number;
    active_worker_sessions: number;
    closed_worker_sessions: number;
    adapters_ready: number;
    adapters_total: number;
  };
}

const SYNTHETIC_PROBE_MILESTONES = new Set([
  'CLI-QUALIFICATION',
  'AGY-CLI-QUALIFICATION',
  'AGY-CLI-DIAGNOSTIC',
]);

export function buildRuntimeTelemetry(
  handle: ManagedProjectHandle,
  settings: ProjectSettingsProjection,
  capabilityReports: readonly unknown[],
): RuntimeTelemetryProjection {
  const db = handle.project_db;
  const wsName = basename(handle.project_root || '') || `Project ${handle.project_id.slice(0, 8)}`;

  let latestRun: { run_id: string; frozen_body: string } | undefined;
  if (tableExists(db, 'runs')) {
    const hasRunIdent = tableExists(db, 'run_identities');
    const candidates = db
      .prepare(
        hasRunIdent
          ? `SELECT r.run_id, r.frozen_body, ri.milestone_id
             FROM runs r
             LEFT JOIN run_identities ri ON ri.run_id = r.run_id
             WHERE r.project_id=?
             ORDER BY r.created_at DESC LIMIT 15`
          : 'SELECT run_id, frozen_body, NULL AS milestone_id FROM runs WHERE project_id=? ORDER BY created_at DESC LIMIT 15',
      )
      .all(handle.project_id) as Array<{ run_id: string; frozen_body: string; milestone_id: string | null }>;
    latestRun =
      candidates.find((c) => {
        const p = safeJsonParse<ParsedPlanBody>(c.frozen_body, {});
        return Array.isArray(p.cards) && p.cards.length > 0;
      }) ??
      candidates.find((c) => !c.milestone_id || !SYNTHETIC_PROBE_MILESTONES.has(c.milestone_id)) ??
      candidates[0];
  }

  let running = 0;
  let ready = 0;
  let blocked = 0;
  let completed = 0;
  let pending = 0;
  if (latestRun && tableExists(db, 'steps')) {
    const rows = db.prepare('SELECT lifecycle FROM steps WHERE run_id=?').all(latestRun.run_id) as Array<{ lifecycle: string }>;
    for (const r of rows) {
      if (r.lifecycle === 'running') running += 1;
      else if (r.lifecycle === 'ready') ready += 1;
      else if (r.lifecycle === 'blocked') blocked += 1;
      else if (r.lifecycle === 'completed') completed += 1;
      else pending += 1;
    }
  }

  let activeWorkerSessions = 0;
  let closedWorkerSessions = 0;
  if (latestRun && tableExists(db, 'execution_sessions')) {
    const esRows = db
      .prepare('SELECT status, COUNT(*) AS cnt FROM execution_sessions WHERE run_id=? GROUP BY status')
      .all(latestRun.run_id) as Array<{ status: string; cnt: number }>;
    for (const r of esRows) {
      if (r.status === 'closed') closedWorkerSessions += Number(r.cnt);
      else activeWorkerSessions += Number(r.cnt);
    }
  }

  let budgetSettled = 0;
  let budgetHeld = 0;
  if (latestRun && tableExists(db, 'budget_reservations')) {
    const rows = db
      .prepare('SELECT status, COUNT(*) AS cnt FROM budget_reservations WHERE run_id=? GROUP BY status')
      .all(latestRun.run_id) as Array<{ status: string; cnt: number }>;
    for (const r of rows) {
      if (r.status === 'settled') budgetSettled = Number(r.cnt);
      else if (r.status === 'held') budgetHeld = Number(r.cnt);
    }
  }

  const parsedPlan = latestRun ? safeJsonParse<ParsedPlanBody>(latestRun.frozen_body, {}) : {};
  const writeLimit = Number(
    settings.project_overrides.writing_attempts_per_project ??
      settings.machine_defaults.writing_attempts_per_project ??
      1,
  );
  const totalLimit = Number(
    settings.machine_defaults.total_active_operations ?? 4,
  );

  const capList = Array.isArray(capabilityReports) ? capabilityReports : [];
  const adaptersReady = capList.filter((c) => {
    if (!c || typeof c !== 'object') return false;
    const rec = c as { available?: boolean; probe?: { available?: boolean }; evaluation?: { execution_ready?: boolean; available?: boolean } };
    return rec.evaluation?.execution_ready === true || rec.probe?.available === true || rec.available === true;
  }).length;

  return {
    workspace_name: wsName,
    workspace_path: handle.project_root,
    running_tasks: running,
    ready_tasks: ready,
    blocked_tasks: blocked,
    completed_tasks: completed,
    pending_tasks: pending,
    total_tasks: running + ready + blocked + completed + pending,
    writing_attempts_limit: Number.isFinite(writeLimit) ? writeLimit : 1,
    total_active_operations_limit: Number.isFinite(totalLimit) ? totalLimit : 4,
    budget_settled: budgetSettled,
    budget_held: budgetHeld,
    budget_used: budgetSettled + budgetHeld,
    budget_limit: typeof parsedPlan.budget_limit_units === 'number' ? parsedPlan.budget_limit_units : null,
    worker_adapter_id: typeof parsedPlan.worker_adapter_id === 'string' ? parsedPlan.worker_adapter_id : null,
    internal_reviewer_adapter_id:
      typeof parsedPlan.internal_reviewer_adapter_id === 'string' ? parsedPlan.internal_reviewer_adapter_id : null,
    account_group_id: typeof parsedPlan.account_group_id === 'string' ? parsedPlan.account_group_id : null,
    seats: {
      internal_review_enabled: true,
      external_reviewers_total: settings.external_reviewer_pool.length,
      external_reviewers_enabled: settings.external_reviewer_pool.filter((r) => r.enabled).length,
      active_worker_sessions: activeWorkerSessions,
      closed_worker_sessions: closedWorkerSessions,
      adapters_ready: adaptersReady,
      adapters_total: capList.length,
    },
  };
}

export function buildPlanNodeDetails(
  handle: ManagedProjectHandle,
  designLanguage: Locale = 'en',
): Record<string, Record<string, unknown>> {
  const db = handle.project_db;
  const projectId = handle.project_id;
  const details: Record<string, Record<string, unknown>> = {};
  const wsName = basename(handle.project_root || '') || `Project ${projectId.slice(0, 8)}`;

  if (!tableExists(db, 'runs') || !tableExists(db, 'run_identities')) {
    details[formatItemLocator({ project_id: projectId })] = {
      kind: 'project',
      project_id: projectId,
      workspace_name: wsName,
      workspace_path: handle.project_root,
      milestones_count: 0,
    };
    return details;
  }

  const runRows = db
    .prepare(
      `SELECT ri.milestone_id, r.run_id, r.approval_id, r.intent, r.wait_reason, r.frozen_body, r.created_at
       FROM runs r
       JOIN run_identities ri ON ri.run_id = r.run_id
       WHERE r.project_id = ?
       ORDER BY r.created_at ASC`,
    )
    .all(projectId) as Array<{
      milestone_id: string;
      run_id: string;
      approval_id: string;
      intent: string;
      wait_reason: string | null;
      frozen_body: string;
      created_at: string;
    }>;

  const latestByMs = new Map<string, (typeof runRows)[number]>();
  for (const row of runRows) latestByMs.set(row.milestone_id, row);

  const syntheticProbes = new Set(['CLI-QUALIFICATION', 'AGY-CLI-QUALIFICATION', 'AGY-CLI-DIAGNOSTIC']);
  const usageByAttempt = new Map<string, { duration_ms: number | null; total_tokens: number | null; meter_source: string | null; worker_status: string | null }>();
  if (tableExists(db, 'usage_entries')) {
    const uRows = db
      .prepare("SELECT collected_attempt_id, observation, details FROM usage_entries WHERE kind='meter'")
      .all() as Array<{ collected_attempt_id: string; observation: string; details: string }>;
    for (const u of uRows) {
      const obs = safeJsonParse<{ total_tokens?: number | null; meter_source?: string | null }>(u.observation, {});
      const det = safeJsonParse<{ duration_ms?: number | null; worker_status?: string | null }>(u.details, {});
      usageByAttempt.set(u.collected_attempt_id, {
        duration_ms: typeof det.duration_ms === 'number' ? det.duration_ms : null,
        total_tokens: typeof obs.total_tokens === 'number' ? obs.total_tokens : null,
        meter_source: typeof obs.meter_source === 'string' ? obs.meter_source : null,
        worker_status: typeof det.worker_status === 'string' ? det.worker_status : null,
      });
    }
  }

  let totalSettledAll = 0;
  let totalHeldAll = 0;
  if (tableExists(db, 'budget_reservations')) {
    const br = db.prepare('SELECT status, COUNT(*) AS cnt FROM budget_reservations GROUP BY status').all() as Array<{ status: string; cnt: number }>;
    for (const r of br) {
      if (r.status === 'settled') totalSettledAll = Number(r.cnt);
      else if (r.status === 'held') totalHeldAll = Number(r.cnt);
    }
  }

  let userMilestonesCount = 0;
  let latestActiveRunId: string | null = null;

  for (const [msId, run] of latestByMs.entries()) {
    const plan = safeJsonParse<ParsedPlanBody>(run.frozen_body, {});
    const stepRows = tableExists(db, 'steps')
      ? (db.prepare('SELECT node_id, lifecycle, active_attempt_id, disposition FROM steps WHERE run_id=?').all(run.run_id) as Array<{
          node_id: string;
          lifecycle: string;
          active_attempt_id: string | null;
          disposition: string | null;
        }>)
      : [];
    if (stepRows.length === 0 && syntheticProbes.has(msId)) continue;
    userMilestonesCount += 1;
    latestActiveRunId = run.run_id;

    const stepMap = new Map(stepRows.map((s) => [s.node_id, s]));

    let msSettled = 0;
    let msHeld = 0;
    if (tableExists(db, 'budget_reservations')) {
      const br = db
        .prepare('SELECT status, COUNT(*) AS cnt FROM budget_reservations WHERE run_id=? GROUP BY status')
        .all(run.run_id) as Array<{ status: string; cnt: number }>;
      for (const r of br) {
        if (r.status === 'settled') msSettled = Number(r.cnt);
        else if (r.status === 'held') msHeld = Number(r.cnt);
      }
    }

    const latestPres = tableExists(db, 'acceptance_presentations')
      ? (db
          .prepare('SELECT presentation_id, challenge_id, candidate_digest, status, expires_at, created_at, decided_at FROM acceptance_presentations WHERE run_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1')
          .get(run.run_id) as Record<string, unknown> | undefined)
      : undefined;

    const pkgSpecs = Array.isArray(plan.package_specs) ? plan.package_specs : [];
    const cards = Array.isArray(plan.cards) ? plan.cards : [];
    const locRes = resolveAtomicPlanLocalization(db, run.run_id, plan, designLanguage);
    const enMsTitle = plan.title ?? msId;

    details[formatItemLocator({ project_id: projectId, milestone_id: msId })] = {
      kind: 'milestone',
      milestone_id: msId,
      title: locRes.milestone_title ?? enMsTitle,
      en_title: enMsTitle,
      active_language: locRes.active_language,
      requested_language: designLanguage,
      available_languages: locRes.available_languages,
      bilingual_complete: locRes.bilingual_complete,
      missing_bilingual_fields: locRes.missing_fields,
      run_id: run.run_id,
      approval_id: run.approval_id,
      intent: run.intent,
      wait_reason: run.wait_reason,
      created_at: run.created_at,
      plan_digest: plan.plan_digest ?? null,
      worker_adapter_id: plan.worker_adapter_id ?? null,
      internal_reviewer_adapter_id: plan.internal_reviewer_adapter_id ?? null,
      account_group_id: plan.account_group_id ?? null,
      budget_limit_units: typeof plan.budget_limit_units === 'number' ? plan.budget_limit_units : null,
      reservations_settled: msSettled,
      reservations_held: msHeld,
      packages_count: pkgSpecs.length || (plan.packages?.length ?? 0),
      cards_count: cards.length || stepRows.length,
      latest_presentation: latestPres ?? null,
    };

    const pkgIntegrations = new Map<string, Record<string, unknown>>();
    if (tableExists(db, 'package_integrations')) {
      const rows = db
        .prepare('SELECT integration_id, package_id, status, recorded_at FROM package_integrations WHERE run_id=? ORDER BY recorded_at ASC, rowid ASC')
        .all(run.run_id) as Array<{ integration_id: string; package_id: string; status: string; recorded_at: string }>;
      for (const r of rows) pkgIntegrations.set(r.package_id, r);
    }

    const attemptsByStep = new Map<string, Array<Record<string, unknown>>>();
    if (tableExists(db, 'attempts')) {
      const aRows = db
        .prepare('SELECT attempt_id, step_id, status, created_at FROM attempts WHERE run_id=? ORDER BY created_at ASC')
        .all(run.run_id) as Array<{ attempt_id: string; step_id: string; status: string; created_at: string }>;
      for (const a of aRows) {
        const u = usageByAttempt.get(a.attempt_id);
        const list = attemptsByStep.get(a.step_id) ?? [];
        list.push({
          attempt_id: a.attempt_id,
          status: a.status,
          created_at: a.created_at,
          duration_ms: u?.duration_ms ?? null,
          total_tokens: u?.total_tokens ?? null,
          meter_source: u?.meter_source ?? null,
          worker_status: u?.worker_status ?? null,
        });
        attemptsByStep.set(a.step_id, list);
      }
    }

    const verifByAttempt = new Map<string, Record<string, unknown>>();
    if (tableExists(db, 'verification_receipts')) {
      const vRows = db
        .prepare('SELECT verification_id, attempt_id, candidate_digest, passed, summary, recorded_at FROM verification_receipts WHERE run_id=? ORDER BY recorded_at ASC')
        .all(run.run_id) as Array<{ verification_id: string; attempt_id: string; candidate_digest: string; passed: number; summary: string | null; recorded_at: string }>;
      for (const v of vRows) {
        verifByAttempt.set(v.attempt_id, {
          verification_id: v.verification_id,
          attempt_id: v.attempt_id,
          candidate_digest: v.candidate_digest,
          passed: Boolean(v.passed),
          summary: v.summary,
          recorded_at: v.recorded_at,
        });
      }
    }

    const reviewsByCard = new Map<string, Array<Record<string, unknown>>>();
    if (tableExists(db, 'review_receipts')) {
      const cols = (db.prepare('PRAGMA table_info(review_receipts)').all() as Array<{ name: string }>).map((c) => c.name);
      const hasVerdictJson = cols.includes('verdict_json');
      const rRows = db
        .prepare(
          hasVerdictJson
            ? 'SELECT review_id, card_id, stage, reviewer_adapter_id, outcome, summary, verdict_json, recorded_at FROM review_receipts WHERE run_id=? ORDER BY recorded_at ASC'
            : 'SELECT review_id, card_id, stage, reviewer_adapter_id, outcome, summary, NULL AS verdict_json, recorded_at FROM review_receipts WHERE run_id=? ORDER BY recorded_at ASC',
        )
        .all(run.run_id) as Array<{
          review_id: string;
          card_id: string;
          stage: string;
          reviewer_adapter_id: string;
          outcome: string;
          summary: string | null;
          verdict_json: string | null;
          recorded_at: string;
        }>;
      for (const r of rRows) {
        const vj = safeJsonParse<{
          findings?: Array<{ severity?: string; title?: string; detail?: string; file?: string; line?: number | null }>;
          localized?: ReviewVerdictLocalizedMap | null;
          duration_ms?: number;
          usage?: { total_tokens?: number | null };
          isolation_evidence?: { read_deny_mechanism?: string; mode?: string };
        }>(r.verdict_json, {});
        const rawFindings = Array.isArray(vj.findings) ? vj.findings : [];
        const nativeZh = vj.localized?.['zh-CN'] ?? null;
        const sidecarZh = locRes.reviews.get(r.review_id) ?? null;
        const candidateZh = nativeZh ?? sidecarZh;
        const candidateLocalized: ReviewVerdictLocalizedMap | null = candidateZh ? { 'zh-CN': candidateZh } : null;
        const reviewLocReport = evaluateReviewVerdictBilingualCompleteness(
          { summary: r.summary, findings: rawFindings, localized: candidateLocalized },
          ['en', designLanguage],
        );
        const useLocalizedReview = designLanguage !== 'en' && reviewLocReport.atomic_complete && Boolean(candidateZh);
        const projectedFindings = rawFindings.map((f, idx) => {
          const locF = useLocalizedReview ? candidateZh?.findings?.[idx] : undefined;
          return {
            ...f,
            title: locF?.title?.trim() || f.title || '',
            detail: locF?.detail?.trim() || f.detail || '',
            en_title: f.title || '',
            en_detail: f.detail || '',
          };
        });
        const list = reviewsByCard.get(r.card_id) ?? [];
        list.push({
          review_id: r.review_id,
          stage: r.stage,
          reviewer_adapter_id: r.reviewer_adapter_id,
          outcome: r.outcome,
          summary: useLocalizedReview && candidateZh?.summary?.trim() ? candidateZh.summary.trim() : r.summary,
          en_summary: r.summary,
          findings: projectedFindings,
          active_language: useLocalizedReview ? designLanguage : 'en',
          requested_language: designLanguage,
          bilingual_complete: designLanguage === 'en' ? true : reviewLocReport.atomic_complete,
          missing_bilingual_fields: designLanguage === 'en' ? [] : reviewLocReport.missing_fields,
          duration_ms: typeof vj.duration_ms === 'number' ? vj.duration_ms : null,
          total_tokens: typeof vj.usage?.total_tokens === 'number' ? vj.usage.total_tokens : null,
          isolation_mechanism: vj.isolation_evidence?.read_deny_mechanism ?? vj.isolation_evidence?.mode ?? null,
          recorded_at: r.recorded_at,
        });
        reviewsByCard.set(r.card_id, list);
      }
    }

    const promoByCard = new Map<string, Record<string, unknown>>();
    if (tableExists(db, 'promotions')) {
      const pRows = db
        .prepare('SELECT promotion_id, card_id, phase, candidate_digest, applied_paths_json, updated_at FROM promotions WHERE run_id=? ORDER BY updated_at ASC')
        .all(run.run_id) as Array<{ promotion_id: string; card_id: string; phase: string; candidate_digest: string; applied_paths_json: string; updated_at: string }>;
      for (const p of pRows) {
        promoByCard.set(p.card_id, {
          promotion_id: p.promotion_id,
          phase: p.phase,
          candidate_digest: p.candidate_digest,
          applied_paths: safeJsonParse<string[]>(p.applied_paths_json, []),
          updated_at: p.updated_at,
        });
      }
    }

    const pkgIds = new Set<string>();
    for (const ps of pkgSpecs) if (ps.package_id) pkgIds.add(ps.package_id);
    for (const c of cards) if (c.package_id) pkgIds.add(c.package_id);
    for (const pid of pkgIds) {
      const spec = pkgSpecs.find((p) => p.package_id === pid);
      const pkgCards = cards.filter((c) => c.package_id === pid);
      const enPkgTitle = spec?.title ?? pid;
      details[formatItemLocator({ project_id: projectId, milestone_id: msId, package_id: pid })] = {
        kind: 'package',
        package_id: pid,
        milestone_id: msId,
        title: locRes.package_titles.get(pid) ?? enPkgTitle,
        en_title: enPkgTitle,
        active_language: locRes.active_language,
        requested_language: designLanguage,
        available_languages: locRes.available_languages,
        bilingual_complete: locRes.bilingual_complete,
        missing_bilingual_fields: locRes.missing_fields,
        integration_checks: spec?.integration_checks ?? [],
        latest_integration: pkgIntegrations.get(pid) ?? null,
        cards: pkgCards.map((c) => {
          const cid = c.card_id ?? '';
          const st = stepMap.get(c.step_id ?? cid);
          const locCard = locRes.cards.get(cid);
          return {
            card_id: cid,
            title: locCard?.title ?? c.title ?? cid,
            lifecycle: st?.lifecycle ?? 'pending',
            disposition: st?.disposition ?? null,
            locator: formatItemLocator({ project_id: projectId, milestone_id: msId, package_id: pid, card_id: cid }),
          };
        }),
      };
    }

    for (const c of cards) {
      const cid = c.card_id ?? '';
      if (!cid) continue;
      const pid = c.package_id ?? `${msId}-P1`;
      const sid = c.step_id ?? cid;
      const st = stepMap.get(sid);
      const cardAttempts = attemptsByStep.get(sid) ?? [];
      const cardVerifs = cardAttempts
        .map((a) => verifByAttempt.get(String(a.attempt_id)))
        .filter((v): v is Record<string, unknown> => Boolean(v));
      const locCard = locRes.cards.get(cid);
      const enTitle = c.title ?? cid;
      const enInitialPrompt = c.initial_prompt ?? '';
      const enReviewPrompt = c.review_prompt ?? '';
      details[formatItemLocator({ project_id: projectId, milestone_id: msId, package_id: pid, card_id: cid })] = {
        kind: 'card',
        card_id: cid,
        step_id: sid,
        package_id: pid,
        milestone_id: msId,
        title: locCard?.title ?? enTitle,
        en_title: enTitle,
        active_language: locRes.active_language,
        requested_language: designLanguage,
        available_languages: locRes.available_languages,
        bilingual_complete: locRes.bilingual_complete,
        missing_bilingual_fields: locRes.missing_fields,
        mode: c.mode ?? 'write',
        lifecycle: st?.lifecycle ?? 'pending',
        disposition: st?.disposition ?? null,
        depends_on: c.depends_on ?? [],
        model: c.model ?? 'default',
        max_repair_rounds: c.max_repair_rounds ?? 3,
        initial_prompt: locCard?.initial_prompt ?? enInitialPrompt,
        en_initial_prompt: enInitialPrompt,
        review_prompt: locCard?.review_prompt ?? enReviewPrompt,
        en_review_prompt: enReviewPrompt,
        allowed_paths: c.allowed_paths ?? [],
        extra_readonly_paths: c.extra_readonly_paths ?? [],
        checks: c.checks ?? [],
        attempts: cardAttempts,
        verifications: cardVerifs,
        reviews: reviewsByCard.get(cid) ?? [],
        promotion: promoByCard.get(cid) ?? null,
      };
    }
  }

  if (handle.hierarchy) {
    for (const m of handle.hierarchy.milestones) {
      const mLoc = formatItemLocator({ project_id: projectId, milestone_id: m.milestone_id });
      if (!details[mLoc]) {
        details[mLoc] = {
          kind: 'milestone',
          milestone_id: m.milestone_id,
          title: m.title,
          run_id: latestActiveRunId,
          packages_count: m.packages.length,
          cards_count: m.packages.reduce((acc, p) => acc + p.cards.length, 0),
          latest_presentation: null,
        };
      }
      for (const p of m.packages) {
        const pLoc = formatItemLocator({ project_id: projectId, milestone_id: m.milestone_id, package_id: p.package_id });
        if (!details[pLoc]) {
          details[pLoc] = {
            kind: 'package',
            package_id: p.package_id,
            milestone_id: m.milestone_id,
            title: p.title,
            integration_checks: [],
            latest_integration: null,
            cards: p.cards.map((c) => ({
              card_id: c.card_id,
              title: c.title,
              lifecycle: 'pending',
              disposition: null,
              locator: formatItemLocator({ project_id: projectId, milestone_id: m.milestone_id, package_id: p.package_id, card_id: c.card_id }),
            })),
          };
        }
        for (const c of p.cards) {
          const cLoc = formatItemLocator({ project_id: projectId, milestone_id: m.milestone_id, package_id: p.package_id, card_id: c.card_id });
          if (!details[cLoc]) {
            details[cLoc] = {
              kind: 'card',
              card_id: c.card_id,
              step_id: c.step_id ?? c.card_id,
              package_id: p.package_id,
              milestone_id: m.milestone_id,
              title: c.title,
              mode: 'write',
              lifecycle: 'pending',
              disposition: null,
              depends_on: [],
              model: 'default',
              max_repair_rounds: 3,
              initial_prompt: c.deliverable_summary ?? '',
              review_prompt: '',
              allowed_paths: [],
              extra_readonly_paths: [],
              checks: [],
              attempts: [],
              verifications: [],
              reviews: [],
              promotion: null,
            };
          }
        }
      }
    }
  }

  details[formatItemLocator({ project_id: projectId })] = {
    kind: 'project',
    project_id: projectId,
    workspace_name: wsName,
    workspace_path: handle.project_root,
    milestones_count: Math.max(userMilestonesCount, handle.hierarchy?.milestones.length ?? 0),
    active_run_id: latestActiveRunId,
    total_settled_calls: totalSettledAll,
    total_held_calls: totalHeldAll,
  };

  return details;
}

/** Atomically publish a digest-bound non-English translation bundle for a frozen delivery run.
 * STRICT ATOMICITY: fails closed with zero DB writes unless milestone, ALL packages, and ALL cards
 * (title, initial_prompt, and review_prompt when present) are 100% translated and leak-free! */
export function publishAtomicPlanBilingualBundle(input: {
  project_db: Database.Database;
  project_id: string;
  run_id: string;
  locale: 'zh-CN';
  milestone: { title: string };
  packages: Record<string, { title: string }>;
  cards: Record<string, { title: string; initial_prompt: string; review_prompt?: string }>;
  reviews?: Record<string, LocalizedReviewBundleEntry>;
  actor_ref: string;
}): {
  bundle_id: string;
  run_id: string;
  plan_digest: string;
  locale: 'zh-CN';
  bundle_digest: string;
  created_at: string;
} {
  if (input.locale !== 'zh-CN') {
    throw new ProtocolError('INVALID_ARGUMENT', 'Only non-English locale "zh-CN" is supported for bilingual plan bundles.');
  }
  const runRow = input.project_db
    .prepare('SELECT run_id, project_id, frozen_body FROM runs WHERE project_id=? AND run_id=?')
    .get(input.project_id, input.run_id) as { run_id: string; project_id: string; frozen_body: string } | undefined;
  if (!runRow) {
    throw new ProtocolError('INVALID_ARGUMENT', `Run "${input.run_id}" was not found for project "${input.project_id}".`);
  }
  const plan = safeJsonParse<ParsedPlanBody>(runRow.frozen_body, {});
  if (!plan.plan_digest || !Array.isArray(plan.cards) || plan.cards.length === 0) {
    throw new ProtocolError('INVALID_ARGUMENT', `Run "${input.run_id}" does not carry an autonomous delivery plan.`);
  }
  const expectedPkgIds = new Set<string>();
  for (const ps of plan.package_specs ?? []) if (ps.package_id) expectedPkgIds.add(ps.package_id);
  for (const pid of plan.packages ?? []) if (pid) expectedPkgIds.add(pid);
  const expectedCardIds = new Set(plan.cards.map((c) => c.card_id).filter((id): id is string => Boolean(id)));

  for (const pid of Object.keys(input.packages ?? {})) {
    if (!expectedPkgIds.has(pid)) {
      throw new ProtocolError('INVALID_ARGUMENT', `Unknown package_id "${pid}" in bilingual bundle.`);
    }
  }
  for (const cid of Object.keys(input.cards ?? {})) {
    if (!expectedCardIds.has(cid)) {
      throw new ProtocolError('INVALID_ARGUMENT', `Unknown card_id "${cid}" in bilingual bundle.`);
    }
  }

  const merged = {
    milestone_id: plan.milestone_id ?? 'M1',
    ...(plan.title ? { title: plan.title } : {}),
    design_content_languages: ['en', input.locale] as Array<'en' | 'zh-CN'>,
    localized: { [input.locale]: { title: input.milestone?.title ?? '' } },
    package_specs: [...expectedPkgIds].map((pid) => ({
      package_id: pid,
      localized: { [input.locale]: { title: input.packages?.[pid]?.title ?? '' } },
    })),
    cards: plan.cards.map((c) => {
      const cid = c.card_id ?? '';
      const tr = input.cards?.[cid];
      return {
        card_id: cid,
        ...(c.title ? { title: c.title } : {}),
        ...(c.initial_prompt ? { initial_prompt: c.initial_prompt } : {}),
        ...(c.review_prompt ? { review_prompt: c.review_prompt } : {}),
        localized: {
          [input.locale]: {
            title: tr?.title ?? '',
            initial_prompt: tr?.initial_prompt ?? '',
            ...(tr?.review_prompt ? { review_prompt: tr.review_prompt } : {}),
          },
        },
      };
    }),
  };

  const report = evaluatePlanBilingualCompleteness(merged, ['en', input.locale]);
  if (!report.atomic_complete) {
    throw new ProtocolError(
      'INVALID_ARGUMENT',
      `bilingual_incomplete: atomic bilingual bundle requires all milestone, package, and card fields. Missing: ${report.missing_fields.join(', ')}`,
    );
  }

  // Strictly validate atomic bilingual review translations when completed review receipts exist for this run!
  const knownReviewRows: Array<{
    review_id: string;
    summary: string | null;
    findings: Array<{ title?: string; detail?: string }>;
    nativeComplete: boolean;
  }> = [];
  if (tableExists(input.project_db, 'review_receipts')) {
    const cols = (input.project_db.prepare('PRAGMA table_info(review_receipts)').all() as Array<{ name: string }>).map((c) => c.name);
    const hasVerdictJson = cols.includes('verdict_json');
    const rRows = input.project_db
      .prepare(
        hasVerdictJson
          ? "SELECT review_id, summary, verdict_json FROM review_receipts WHERE run_id=? AND outcome IN ('passed', 'changes_required') ORDER BY recorded_at ASC"
          : "SELECT review_id, summary, NULL AS verdict_json FROM review_receipts WHERE run_id=? AND outcome IN ('passed', 'changes_required') ORDER BY recorded_at ASC",
      )
      .all(input.run_id) as Array<{ review_id: string; summary: string | null; verdict_json: string | null }>;
    for (const r of rRows) {
      const vj = safeJsonParse<{
        findings?: Array<{ title?: string; detail?: string }>;
        localized?: ReviewVerdictLocalizedMap | null;
      }>(r.verdict_json, {});
      const findings = Array.isArray(vj.findings) ? vj.findings : [];
      const nativeCheck = evaluateReviewVerdictBilingualCompleteness(
        { summary: r.summary, findings, localized: vj.localized ?? null },
        ['en', input.locale],
      );
      knownReviewRows.push({
        review_id: r.review_id,
        summary: r.summary,
        findings,
        nativeComplete: nativeCheck.atomic_complete,
      });
    }
  }
  const knownReviewIds = new Set(knownReviewRows.map((r) => r.review_id));
  for (const revId of Object.keys(input.reviews ?? {})) {
    if (!knownReviewIds.has(revId)) {
      throw new ProtocolError('INVALID_ARGUMENT', `Unknown review_id "${revId}" in bilingual bundle.`);
    }
  }
  const missingReviewFields: string[] = [];
  const cleanReviews: Record<string, LocalizedReviewBundleEntry> = {};
  for (const r of knownReviewRows) {
    const provided = input.reviews?.[r.review_id];
    if (!provided && r.nativeComplete) continue;
    const revCheck = evaluateReviewVerdictBilingualCompleteness(
      {
        summary: r.summary,
        findings: r.findings,
        localized: provided ? { [input.locale]: provided } : null,
      },
      ['en', input.locale],
    );
    if (!revCheck.atomic_complete) {
      for (const mf of revCheck.missing_fields) {
        missingReviewFields.push(`review:${r.review_id}:${mf.replace(/^review:/, '')}`);
      }
    } else if (provided) {
      cleanReviews[r.review_id] = {
        summary: provided.summary.trim(),
        findings: provided.findings.map((f) => ({
          title: f.title.trim(),
          detail: f.detail.trim(),
        })),
      };
    }
  }
  if (missingReviewFields.length > 0) {
    throw new ProtocolError(
      'INVALID_ARGUMENT',
      `bilingual_incomplete: atomic bilingual bundle requires complete review translations for all completed reviews. Missing: ${missingReviewFields.join(', ')}`,
    );
  }

  const cleanBody = {
    milestone: { title: input.milestone.title.trim() },
    packages: Object.fromEntries(
      [...expectedPkgIds].sort().map((pid) => [pid, { title: input.packages[pid]!.title.trim() }]),
    ),
    cards: Object.fromEntries(
      [...expectedCardIds].sort().map((cid) => {
        const tr = input.cards[cid]!;
        return [
          cid,
          {
            title: tr.title.trim(),
            initial_prompt: tr.initial_prompt.trim(),
            ...(tr.review_prompt?.trim() ? { review_prompt: tr.review_prompt.trim() } : {}),
          },
        ];
      }),
    ),
    ...(Object.keys(cleanReviews).length > 0
      ? {
          reviews: Object.fromEntries(
            Object.keys(cleanReviews)
              .sort()
              .map((rid) => [rid, cleanReviews[rid]!]),
          ),
        }
      : {}),
  };

  const bodyJson = JSON.stringify(cleanBody);
  const longMarkers = SECRET_MARKERS.filter((m) => m.length >= 6);
  if (longMarkers.some((marker) => bodyJson.includes(marker))) {
    throw new ProtocolError('INVALID_ARGUMENT', 'embedded_secret_detected: bilingual bundle text contains restricted secret markers.');
  }

  const bundleDigest = canonicalDigest({
    project_id: input.project_id,
    run_id: input.run_id,
    plan_digest: plan.plan_digest,
    locale: input.locale,
    body: cleanBody,
  });
  const bundleId = randomUUID();
  const createdAt = new Date().toISOString();

  return atomic(input.project_db, () => {
    input.project_db.exec(`
      CREATE TABLE IF NOT EXISTS plan_bilingual_bundles (
        bundle_id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        plan_digest TEXT NOT NULL,
        locale TEXT NOT NULL CHECK(locale IN ('zh-CN')),
        body_json TEXT NOT NULL CHECK(json_valid(body_json)),
        bundle_digest TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(run_id, plan_digest, locale)
      ) STRICT;
    `);
    input.project_db
      .prepare(
        `INSERT INTO plan_bilingual_bundles(bundle_id, project_id, run_id, plan_digest, locale, body_json, bundle_digest, created_by, created_at)
         VALUES(?,?,?,?,?,?,?,?,?)
         ON CONFLICT(run_id, plan_digest, locale) DO UPDATE SET
           bundle_id = excluded.bundle_id,
           body_json = excluded.body_json,
           bundle_digest = excluded.bundle_digest,
           created_by = excluded.created_by,
           created_at = excluded.created_at`,
      )
      .run(bundleId, input.project_id, input.run_id, plan.plan_digest, input.locale, bodyJson, bundleDigest, input.actor_ref, createdAt);
    return {
      bundle_id: bundleId,
      run_id: input.run_id,
      plan_digest: plan.plan_digest!,
      locale: input.locale,
      bundle_digest: bundleDigest,
      created_at: createdAt,
    };
  });
}
