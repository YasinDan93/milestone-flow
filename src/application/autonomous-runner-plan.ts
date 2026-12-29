import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import {
  isValidReasoningEffort,
  VALID_REASONING_EFFORTS,
  type AdapterEnvironmentProbe,
  type AdapterReadinessEvaluation,
  type ReasoningEffort,
} from '../domain/execution/adapters.ts';
import { canonicalDigest } from '../protocol/canonical-json.ts';
import { ProtocolError } from '../protocol/errors.ts';
import { assertRelPath } from '../protocol/scalars.ts';
import { atomic } from '../storage/project-store.ts';
import { getEmbeddedSchemaSql } from '../storage/embedded-schemas.ts';
import { ensureReviewDurabilityTables } from './closeout.ts';
import { reconcileOrphanedBudgetHolds } from './recovery-holds.ts';
import { isPinnedImageRef } from '../platform/container/container-runner.ts';
import { validateCheckNetworkPolicy, type CheckCommandSpec, type VerificationPolicy } from './verification-policy.ts';

export type PlanContentLocale = 'en' | 'zh-CN';

export interface LocalizedTitleEntry {
  title: string;
}

export interface LocalizedCardEntry {
  title: string;
  initial_prompt: string;
  review_prompt?: string;
}

export interface BilingualCompletenessReport {
  required_languages: PlanContentLocale[];
  complete_languages: PlanContentLocale[];
  atomic_complete: boolean;
  missing_fields: string[];
}

export interface ManualCheckRuntimeSpec {
  readonly container_image: string;
  readonly runtime?: 'docker' | 'podman';
}

export type RoleSeatReasoningEffort = ReasoningEffort;

export interface FrozenRoleSeatSpec {
  adapter_id: string;
  model_id: string | null;
  reasoning_effort: RoleSeatReasoningEffort | null;
  enabled?: boolean;
}

export interface FrozenRoleSeatRouting {
  primary_host: 'codex' | 'claude' | 'agy' | 'opencode' | 'grokbuild';
  implementation?: FrozenRoleSeatSpec;
  repair?: FrozenRoleSeatSpec;
  complex_repair?: FrozenRoleSeatSpec;
  internal_review?: FrozenRoleSeatSpec;
}

export interface FrozenExternalReviewerSeat {
  seat_id: string;
  adapter_id: string;
  model_id: string | null;
  reasoning_effort: ReasoningEffort | null;
  priority: number;
  purposes: string[];
  tags: string[];
}

export interface FrozenExternalReviewerRouting {
  strategy: 'priority' | 'round_robin';
  round_robin_offset: number;
  seats: FrozenExternalReviewerSeat[];
  tag_priorities?: Record<string, number>;
}

/** Deterministic, crash-recovery-safe external review seat selector for a given card and purpose.
 * Respects seat `purposes` (e.g., `plan_review`-only seats are never picked for `card_review`),
 * `round_robin` rotation across cards & runs, and `priority` (tag priority -> seat priority -> seat_id). */
export function selectExternalReviewSeatForCard(input: {
  routing?: FrozenExternalReviewerRouting | null;
  card?: { card_id?: string; review_tags?: readonly string[] } | null;
  card_index: number;
  purpose?: string;
}): FrozenExternalReviewerSeat | null {
  const routing = input.routing;
  if (!routing || !Array.isArray(routing.seats) || routing.seats.length === 0) return null;
  const targetPurpose = input.purpose ?? 'card_review';
  const eligible = routing.seats
    .filter((s) => !Array.isArray(s.purposes) || s.purposes.length === 0 || s.purposes.includes(targetPurpose))
    .sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100) || a.seat_id.localeCompare(b.seat_id));
  if (eligible.length === 0) return null;

  if (routing.strategy === 'round_robin') {
    const offset = Number.isFinite(routing.round_robin_offset) ? Math.trunc(routing.round_robin_offset) : 0;
    const cardIdx = Number.isFinite(input.card_index) ? Math.max(0, Math.trunc(input.card_index)) : 0;
    const idx = ((offset + cardIdx) % eligible.length + eligible.length) % eligible.length;
    return eligible[idx]!;
  }

  // `priority` strategy: if card carries review_tags, prefer seats matching the highest-priority tag.
  const cardTags = Array.isArray(input.card?.review_tags)
    ? input.card!.review_tags.map((t) => String(t).trim()).filter(Boolean)
    : [];
  if (cardTags.length > 0) {
    const tagPrios = routing.tag_priorities ?? {};
    let bestSeat: FrozenExternalReviewerSeat | null = null;
    let bestTagPrio = Infinity;
    for (const seat of eligible) {
      const seatTags = Array.isArray(seat.tags) ? seat.tags : [];
      let seatBest = Infinity;
      for (const ct of cardTags) {
        if (seatTags.includes(ct)) {
          const p = typeof tagPrios[ct] === 'number' && Number.isFinite(tagPrios[ct]) ? tagPrios[ct]! : 500;
          if (p < seatBest) seatBest = p;
        }
      }
      if (seatBest < bestTagPrio) {
        bestTagPrio = seatBest;
        bestSeat = seat;
      }
    }
    if (bestSeat) return bestSeat;
  }

  return eligible[0]!;
}

/** Normalize UI/Settings adapter aliases to the canonical execution AdapterDirectory IDs. */
export function canonicalizeExecutionAdapterId(raw: string): string {
  const clean = raw.trim();
  if (clean === 'agy-reviewer') return 'agy-cli-reviewer';
  if (clean === 'grokbuild-cli') return 'grok-cli';
  if (clean === 'grokbuild-cli-reviewer') return 'grok-cli-reviewer';
  return clean;
}

/** Resolve the host-matched internal reviewer adapter ID when Settings uses `host-self` or an alias. */
export function resolveHostInternalReviewerAdapterId(
  adapterId: string,
  primaryHost: 'codex' | 'claude' | 'agy' | 'opencode' | 'grokbuild',
): string {
  const clean = adapterId.trim();
  if (clean === 'host-self') {
    if (primaryHost === 'claude') return 'claude-cli-reviewer';
    if (primaryHost === 'agy') return 'agy-cli-reviewer';
    if (primaryHost === 'opencode') return 'opencode-cli-reviewer';
    if (primaryHost === 'grokbuild') return 'grok-cli-reviewer';
    return 'codex-cli-reviewer';
  }
  return canonicalizeExecutionAdapterId(clean);
}

export interface AutonomousPackageSpec {
  package_id: string;
  title?: string;
  localized?: Partial<Record<PlanContentLocale, LocalizedTitleEntry>>;
  integration_checks?: CheckCommandSpec[];
}

export interface AutonomousCardSpec {
  card_id: string;
  step_id?: string;
  package_id: string;
  title?: string;
  localized?: Partial<Record<PlanContentLocale, LocalizedCardEntry>>;
  mode?: 'read' | 'write';
  allowed_paths: string[];
  extra_readonly_paths?: string[];
  depends_on?: string[];
  initial_prompt: string;
  model: string;
  checks: CheckCommandSpec[];
  verification_policy?: Partial<VerificationPolicy>;
  review_tags?: string[];
  review_prompt?: string;
  review_timeout_seconds?: number;
  max_repair_rounds?: number;
  turn_timeout_seconds?: number;
  /** Set ONLY when a legacy frozen step lacks required write scope or checks (Item 01); blocks dispatch cleanly! */
  incomplete_reason?: string | null;
}

export interface AutonomousPlanSpec {
  milestone_id: string;
  title?: string;
  design_content_languages?: PlanContentLocale[];
  localized?: Partial<Record<PlanContentLocale, LocalizedTitleEntry>>;
  packages: AutonomousPackageSpec[];
  cards: AutonomousCardSpec[];
  worker_adapter_id?: string;
  internal_reviewer_adapter_id?: string | null;
  external_reviewer_adapter_id?: string | null;
  account_group_id?: string;
  resource_scope_id?: string;
  budget_limit_units?: number;
  overhead_budget_limit_units?: number;
  check_runtime?: ManualCheckRuntimeSpec;
  role_seat_routing?: FrozenRoleSeatRouting;
  external_review_routing?: FrozenExternalReviewerRouting;
}

export interface StoredAutonomousPlanBody {
  kind: 'autonomous_delivery_plan_v1';
  milestone_id: string;
  title: string;
  design_content_languages?: PlanContentLocale[];
  localized?: Partial<Record<PlanContentLocale, LocalizedTitleEntry>>;
  plan_digest: string;
  packages: string[];
  package_specs: AutonomousPackageSpec[];
  cards: Array<AutonomousCardSpec & { step_id: string; depends_on: string[]; mode?: 'read' | 'write' }>;
  worker_adapter_id: string;
  internal_reviewer_adapter_id: string | null;
  external_reviewer_adapter_id: string | null;
  role_seat_routing?: FrozenRoleSeatRouting;
  external_review_routing?: FrozenExternalReviewerRouting;
  account_group_id: string;
  resource_scope_id: string;
  budget_limit_units: number | null;
  overhead_budget_limit_units?: number | null;
  check_runtime?: ManualCheckRuntimeSpec;
  approved_by_actor_ref: string;
  approved_by_session_ref: string;
  approved_at: string;
}

export interface ApprovePlanResult {
  run_id: string;
  approval_id: string;
  snapshot_id: string;
  milestone_id: string;
  plan_digest: string;
  created: boolean;
  ready_step_ids: string[];
  total_steps: number;
}

export interface AdapterCapabilityCheckRecord {
  adapter_id: string;
  checked_at: string;
  required_capabilities: string[];
  probe: AdapterEnvironmentProbe;
  evaluation: AdapterReadinessEvaluation;
}

export function tableExists(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

const PROJECT_DELIVERY_SCHEMAS: ReadonlyArray<{ sentinel: string; file: string }> = [
  { sentinel: 'run_identities', file: '003-execution-sessions.sql' },
  { sentinel: 'definition_revisions', file: '005-definitions.sql' },
  { sentinel: 'budget_reservations', file: '011-budget-reservations.sql' },
  { sentinel: 'usage_entries', file: '013-usage.sql' },
  { sentinel: 'runs', file: '014-dispatch.sql' },
  { sentinel: 'promotions', file: '015-promotions-acceptance.sql' },
  { sentinel: 'external_effect_obligations', file: '016-control-recovery.sql' },
  { sentinel: 'project_closeout_facts', file: '018-closeout.sql' },
];

function readDeliverySchemaSql(fileName: string): string {
  try {
    return readFileSync(new URL(`../storage/schema/${fileName}`, import.meta.url), 'utf8');
  } catch {
    const embedded = getEmbeddedSchemaSql(fileName);
    if (embedded !== null) return embedded;
    throw new Error(`Missing embedded delivery schema: ${fileName}`);
  }
}

/** Ensure autonomous delivery tables exist on an initialized project (and optional control) database
 * without disturbing untouched foundation-only stores. */
export function ensureAutonomousDeliverySchema(
  project_db: Database.Database,
  control_db?: Database.Database | null,
): void {
  for (const entry of PROJECT_DELIVERY_SCHEMAS) {
    if (!tableExists(project_db, entry.sentinel)) {
      project_db.exec(readDeliverySchemaSql(entry.file));
    }
  }
  ensureReviewDurabilityTables(project_db);
  if (control_db && !tableExists(control_db, 'account_reservations')) {
    control_db.exec(readDeliverySchemaSql('012-account-reservations.sql'));
  }
}

/** Safely append an immutable project domain event to `events` while keeping `project_meta.state_version` aligned. */
export function appendProjectDomainEvent(
  project_db: Database.Database,
  project_id: string,
  event_type: string,
  payload: Record<string, unknown>,
): string | null {
  if (!tableExists(project_db, 'project_meta') || !tableExists(project_db, 'events')) {
    return null;
  }
  const eventId = randomUUID();
  const commandId = randomUUID();
  const now = new Date().toISOString();
  try {
    return atomic(project_db, () => {
      const meta = project_db
        .prepare('SELECT project_id, state_version, event_sequence FROM project_meta WHERE singleton=1')
        .get() as { project_id: string; state_version: number; event_sequence: string } | undefined;
      if (!meta || meta.project_id !== project_id) return null;
      const maxEvent = project_db
        .prepare('SELECT COALESCE(MAX(sequence), 0) AS max_seq, COALESCE(MAX(state_version), 0) AS max_ver FROM events')
        .get() as { max_seq: number; max_ver: number };
      const nextSeq = Math.max(maxEvent.max_seq, Number(meta.event_sequence) || 0) + 1;
      const nextVer = Math.max(meta.state_version, maxEvent.max_ver) + 1;
      const body = JSON.stringify({
        event_id: eventId,
        type: event_type,
        project_id,
        recorded_at: now,
        ...payload,
      });
      project_db
        .prepare('INSERT INTO events(sequence, event_id, command_id, aggregate_id, state_version, body) VALUES(?,?,?,?,?,?)')
        .run(nextSeq, eventId, commandId, project_id, nextVer, body);
      project_db
        .prepare('UPDATE project_meta SET state_version=?, event_sequence=? WHERE singleton=1')
        .run(nextVer, String(nextSeq));
      return eventId;
    });
  } catch {
    return null;
  }
}

export function insertProjectDomainEventInTx(
  project_db: Database.Database,
  project_id: string,
  event_type: string,
  payload: Record<string, unknown>,
): string {
  if (!tableExists(project_db, 'project_meta') || !tableExists(project_db, 'events')) {
    throw new ProtocolError('PROJECT_UNAVAILABLE', 'Missing project_meta or events table for atomic event commit.');
  }
  const meta = project_db
    .prepare('SELECT project_id, state_version, event_sequence FROM project_meta WHERE singleton=1')
    .get() as { project_id: string; state_version: number; event_sequence: string } | undefined;
  if (!meta || meta.project_id !== project_id) {
    throw new ProtocolError('PROJECT_UNAVAILABLE', 'Project metadata identity mismatch during atomic event commit.');
  }
  const eventId = randomUUID();
  const commandId = randomUUID();
  const now = new Date().toISOString();
  const maxEvent = project_db
    .prepare('SELECT COALESCE(MAX(sequence), 0) AS max_seq, COALESCE(MAX(state_version), 0) AS max_ver FROM events')
    .get() as { max_seq: number; max_ver: number };
  const nextSeq = Math.max(maxEvent.max_seq, Number(meta.event_sequence) || 0) + 1;
  const nextVer = Math.max(meta.state_version, maxEvent.max_ver) + 1;
  const body = JSON.stringify({
    event_id: eventId,
    type: event_type,
    project_id,
    recorded_at: now,
    ...payload,
  });
  project_db
    .prepare('INSERT INTO events(sequence, event_id, command_id, aggregate_id, state_version, body) VALUES(?,?,?,?,?,?)')
    .run(nextSeq, eventId, commandId, project_id, nextVer, body);
  project_db
    .prepare('UPDATE project_meta SET state_version=?, event_sequence=? WHERE singleton=1')
    .run(nextVer, String(nextSeq));
  return eventId;
}

const SUPPORTED_PLAN_LOCALES = new Set<PlanContentLocale>(['en', 'zh-CN']);

function isSupportedPlanLocale(val: unknown): val is PlanContentLocale {
  return typeof val === 'string' && SUPPORTED_PLAN_LOCALES.has(val as PlanContentLocale);
}

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.trim().length > 0;
}

function normalizeLocalizedTitleMap(
  raw: unknown,
  ownerLabel: string,
  discoveredLocales: Set<PlanContentLocale>,
): Partial<Record<PlanContentLocale, LocalizedTitleEntry>> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProtocolError('INVALID_ARGUMENT', `${ownerLabel}.localized must be an object keyed by locale ("en", "zh-CN").`);
  }
  const out: Partial<Record<PlanContentLocale, LocalizedTitleEntry>> = {};
  for (const [loc, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!isSupportedPlanLocale(loc)) {
      throw new ProtocolError('INVALID_ARGUMENT', `${ownerLabel}.localized contains unsupported locale "${loc}".`);
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new ProtocolError('INVALID_ARGUMENT', `${ownerLabel}.localized["${loc}"] must be an object with non-empty "title".`);
    }
    const rec = entry as Record<string, unknown>;
    if (!isNonEmptyString(rec.title)) {
      throw new ProtocolError('INVALID_ARGUMENT', `${ownerLabel}.localized["${loc}"].title must be a non-empty string.`);
    }
    discoveredLocales.add(loc);
    out[loc] = { title: rec.title.trim() };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeLocalizedCardMap(
  raw: unknown,
  ownerLabel: string,
  hasReviewPrompt: boolean,
  discoveredLocales: Set<PlanContentLocale>,
): Partial<Record<PlanContentLocale, LocalizedCardEntry>> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProtocolError('INVALID_ARGUMENT', `${ownerLabel}.localized must be an object keyed by locale ("en", "zh-CN").`);
  }
  const out: Partial<Record<PlanContentLocale, LocalizedCardEntry>> = {};
  for (const [loc, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!isSupportedPlanLocale(loc)) {
      throw new ProtocolError('INVALID_ARGUMENT', `${ownerLabel}.localized contains unsupported locale "${loc}".`);
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new ProtocolError('INVALID_ARGUMENT', `${ownerLabel}.localized["${loc}"] must be an object.`);
    }
    const rec = entry as Record<string, unknown>;
    if (!isNonEmptyString(rec.title)) {
      throw new ProtocolError('INVALID_ARGUMENT', `${ownerLabel}.localized["${loc}"].title must be a non-empty string.`);
    }
    if (!isNonEmptyString(rec.initial_prompt)) {
      throw new ProtocolError('INVALID_ARGUMENT', `${ownerLabel}.localized["${loc}"].initial_prompt must be a non-empty string.`);
    }
    if (rec.review_prompt !== undefined && rec.review_prompt !== null && !isNonEmptyString(rec.review_prompt)) {
      throw new ProtocolError('INVALID_ARGUMENT', `${ownerLabel}.localized["${loc}"].review_prompt must be a non-empty string when provided.`);
    }
    if (hasReviewPrompt && !isNonEmptyString(rec.review_prompt)) {
      throw new ProtocolError(
        'INVALID_ARGUMENT',
        `${ownerLabel}.localized["${loc}"].review_prompt is required atomically because the card defines review_prompt.`,
      );
    }
    discoveredLocales.add(loc);
    out[loc] = {
      title: rec.title.trim(),
      initial_prompt: rec.initial_prompt.trim(),
      ...(isNonEmptyString(rec.review_prompt) ? { review_prompt: rec.review_prompt.trim() } : {}),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Pure atomic bilingual completeness evaluator for an autonomous delivery plan.
 * A language is complete ONLY when English baseline AND every milestone, package, and card field
 * (title, initial_prompt, and review_prompt when present) are non-empty for that language. */
export function evaluatePlanBilingualCompleteness(
  plan: {
    milestone_id?: string;
    title?: string;
    design_content_languages?: readonly string[];
    localized?: Partial<Record<string, { title?: unknown }>>;
    package_specs?: ReadonlyArray<{ package_id?: string; title?: unknown; localized?: Partial<Record<string, { title?: unknown }>> }>;
    packages?: ReadonlyArray<string | { package_id?: string; title?: unknown; localized?: Partial<Record<string, { title?: unknown }>> }>;
    cards?: ReadonlyArray<{
      card_id?: string;
      title?: unknown;
      initial_prompt?: unknown;
      review_prompt?: unknown;
      localized?: Partial<Record<string, { title?: unknown; initial_prompt?: unknown; review_prompt?: unknown }>>;
    }>;
  },
  explicitRequiredLanguages?: readonly PlanContentLocale[],
): BilingualCompletenessReport {
  const requiredSet = new Set<PlanContentLocale>(['en']);
  for (const loc of explicitRequiredLanguages ?? []) {
    if (isSupportedPlanLocale(loc)) requiredSet.add(loc);
  }
  for (const loc of plan.design_content_languages ?? []) {
    if (isSupportedPlanLocale(loc)) requiredSet.add(loc);
  }
  const collectKeys = (obj: unknown): void => {
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      for (const k of Object.keys(obj as Record<string, unknown>)) {
        if (isSupportedPlanLocale(k)) requiredSet.add(k);
      }
    }
  };
  collectKeys(plan.localized);
  const pkgEntries: Array<{ package_id: string; localized?: Partial<Record<string, { title?: unknown }>> }> = [];
  if (Array.isArray(plan.package_specs) && plan.package_specs.length > 0) {
    for (const ps of plan.package_specs) {
      if (ps && typeof ps.package_id === 'string') {
        collectKeys(ps.localized);
        pkgEntries.push({ package_id: ps.package_id, ...(ps.localized ? { localized: ps.localized } : {}) });
      }
    }
  } else if (Array.isArray(plan.packages)) {
    for (const p of plan.packages) {
      if (typeof p === 'string') {
        pkgEntries.push({ package_id: p });
      } else if (p && typeof p === 'object' && typeof p.package_id === 'string') {
        collectKeys(p.localized);
        pkgEntries.push({ package_id: p.package_id, ...(p.localized ? { localized: p.localized } : {}) });
      }
    }
  }
  const cards = Array.isArray(plan.cards) ? plan.cards : [];
  for (const c of cards) collectKeys(c?.localized);

  const requiredLanguages: PlanContentLocale[] = ['en', ...[...requiredSet].filter((l) => l !== 'en').sort()];
  const missingFields: string[] = [];
  const completeLanguages: PlanContentLocale[] = [];

  // Check English baseline completeness
  const enMissing: string[] = [];
  if (!isNonEmptyString(plan.milestone_id)) enMissing.push('milestone:en.milestone_id');
  for (const c of cards) {
    const cid = c.card_id ?? 'unknown';
    if (!isNonEmptyString(c.initial_prompt)) enMissing.push(`card:${cid}:en.initial_prompt`);
  }
  if (enMissing.length === 0) completeLanguages.push('en');
  else missingFields.push(...enMissing);

  // Check every required non-English language atomically across milestone + all packages + all cards
  for (const loc of requiredLanguages) {
    if (loc === 'en') continue;
    const locMissing: string[] = [];
    if (!isNonEmptyString(plan.localized?.[loc]?.title)) {
      locMissing.push(`milestone:${plan.milestone_id ?? 'unknown'}:${loc}.title`);
    }
    for (const pkg of pkgEntries) {
      if (!isNonEmptyString(pkg.localized?.[loc]?.title)) {
        locMissing.push(`package:${pkg.package_id}:${loc}.title`);
      }
    }
    for (const c of cards) {
      const cid = c.card_id ?? 'unknown';
      const cLoc = c.localized?.[loc];
      if (!isNonEmptyString(cLoc?.title)) {
        locMissing.push(`card:${cid}:${loc}.title`);
      }
      if (!isNonEmptyString(cLoc?.initial_prompt)) {
        locMissing.push(`card:${cid}:${loc}.initial_prompt`);
      }
      if (isNonEmptyString(c.review_prompt) && !isNonEmptyString(cLoc?.review_prompt)) {
        locMissing.push(`card:${cid}:${loc}.review_prompt`);
      }
    }
    if (locMissing.length === 0 && enMissing.length === 0) {
      completeLanguages.push(loc);
    } else {
      missingFields.push(...locMissing);
    }
  }

  return {
    required_languages: requiredLanguages,
    complete_languages: completeLanguages,
    atomic_complete: missingFields.length === 0 && completeLanguages.length === requiredLanguages.length,
    missing_fields: missingFields,
  };
}

/** Validate and normalize an AutonomousPlanSpec using the exact canonical plan_digest algorithm
 * shared by both preview and approveAndStartPlan. */
export function normalizeAutonomousPlan(
  projectId: string,
  plan: AutonomousPlanSpec,
  actorRef: string,
  sessionRef: string,
  requiredLanguages?: readonly PlanContentLocale[],
): StoredAutonomousPlanBody {
  return validateAndNormalizePlan(projectId, plan, actorRef, sessionRef, requiredLanguages);
}

function validateAndNormalizePlan(
  projectId: string,
  plan: AutonomousPlanSpec,
  actorRef: string,
  sessionRef: string,
  explicitRequiredLanguages?: readonly PlanContentLocale[],
): StoredAutonomousPlanBody {
  if (!plan || typeof plan !== 'object') {
    throw new ProtocolError('INVALID_ARGUMENT', 'Autonomous delivery plan is required.');
  }
  if (typeof plan.milestone_id !== 'string' || !plan.milestone_id.trim()) {
    throw new ProtocolError('INVALID_ARGUMENT', 'Plan milestone_id is required.');
  }
  if (!Array.isArray(plan.packages) || plan.packages.length === 0) {
    throw new ProtocolError('INVALID_ARGUMENT', 'Plan must declare at least one package.');
  }
  if (!Array.isArray(plan.cards) || plan.cards.length === 0) {
    throw new ProtocolError('INVALID_ARGUMENT', 'Plan must declare at least one card.');
  }

  const discoveredLocales = new Set<PlanContentLocale>();
  let declaredDesignLanguages: PlanContentLocale[] | null = null;
  if (plan.design_content_languages !== undefined && plan.design_content_languages !== null) {
    if (!Array.isArray(plan.design_content_languages) || plan.design_content_languages.length === 0) {
      throw new ProtocolError('INVALID_ARGUMENT', 'design_content_languages must be a non-empty array containing "en".');
    }
    const unique: PlanContentLocale[] = [];
    for (const rawLoc of plan.design_content_languages) {
      if (!isSupportedPlanLocale(rawLoc)) {
        throw new ProtocolError('INVALID_ARGUMENT', `Unsupported language in design_content_languages: "${String(rawLoc)}".`);
      }
      if (unique.includes(rawLoc)) {
        throw new ProtocolError('INVALID_ARGUMENT', `Duplicate language in design_content_languages: "${rawLoc}".`);
      }
      unique.push(rawLoc);
      discoveredLocales.add(rawLoc);
    }
    if (!unique.includes('en')) {
      throw new ProtocolError('INVALID_ARGUMENT', 'design_content_languages must include English baseline "en".');
    }
    declaredDesignLanguages = ['en', ...unique.filter((l) => l !== 'en').sort()];
  }
  const normalizedPlanLocalized = normalizeLocalizedTitleMap(plan.localized, 'plan', discoveredLocales);

  const pkgIds = new Set<string>();
  const normalizedPackages: AutonomousPackageSpec[] = [];
  for (const pkg of plan.packages) {
    if (!pkg || typeof pkg.package_id !== 'string' || !pkg.package_id.trim()) {
      throw new ProtocolError('INVALID_ARGUMENT', 'Every package must have a non-empty package_id.');
    }
    const id = pkg.package_id.trim();
    if (pkgIds.has(id)) throw new ProtocolError('INVALID_ARGUMENT', `Duplicate package_id: ${id}`);
    pkgIds.add(id);
    if (pkg.integration_checks !== undefined && pkg.integration_checks !== null) {
      if (!Array.isArray(pkg.integration_checks)) {
        throw new ProtocolError('INVALID_ARGUMENT', `Package "${id}" integration_checks must be an array.`);
      }
      for (const chk of pkg.integration_checks) {
        validateCheckNetworkPolicy(chk?.network_policy, `package "${id}" integration check "${chk?.id ?? ''}"`);
      }
    }
    const pkgLocalized = normalizeLocalizedTitleMap(pkg.localized, `package "${id}"`, discoveredLocales);
    normalizedPackages.push({
      package_id: id,
      ...(pkg.title ? { title: pkg.title } : {}),
      ...(pkgLocalized ? { localized: pkgLocalized } : {}),
      ...(Array.isArray(pkg.integration_checks) ? { integration_checks: pkg.integration_checks } : {}),
    });
  }

  const cardIds = new Set<string>();
  const stepIds = new Set<string>();
  const cardToStep = new Map<string, string>();
  for (const card of plan.cards) {
    if (!card || typeof card.card_id !== 'string' || !card.card_id.trim()) {
      throw new ProtocolError('INVALID_ARGUMENT', 'Every card must have a non-empty card_id.');
    }
    const cid = card.card_id.trim();
    if (cardIds.has(cid)) throw new ProtocolError('INVALID_ARGUMENT', `Duplicate card_id: ${cid}`);
    cardIds.add(cid);
    const sid = (card.step_id?.trim() || cid);
    if (stepIds.has(sid)) throw new ProtocolError('INVALID_ARGUMENT', `Duplicate step_id: ${sid}`);
    stepIds.add(sid);
    cardToStep.set(cid, sid);
    if (!pkgIds.has(card.package_id)) {
      throw new ProtocolError('INVALID_ARGUMENT', `Card ${cid} references undeclared package_id: ${card.package_id}`);
    }
    const mode = card.mode ?? 'write';
    if (mode !== 'read' && mode !== 'write') {
      throw new ProtocolError('INVALID_ARGUMENT', `Card ${cid} has invalid mode: ${String(card.mode)}`);
    }
    if (!Array.isArray(card.allowed_paths)) {
      throw new ProtocolError('INVALID_ARGUMENT', `Card ${cid} must declare allowed_paths array.`);
    }
    if (mode === 'write' && card.allowed_paths.length === 0) {
      throw new ProtocolError('INVALID_ARGUMENT', `Card ${cid} must declare non-empty allowed_paths.`);
    }
    for (const rel of card.allowed_paths) assertRelPath(rel);
    if (card.extra_readonly_paths !== undefined) {
      if (!Array.isArray(card.extra_readonly_paths)) {
        throw new ProtocolError('INVALID_ARGUMENT', `Card ${cid} extra_readonly_paths must be an array.`);
      }
      for (const rel of card.extra_readonly_paths) assertRelPath(rel);
    }
    if (typeof card.initial_prompt !== 'string' || !card.initial_prompt.trim()) {
      throw new ProtocolError('INVALID_ARGUMENT', `Card ${cid} must declare a non-empty initial_prompt.`);
    }
    if (typeof card.model !== 'string' || !card.model.trim()) {
      throw new ProtocolError('INVALID_ARGUMENT', `Card ${cid} must declare a non-empty model.`);
    }
    if (!Array.isArray(card.checks) || (mode === 'write' && card.checks.length === 0)) {
      throw new ProtocolError('INVALID_ARGUMENT', `Card ${cid} must declare at least one executable check.`);
    }
    for (const chk of card.checks) {
      validateCheckNetworkPolicy(chk?.network_policy, `card "${cid}" check "${chk?.id ?? ''}"`);
    }
  }

  const normalizedCards = plan.cards.map((card) => {
    const cid = card.card_id.trim();
    const sid = cardToStep.get(cid)!;
    const rawDeps = Array.isArray(card.depends_on) ? card.depends_on : [];
    const depSteps: string[] = [];
    for (const dep of rawDeps) {
      const depStep = cardToStep.get(dep) ?? (stepIds.has(dep) ? dep : null);
      if (!depStep) {
        throw new ProtocolError('INVALID_ARGUMENT', `Card ${cid} depends on unknown card/step: ${dep}`);
      }
      if (depStep === sid) {
        throw new ProtocolError('INVALID_ARGUMENT', `Card ${cid} cannot depend on itself.`);
      }
      if (!depSteps.includes(depStep)) depSteps.push(depStep);
    }
    const cardLocalized = normalizeLocalizedCardMap(
      card.localized,
      `card "${cid}"`,
      isNonEmptyString(card.review_prompt),
      discoveredLocales,
    );
    return {
      ...card,
      card_id: cid,
      step_id: sid,
      depends_on: depSteps,
      ...(cardLocalized ? { localized: cardLocalized } : {}),
    };
  });

  // Atomic bilingual completeness gate: English baseline + every selected/present non-English language
  // MUST be 100% complete across milestone, all packages, and all cards — partial translation is rejected!
  const requiredNonEn = new Set<PlanContentLocale>();
  for (const loc of explicitRequiredLanguages ?? []) {
    if (loc !== 'en' && isSupportedPlanLocale(loc)) requiredNonEn.add(loc);
  }
  for (const loc of discoveredLocales) {
    if (loc !== 'en') requiredNonEn.add(loc);
  }
  if (requiredNonEn.size > 0) {
    const requiredList: PlanContentLocale[] = ['en', ...[...requiredNonEn].sort()];
    const report = evaluatePlanBilingualCompleteness(
      {
        milestone_id: plan.milestone_id.trim(),
        ...(plan.title !== undefined ? { title: plan.title } : {}),
        design_content_languages: requiredList,
        ...(normalizedPlanLocalized ? { localized: normalizedPlanLocalized } : {}),
        package_specs: normalizedPackages,
        cards: normalizedCards,
      },
      requiredList,
    );
    if (!report.atomic_complete) {
      const preview = report.missing_fields.slice(0, 8).join(', ');
      const suffix = report.missing_fields.length > 8 ? ` (+${report.missing_fields.length - 8} more)` : '';
      throw new ProtocolError(
        'INVALID_ARGUMENT',
        `bilingual_incomplete: atomic bilingual completion requires English ("en") and all selected languages (${requiredList.join(', ')}) on every milestone, package, and card. Missing: ${preview}${suffix}`,
      );
    }
    // Verify optional localized['en'] baseline consistency if supplied
    if (normalizedPlanLocalized?.en && plan.title && normalizedPlanLocalized.en.title !== plan.title.trim()) {
      throw new ProtocolError('INVALID_ARGUMENT', 'bilingual_english_mismatch: plan.localized.en.title must match plan.title.');
    }
    for (const pkg of normalizedPackages) {
      if (pkg.localized?.en && pkg.title && pkg.localized.en.title !== pkg.title.trim()) {
        throw new ProtocolError('INVALID_ARGUMENT', `bilingual_english_mismatch: package "${pkg.package_id}" localized.en.title must match package.title.`);
      }
    }
    for (const c of normalizedCards) {
      if (c.localized?.en) {
        if (c.title && c.localized.en.title !== c.title.trim()) {
          throw new ProtocolError('INVALID_ARGUMENT', `bilingual_english_mismatch: card "${c.card_id}" localized.en.title must match card.title.`);
        }
        if (c.localized.en.initial_prompt !== c.initial_prompt.trim()) {
          throw new ProtocolError('INVALID_ARGUMENT', `bilingual_english_mismatch: card "${c.card_id}" localized.en.initial_prompt must match card.initial_prompt.`);
        }
      }
    }
    if (!declaredDesignLanguages) {
      declaredDesignLanguages = requiredList;
    } else {
      for (const loc of requiredNonEn) {
        if (!declaredDesignLanguages.includes(loc)) declaredDesignLanguages.push(loc);
      }
      declaredDesignLanguages = ['en', ...declaredDesignLanguages.filter((l) => l !== 'en').sort()];
    }
  }

  // Cycle check (DFS 3-color).
  const depsByStep = new Map(normalizedCards.map((c) => [c.step_id, c.depends_on]));
  const color = new Map<string, number>();
  const visit = (node: string): void => {
    const c = color.get(node) ?? 0;
    if (c === 1) throw new ProtocolError('INVALID_ARGUMENT', `Dependency cycle detected involving step ${node}.`);
    if (c === 2) return;
    color.set(node, 1);
    for (const d of depsByStep.get(node) ?? []) visit(d);
    color.set(node, 2);
  };
  for (const c of normalizedCards) visit(c.step_id);

  let normalizedBudgetLimit: number | null = null;
  if (plan.budget_limit_units !== undefined && plan.budget_limit_units !== null) {
    if (typeof plan.budget_limit_units !== 'number' || !Number.isInteger(plan.budget_limit_units) || plan.budget_limit_units < 0) {
      throw new ProtocolError('INVALID_ARGUMENT', 'budget_limit_units must be a non-negative integer.');
    }
    normalizedBudgetLimit = plan.budget_limit_units;
  }

  let normalizedOverheadBudgetLimit: number | null = null;
  if (plan.overhead_budget_limit_units !== undefined && plan.overhead_budget_limit_units !== null) {
    if (
      typeof plan.overhead_budget_limit_units !== 'number' ||
      !Number.isInteger(plan.overhead_budget_limit_units) ||
      plan.overhead_budget_limit_units < 0
    ) {
      throw new ProtocolError('INVALID_ARGUMENT', 'overhead_budget_limit_units must be a non-negative integer.');
    }
    normalizedOverheadBudgetLimit = plan.overhead_budget_limit_units;
  }

  let normalizedCheckRuntime: ManualCheckRuntimeSpec | null = null;
  if (plan.check_runtime !== undefined && plan.check_runtime !== null) {
    if (typeof plan.check_runtime !== 'object' || Array.isArray(plan.check_runtime)) {
      throw new ProtocolError('INVALID_ARGUMENT', 'check_runtime must be an object.');
    }
    const rawRt = plan.check_runtime as unknown as Record<string, unknown>;
    for (const key of Object.keys(rawRt)) {
      if (key !== 'container_image' && key !== 'runtime') {
        throw new ProtocolError('INVALID_ARGUMENT', `check_runtime contains unknown key: ${key}`);
      }
    }
    if (typeof rawRt.container_image !== 'string' || !isPinnedImageRef(rawRt.container_image)) {
      throw new ProtocolError(
        'INVALID_ARGUMENT',
        'check_runtime.container_image must be a digest-pinned image reference (<repo>@sha256:<64-hex>).',
      );
    }
    let runtime: 'docker' | 'podman' | undefined;
    if (rawRt.runtime !== undefined) {
      if (rawRt.runtime !== 'docker' && rawRt.runtime !== 'podman') {
        throw new ProtocolError('INVALID_ARGUMENT', 'check_runtime.runtime must be "docker" or "podman".');
      }
      runtime = rawRt.runtime;
    }
    normalizedCheckRuntime = {
      container_image: rawRt.container_image,
      ...(runtime !== undefined ? { runtime } : {}),
    };
  }

  let normalizedRoleSeatRouting: FrozenRoleSeatRouting | null = null;
  if (plan.role_seat_routing !== undefined && plan.role_seat_routing !== null) {
    if (typeof plan.role_seat_routing !== 'object' || Array.isArray(plan.role_seat_routing)) {
      throw new ProtocolError('INVALID_ARGUMENT', 'role_seat_routing must be an object.');
    }
    const rawRouting = plan.role_seat_routing as unknown as Record<string, unknown>;
    const allowedRoutingKeys = new Set(['primary_host', 'implementation', 'repair', 'complex_repair', 'internal_review']);
    for (const k of Object.keys(rawRouting)) {
      if (!allowedRoutingKeys.has(k)) {
        throw new ProtocolError('INVALID_ARGUMENT', `role_seat_routing contains unknown key: ${k}`);
      }
    }
    const primaryHost = rawRouting.primary_host;
    if (
      primaryHost !== 'codex' &&
      primaryHost !== 'claude' &&
      primaryHost !== 'agy' &&
      primaryHost !== 'opencode' &&
      primaryHost !== 'grokbuild'
    ) {
      throw new ProtocolError('INVALID_ARGUMENT', 'role_seat_routing.primary_host must be "codex", "claude", "agy", "opencode", or "grokbuild".');
    }
    const normalizeSeat = (rawSeat: unknown, roleName: string, isInternalReview: boolean): FrozenRoleSeatSpec | undefined => {
      if (rawSeat === undefined || rawSeat === null) return undefined;
      if (typeof rawSeat !== 'object' || Array.isArray(rawSeat)) {
        throw new ProtocolError('INVALID_ARGUMENT', `role_seat_routing.${roleName} must be an object.`);
      }
      const seatObj = rawSeat as Record<string, unknown>;
      const rawAdapter = typeof seatObj.adapter_id === 'string' ? seatObj.adapter_id.trim() : '';
      if (!rawAdapter) {
        throw new ProtocolError('INVALID_ARGUMENT', `role_seat_routing.${roleName}.adapter_id must be a non-empty string.`);
      }
      const adapterId = isInternalReview
        ? resolveHostInternalReviewerAdapterId(rawAdapter, primaryHost)
        : canonicalizeExecutionAdapterId(rawAdapter);
      let modelId: string | null = null;
      if (seatObj.model_id !== undefined && seatObj.model_id !== null) {
        if (typeof seatObj.model_id !== 'string') {
          throw new ProtocolError('INVALID_ARGUMENT', `role_seat_routing.${roleName}.model_id must be a string or null.`);
        }
        const trimmedModel = seatObj.model_id.trim();
        modelId = trimmedModel && trimmedModel !== 'default' ? trimmedModel : null;
      }
      let effort: RoleSeatReasoningEffort | null = null;
      if (seatObj.reasoning_effort !== undefined && seatObj.reasoning_effort !== null) {
        if (!isValidReasoningEffort(seatObj.reasoning_effort)) {
          throw new ProtocolError('INVALID_ARGUMENT', `role_seat_routing.${roleName}.reasoning_effort must be one of ${VALID_REASONING_EFFORTS.join(', ')}, or null.`);
        }
        effort = seatObj.reasoning_effort;
      }
      // Core 5 seats (including internal review) are always enabled; normalize legacy `enabled: false` to `true`.
      const enabled = isInternalReview ? true : seatObj.enabled === undefined ? undefined : true;
      return {
        adapter_id: adapterId,
        model_id: modelId,
        reasoning_effort: effort,
        ...(enabled !== undefined ? { enabled } : {}),
      };
    };
    const implSeat = normalizeSeat(rawRouting.implementation, 'implementation', false);
    const repairSeat = normalizeSeat(rawRouting.repair, 'repair', false);
    const complexSeat = normalizeSeat(rawRouting.complex_repair, 'complex_repair', false);
    const internalRevSeat = normalizeSeat(rawRouting.internal_review, 'internal_review', true);
    normalizedRoleSeatRouting = {
      primary_host: primaryHost,
      ...(implSeat ? { implementation: implSeat } : {}),
      ...(repairSeat ? { repair: repairSeat } : {}),
      ...(complexSeat ? { complex_repair: complexSeat } : {}),
      ...(internalRevSeat ? { internal_review: internalRevSeat } : {}),
    };
  }

  let normalizedExternalReviewRouting: FrozenExternalReviewerRouting | null = null;
  if (plan.external_review_routing !== undefined && plan.external_review_routing !== null) {
    if (typeof plan.external_review_routing !== 'object' || Array.isArray(plan.external_review_routing)) {
      throw new ProtocolError('INVALID_ARGUMENT', 'external_review_routing must be an object.');
    }
    const rawExt = plan.external_review_routing as unknown as Record<string, unknown>;
    const strategy = rawExt.strategy === 'round_robin' ? 'round_robin' : rawExt.strategy === 'priority' ? 'priority' : null;
    if (!strategy) {
      throw new ProtocolError('INVALID_ARGUMENT', 'external_review_routing.strategy must be "priority" or "round_robin".');
    }
    const rawOffset = rawExt.round_robin_offset ?? 0;
    if (typeof rawOffset !== 'number' || !Number.isInteger(rawOffset) || rawOffset < 0) {
      throw new ProtocolError('INVALID_ARGUMENT', 'external_review_routing.round_robin_offset must be a non-negative integer.');
    }
    if (!Array.isArray(rawExt.seats)) {
      throw new ProtocolError('INVALID_ARGUMENT', 'external_review_routing.seats must be an array.');
    }
    const seats: FrozenExternalReviewerSeat[] = [];
    const seenSeatIds = new Set<string>();
    for (const rawSeat of rawExt.seats) {
      if (!rawSeat || typeof rawSeat !== 'object' || Array.isArray(rawSeat)) {
        throw new ProtocolError('INVALID_ARGUMENT', 'external_review_routing.seats entries must be objects.');
      }
      const sObj = rawSeat as Record<string, unknown>;
      if (typeof sObj.seat_id !== 'string' || !sObj.seat_id.trim()) {
        throw new ProtocolError('INVALID_ARGUMENT', 'external_review_routing seat requires a non-empty seat_id.');
      }
      if (typeof sObj.adapter_id !== 'string' || !sObj.adapter_id.trim()) {
        throw new ProtocolError('INVALID_ARGUMENT', 'external_review_routing seat requires a non-empty adapter_id.');
      }
      const seatId = sObj.seat_id.trim();
      if (seenSeatIds.has(seatId)) {
        throw new ProtocolError('INVALID_ARGUMENT', `external_review_routing contains duplicate seat_id "${seatId}".`);
      }
      seenSeatIds.add(seatId);
      const adapterId = canonicalizeExecutionAdapterId(sObj.adapter_id);
      const modelId =
        sObj.model_id === undefined || sObj.model_id === null || (typeof sObj.model_id === 'string' && !sObj.model_id.trim())
          ? null
          : typeof sObj.model_id === 'string'
            ? sObj.model_id.trim()
            : (() => {
                throw new ProtocolError('INVALID_ARGUMENT', `external_review_routing seat "${seatId}" model_id must be a string or null.`);
              })();
      let effort: ReasoningEffort | null = null;
      if (sObj.reasoning_effort !== undefined && sObj.reasoning_effort !== null && sObj.reasoning_effort !== '') {
        if (typeof sObj.reasoning_effort !== 'string' || !isValidReasoningEffort(sObj.reasoning_effort)) {
          throw new ProtocolError('INVALID_ARGUMENT', `external_review_routing seat "${seatId}" has invalid reasoning_effort.`);
        }
        effort = sObj.reasoning_effort;
      }
      const priority = typeof sObj.priority === 'number' && Number.isFinite(sObj.priority) ? Math.trunc(sObj.priority) : 100;
      const purposes = Array.isArray(sObj.purposes)
        ? [...new Set(sObj.purposes.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).map((p) => p.trim()))]
        : [];
      const tags = Array.isArray(sObj.tags)
        ? [...new Set(sObj.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0).map((t) => t.trim()))]
        : [];
      seats.push({
        seat_id: seatId,
        adapter_id: adapterId,
        model_id: modelId,
        reasoning_effort: effort,
        priority,
        purposes,
        tags,
      });
    }
    let tagPriorities: Record<string, number> | undefined;
    if (rawExt.tag_priorities !== undefined && rawExt.tag_priorities !== null) {
      if (typeof rawExt.tag_priorities !== 'object' || Array.isArray(rawExt.tag_priorities)) {
        throw new ProtocolError('INVALID_ARGUMENT', 'external_review_routing.tag_priorities must be an object.');
      }
      tagPriorities = {};
      for (const [tk, tv] of Object.entries(rawExt.tag_priorities as Record<string, unknown>)) {
        if (tk.trim() && typeof tv === 'number' && Number.isFinite(tv)) {
          tagPriorities[tk.trim()] = Math.trunc(tv);
        }
      }
    }
    normalizedExternalReviewRouting = {
      strategy,
      round_robin_offset: rawOffset,
      seats,
      ...(tagPriorities && Object.keys(tagPriorities).length > 0 ? { tag_priorities: tagPriorities } : {}),
    };
  }

  const normalizedWorkerAdapterId = canonicalizeExecutionAdapterId(plan.worker_adapter_id?.trim() || 'codex-cli');
  let normalizedInternalReviewerId =
    typeof plan.internal_reviewer_adapter_id === 'string' && plan.internal_reviewer_adapter_id.trim()
      ? canonicalizeExecutionAdapterId(plan.internal_reviewer_adapter_id)
      : null;
  // R1-01: Formal seat-routed plans always enforce host internal independent review — legacy null/disabled fields are normalized to active.
  if (normalizedRoleSeatRouting?.internal_review) {
    normalizedRoleSeatRouting.internal_review.enabled = true;
    if (!normalizedInternalReviewerId) {
      normalizedInternalReviewerId = canonicalizeExecutionAdapterId(normalizedRoleSeatRouting.internal_review.adapter_id);
    }
  }

  let normalizedExternalReviewerId =
    typeof plan.external_reviewer_adapter_id === 'string' && plan.external_reviewer_adapter_id.trim()
      ? canonicalizeExecutionAdapterId(plan.external_reviewer_adapter_id)
      : null;
  if (normalizedExternalReviewRouting) {
    const firstCardSeat = selectExternalReviewSeatForCard({
      routing: normalizedExternalReviewRouting,
      card: normalizedCards[0] ?? null,
      card_index: 0,
      purpose: 'card_review',
    });
    if (!normalizedExternalReviewerId && firstCardSeat) {
      normalizedExternalReviewerId = firstCardSeat.adapter_id;
    }
  }

  // Enforce consistent card-level verification_policy on seat-routed plans so legacy `internal_independent_review_enabled: false`
  // can never silently produce a zero-review plan while preserving non-seat-routed low-level engine plans untouched.
  const finalNormalizedCards = normalizedRoleSeatRouting?.internal_review
    ? normalizedCards.map((c) => {
        const vp = { ...(c.verification_policy ?? {}) };
        vp.internal_independent_review_enabled = true;
        if (normalizedExternalReviewRouting !== null) {
          const cardSeat = selectExternalReviewSeatForCard({
            routing: normalizedExternalReviewRouting,
            card: c,
            card_index: normalizedCards.indexOf(c),
            purpose: 'card_review',
          });
          vp.external_reviewer_configured = Boolean(cardSeat || normalizedExternalReviewerId);
          vp.external_review_mode = vp.external_reviewer_configured ? 'required' : 'optional';
        }
        return { ...c, verification_policy: vp };
      })
    : normalizedCards;

  const canonicalPlanPayload = {
    milestone_id: plan.milestone_id.trim(),
    packages: normalizedPackages,
    cards: finalNormalizedCards,
    worker_adapter_id: normalizedWorkerAdapterId,
    internal_reviewer_adapter_id: normalizedInternalReviewerId,
    external_reviewer_adapter_id: normalizedExternalReviewerId,
    ...(normalizedRoleSeatRouting !== null ? { role_seat_routing: normalizedRoleSeatRouting } : {}),
    ...(normalizedExternalReviewRouting !== null ? { external_review_routing: normalizedExternalReviewRouting } : {}),
    account_group_id: plan.account_group_id?.trim() || 'default-local',
    resource_scope_id: plan.resource_scope_id?.trim() || projectId,
    budget_limit_units: normalizedBudgetLimit,
    ...(normalizedOverheadBudgetLimit !== null ? { overhead_budget_limit_units: normalizedOverheadBudgetLimit } : {}),
    ...(normalizedCheckRuntime !== null ? { check_runtime: normalizedCheckRuntime } : {}),
    ...(declaredDesignLanguages !== null ? { design_content_languages: declaredDesignLanguages } : {}),
    ...(normalizedPlanLocalized !== undefined ? { localized: normalizedPlanLocalized } : {}),
  };
  const planDigest = canonicalDigest(canonicalPlanPayload);

  return {
    kind: 'autonomous_delivery_plan_v1',
    milestone_id: canonicalPlanPayload.milestone_id,
    title: plan.title?.trim() || canonicalPlanPayload.milestone_id,
    ...(declaredDesignLanguages !== null ? { design_content_languages: declaredDesignLanguages } : {}),
    ...(normalizedPlanLocalized !== undefined ? { localized: normalizedPlanLocalized } : {}),
    plan_digest: planDigest,
    packages: normalizedPackages.map((p) => p.package_id),
    package_specs: normalizedPackages,
    cards: finalNormalizedCards,
    worker_adapter_id: canonicalPlanPayload.worker_adapter_id,
    internal_reviewer_adapter_id: canonicalPlanPayload.internal_reviewer_adapter_id,
    external_reviewer_adapter_id: canonicalPlanPayload.external_reviewer_adapter_id,
    ...(normalizedRoleSeatRouting !== null ? { role_seat_routing: normalizedRoleSeatRouting } : {}),
    ...(normalizedExternalReviewRouting !== null ? { external_review_routing: normalizedExternalReviewRouting } : {}),
    account_group_id: canonicalPlanPayload.account_group_id,
    resource_scope_id: canonicalPlanPayload.resource_scope_id,
    budget_limit_units: canonicalPlanPayload.budget_limit_units,
    overhead_budget_limit_units: normalizedOverheadBudgetLimit,
    ...(normalizedCheckRuntime !== null ? { check_runtime: normalizedCheckRuntime } : {}),
    approved_by_actor_ref: actorRef,
    approved_by_session_ref: sessionRef,
    approved_at: new Date().toISOString(),
  };
}

/** Public idempotent plan-approval entry (Item 01):
 * Approving a plan with ready cards persists the frozen run & step graph once.
 * Re-submitting the SAME `(project_id, approval_id)` returns the existing run with `created: false`
 * and NEVER creates a second run or duplicate logical claim! */
export function approveAndStartPlan(input: {
  project_db: Database.Database;
  control_db?: Database.Database | null;
  project_id: string;
  approval_id: string;
  actor_ref: string;
  session_ref: string;
  plan: AutonomousPlanSpec;
  /** When true (manual mode 2a), commits the `plan_approved` event inside the exact same
   * SQLite transaction as run/binding/step creation without swallowing errors, and verifies
   * the matching `plan_approved` event exists on idempotent replay. */
  require_atomic_approval_event?: boolean;
  /** When true (manual mode 2b ONLY), omits read-only predecessors from `steps.promotions`
   * while keeping full `steps.dependencies`. Formal service callers leave this false so
   * `definition_conflict:promotion_required_on_readonly_predecessor:*` stays enforced. */
  readonly_completion_only_dependencies?: boolean;
  /** Optional policy-enforced design languages (e.g. ['en', 'zh-CN']); when non-English locales are
   * included, plan approval fails closed unless EVERY milestone, package, and card is atomically complete. */
  required_languages?: readonly PlanContentLocale[];
}): ApprovePlanResult {
  if (!input.approval_id || !input.approval_id.trim()) {
    throw new ProtocolError('INVALID_ARGUMENT', 'approval_id is required.');
  }
  ensureAutonomousDeliverySchema(input.project_db, input.control_db ?? null);
  const approvalId = input.approval_id.trim();
  const normalized = validateAndNormalizePlan(
    input.project_id,
    input.plan,
    input.actor_ref,
    input.session_ref,
    input.required_languages,
  );
  const atomicEvent = input.require_atomic_approval_event === true;

  const res = atomic(input.project_db, () => {
    const existing = input.project_db
      .prepare('SELECT run_id, snapshot_id, frozen_body FROM runs WHERE project_id=? AND approval_id=? LIMIT 1')
      .get(input.project_id, approvalId) as { run_id: string; snapshot_id: string; frozen_body: string } | undefined;

    if (existing) {
      let existingBody: Partial<StoredAutonomousPlanBody> = {};
      try {
        existingBody = JSON.parse(existing.frozen_body) as Partial<StoredAutonomousPlanBody>;
      } catch { /* ignore */ }
      if (existingBody.plan_digest && existingBody.plan_digest !== normalized.plan_digest) {
        throw new ProtocolError('CONFLICT', `approval_id "${approvalId}" is already bound to a different plan digest.`);
      }
      if (atomicEvent) {
        const matchedEvent = input.project_db
          .prepare(
            `SELECT event_id FROM events
             WHERE json_extract(body, '$.type') = 'plan_approved'
               AND json_extract(body, '$.run_id') = ?
               AND json_extract(body, '$.approval_id') = ?
             LIMIT 1`,
          )
          .get(existing.run_id, approvalId) as { event_id: string } | undefined;
        if (!matchedEvent) {
          throw new ProtocolError(
            'EVIDENCE_INVALID',
            `Existing run "${existing.run_id}" for approval_id "${approvalId}" is missing its authoritative plan_approved event.`,
            'APPROVAL_EVENT_MISSING',
          );
        }
      }
      const stepRows = input.project_db
        .prepare('SELECT node_id, lifecycle FROM steps WHERE run_id=? ORDER BY node_id ASC')
        .all(existing.run_id) as { node_id: string; lifecycle: string }[];
      return {
        run_id: existing.run_id,
        approval_id: approvalId,
        snapshot_id: existing.snapshot_id,
        milestone_id: existingBody.milestone_id ?? normalized.milestone_id,
        plan_digest: existingBody.plan_digest ?? normalized.plan_digest,
        created: false,
        ready_step_ids: stepRows.filter((s) => s.lifecycle === 'ready').map((s) => s.node_id),
        total_steps: stepRows.length,
      };
    }

    const runId = randomUUID();
    const snapshotId = randomUUID();
    const now = normalized.approved_at;
    const provenance = JSON.stringify({
      approval_id: approvalId,
      approved_by: input.actor_ref,
      session_ref: input.session_ref,
    });

    input.project_db
      .prepare('INSERT INTO run_identities(run_id, project_id, milestone_id, provenance) VALUES(?,?,?,?)')
      .run(runId, input.project_id, normalized.milestone_id, provenance);

    input.project_db
      .prepare(
        `INSERT INTO runs(run_id, project_id, snapshot_id, approval_id, resource_scope_id, maintenance_epoch, intent, wait_reason, frozen_body, created_at)
         VALUES(?,?,?,?,?,1,'running',NULL,?,?)`,
      )
      .run(runId, input.project_id, snapshotId, approvalId, normalized.resource_scope_id, JSON.stringify(normalized), now);

    input.project_db
      .prepare('INSERT OR IGNORE INTO binding_identities(run_id, generation, control_session_ref, provenance) VALUES(?,1,?,?)')
      .run(runId, input.session_ref, provenance);

    input.project_db
      .prepare("INSERT OR IGNORE INTO bindings(run_id, generation, control_session_ref, status) VALUES(?,1,?,'active')")
      .run(runId, input.session_ref);

    const modeByStep = new Map<string, 'read' | 'write'>(
      normalized.cards.map((c) => [c.step_id, c.mode === 'read' ? 'read' : 'write']),
    );
    const filterReadonlyPromotions = input.readonly_completion_only_dependencies === true;
    const readySteps: string[] = [];
    for (const card of normalized.cards) {
      const lifecycle = card.depends_on.length === 0 ? 'ready' : 'pending';
      if (lifecycle === 'ready') readySteps.push(card.step_id);
      const promotionDeps = filterReadonlyPromotions
        ? card.depends_on.filter((dep) => modeByStep.get(dep) !== 'read')
        : card.depends_on;
      input.project_db
        .prepare(
          `INSERT INTO steps(run_id, node_id, dependencies, promotions, mode, lifecycle, active_attempt_id, disposition)
           VALUES(?,?,?,?,?,?,NULL,NULL)`,
        )
        .run(runId, card.step_id, JSON.stringify(card.depends_on), JSON.stringify(promotionDeps), card.mode ?? 'write', lifecycle);
    }

    if (atomicEvent) {
      insertProjectDomainEventInTx(input.project_db, input.project_id, 'plan_approved', {
        run_id: runId,
        approval_id: approvalId,
        snapshot_id: snapshotId,
        milestone_id: normalized.milestone_id,
        plan_digest: normalized.plan_digest,
        actor_ref: input.actor_ref,
        ready_step_ids: readySteps,
        total_steps: normalized.cards.length,
      });
    }

    return {
      run_id: runId,
      approval_id: approvalId,
      snapshot_id: snapshotId,
      milestone_id: normalized.milestone_id,
      plan_digest: normalized.plan_digest,
      created: true,
      ready_step_ids: readySteps,
      total_steps: normalized.cards.length,
    };
  });

  if (res.created && !atomicEvent) {
    appendProjectDomainEvent(input.project_db, input.project_id, 'plan_approved', {
      run_id: res.run_id,
      approval_id: res.approval_id,
      snapshot_id: res.snapshot_id,
      milestone_id: res.milestone_id,
      plan_digest: res.plan_digest,
      actor_ref: input.actor_ref,
      ready_step_ids: res.ready_step_ids,
      total_steps: res.total_steps,
    });
  }

  return res;
}

export { reconcileOrphanedBudgetHolds };

/** Atomically create paired durable `budget_reservations` (+ optional `control_db.account_reservations`)
 * BEFORE any worker or reviewer process is spawned (Item 04).
 * - Enforces explicit `budget_limit_units: 0` (ZERO sends!) and positive caps cleanly.
 * - Rolls back/releases the `project_db` hold immediately if `control_db.account_reservations` write fails
 *   so ZERO `1/0` dangling project holds remain! */
export function reserveAttemptBudget(input: {
  project_db: Database.Database;
  control_db?: Database.Database | null;
  require_control_db?: boolean;
  project_id: string;
  run_id: string;
  step_id: string;
  attempt_id: string;
  approval_id: string;
  account_group_id: string;
  resource_scope_id: string;
  budget_limit_units?: number | null;
  overhead_budget_limit_units?: number | null;
  reservation_class?: 'normal' | 'overhead';
  round: number;
  predecessor_attempt_id: string | null;
  owner_instance_id: string | null;
}): {
  ok: boolean;
  reservation_id?: string;
  account_reservation_id?: string | null;
  guard_evidence?: Record<string, unknown>;
  reason?: string;
} {
  if (input.require_control_db && !input.control_db) {
    return { ok: false, reason: 'control_db_required' };
  }
  const reservationId = randomUUID();
  const resClass: 'normal' | 'overhead' = input.reservation_class ?? 'normal';
  if (input.control_db) {
    ensureAutonomousDeliverySchema(input.project_db, input.control_db);
  }
  const hasControlAccounts = Boolean(input.control_db && tableExists(input.control_db, 'account_reservations'));
  if (input.require_control_db && !hasControlAccounts) {
    return { ok: false, reason: 'control_db_required' };
  }
  const accountReservationId = hasControlAccounts ? randomUUID() : null;
  const operationId = `${resClass === 'overhead' ? 'review' : 'reserve'}:${input.run_id}:${input.attempt_id}`;
  const now = new Date().toISOString();
  const evidenceRef = `reservation:${reservationId}`;
  const provenanceJson = JSON.stringify({
    round: input.round,
    reservation_class: resClass,
    predecessor_attempt_id: input.predecessor_attempt_id,
    owner_instance_id: input.owner_instance_id,
  });
  const capacityBasis = JSON.stringify({ account_group_id: input.account_group_id, observed_at: now });
  const requestBody = JSON.stringify({
    project_id: input.project_id,
    run_id: input.run_id,
    step_id: input.step_id,
    attempt_id: input.attempt_id,
    reservation_class: resClass,
    round: input.round,
    predecessor_attempt_id: input.predecessor_attempt_id,
  });
  const admissionBody = JSON.stringify({ admitted_at: now, reservation_class: resClass, owner_instance_id: input.owner_instance_id });
  const approvalBody = JSON.stringify({ approval_id: input.approval_id });
  const holdBody = JSON.stringify({ units: 1, held_at: now });
  const amountsBody = JSON.stringify([{ metric: resClass === 'overhead' ? 'review_slot' : 'attempt_slot', amount: 1 }]);
  const resourceRecordsBody = JSON.stringify([{ scope: input.resource_scope_id, group: input.account_group_id }]);

  const projectReserved = atomic(input.project_db, () => {
    const hasExplicitOverheadCap =
      input.overhead_budget_limit_units !== null && input.overhead_budget_limit_units !== undefined;
    const hasBudgetCap = input.budget_limit_units !== null && input.budget_limit_units !== undefined;

    if (hasExplicitOverheadCap) {
      if (resClass === 'overhead') {
        if (input.overhead_budget_limit_units! <= 0) {
          return { ok: false as const, reason: `overhead_budget_limit_reached:0/${input.overhead_budget_limit_units}` };
        }
        const usedOh = (input.project_db
          .prepare("SELECT COUNT(*) AS cnt FROM budget_reservations WHERE run_id=? AND class='overhead' AND status IN ('held','settled')")
          .get(input.run_id) as { cnt: number }).cnt;
        if (usedOh >= input.overhead_budget_limit_units!) {
          return { ok: false as const, reason: `overhead_budget_limit_reached:${usedOh}/${input.overhead_budget_limit_units}` };
        }
      } else if (hasBudgetCap) {
        if (input.budget_limit_units! <= 0) {
          return { ok: false as const, reason: `budget_limit_reached:0/${input.budget_limit_units}` };
        }
        const usedNorm = (input.project_db
          .prepare("SELECT COUNT(*) AS cnt FROM budget_reservations WHERE run_id=? AND class='normal' AND status IN ('held','settled')")
          .get(input.run_id) as { cnt: number }).cnt;
        if (usedNorm >= input.budget_limit_units!) {
          return { ok: false as const, reason: `budget_limit_reached:${usedNorm}/${input.budget_limit_units}` };
        }
      }
    } else if (hasBudgetCap) {
      // Unified approved ceiling across EVERY model call (`normal` + `overhead`) when no separate overhead cap is granted!
      if (input.budget_limit_units! <= 0) {
        return { ok: false as const, reason: `budget_limit_reached:0/${input.budget_limit_units}` };
      }
      const usedTotal = (input.project_db
        .prepare("SELECT COUNT(*) AS cnt FROM budget_reservations WHERE run_id=? AND status IN ('held','settled')")
        .get(input.run_id) as { cnt: number }).cnt;
      if (usedTotal >= input.budget_limit_units!) {
        return { ok: false as const, reason: `budget_limit_reached:${usedTotal}/${input.budget_limit_units}` };
      }
    }

    input.project_db
      .prepare('INSERT OR IGNORE INTO attempt_identities(attempt_id, run_id, logical_step_key, provenance) VALUES(?,?,?,?)')
      .run(input.attempt_id, input.run_id, input.step_id, provenanceJson);

    input.project_db
      .prepare(
        `INSERT INTO budget_reservations(
           reservation_id, operation_id, project_id, run_id, attempt_id,
           account_group_id, resource_scope_id, class, evidence_ref,
           capacity_basis, request_body, admission_body, approval, hold,
           amounts, resource_records, status, phase, receipt_id,
           settlement_body, settlement_result, blocked_reason)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'held','confirmed',NULL,NULL,NULL,NULL)`,
      )
      .run(
        reservationId,
        operationId,
        input.project_id,
        input.run_id,
        input.attempt_id,
        input.account_group_id,
        input.resource_scope_id,
        resClass,
        evidenceRef,
        capacityBasis,
        requestBody,
        admissionBody,
        approvalBody,
        holdBody,
        amountsBody,
        resourceRecordsBody,
      );
    return { ok: true as const };
  });

  if (!projectReserved.ok) {
    return projectReserved;
  }

  if (accountReservationId && input.control_db) {
    try {
      atomic(input.control_db, () => {
        input.control_db!
          .prepare(
            `INSERT INTO account_reservations(
               reservation_id, operation_id, project_id, run_id, attempt_id,
               account_group_id, resource_scope_id, class, evidence_ref,
               capacity_basis, request_body, admission_body, approval, hold,
               amounts, resource_records, status, phase, receipt_id,
               settlement_body, settlement_result, blocked_reason)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'held','confirmed',NULL,NULL,NULL,NULL)`,
          )
          .run(
            accountReservationId,
            operationId,
            input.project_id,
            input.run_id,
            input.attempt_id,
            input.account_group_id,
            input.resource_scope_id,
            resClass,
            evidenceRef,
            capacityBasis,
            requestBody,
            admissionBody,
            approvalBody,
            holdBody,
            amountsBody,
            resourceRecordsBody,
          );
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      atomic(input.project_db, () => {
        input.project_db
          .prepare("UPDATE budget_reservations SET status='released', blocked_reason=? WHERE reservation_id=? AND status='held'")
          .run(`account_reservation_failed:${msg}`, reservationId);
      });
      return { ok: false, reason: `account_reservation_failed:${msg}` };
    }
  }

  return {
    ok: true,
    reservation_id: reservationId,
    account_reservation_id: accountReservationId,
    guard_evidence: {
      reservation_id: reservationId,
      account_reservation_id: accountReservationId,
      account_group_id: input.account_group_id,
      resource_scope_id: input.resource_scope_id,
      reserved_at: now,
    },
  };
}
