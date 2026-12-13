import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import type {
  AdapterEnvironmentProbe,
  AdapterReadinessEvaluation,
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

export interface ManualCheckRuntimeSpec {
  readonly container_image: string;
  readonly runtime?: 'docker' | 'podman';
}

export interface AutonomousPackageSpec {
  package_id: string;
  title?: string;
  integration_checks?: CheckCommandSpec[];
}

export interface AutonomousCardSpec {
  card_id: string;
  step_id?: string;
  package_id: string;
  title?: string;
  mode?: 'read' | 'write';
  allowed_paths: string[];
  extra_readonly_paths?: string[];
  depends_on?: string[];
  initial_prompt: string;
  model: string;
  checks: CheckCommandSpec[];
  verification_policy?: Partial<VerificationPolicy>;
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
}

export interface StoredAutonomousPlanBody {
  kind: 'autonomous_delivery_plan_v1';
  milestone_id: string;
  title: string;
  plan_digest: string;
  packages: string[];
  package_specs: AutonomousPackageSpec[];
  cards: Array<AutonomousCardSpec & { step_id: string; depends_on: string[]; mode?: 'read' | 'write' }>;
  worker_adapter_id: string;
  internal_reviewer_adapter_id: string | null;
  external_reviewer_adapter_id: string | null;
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

/** Validate and normalize an AutonomousPlanSpec using the exact canonical plan_digest algorithm
 * shared by both preview and approveAndStartPlan. */
export function normalizeAutonomousPlan(
  projectId: string,
  plan: AutonomousPlanSpec,
  actorRef: string,
  sessionRef: string,
): StoredAutonomousPlanBody {
  return validateAndNormalizePlan(projectId, plan, actorRef, sessionRef);
}

function validateAndNormalizePlan(
  projectId: string,
  plan: AutonomousPlanSpec,
  actorRef: string,
  sessionRef: string,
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
    normalizedPackages.push({
      package_id: id,
      ...(pkg.title ? { title: pkg.title } : {}),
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
    return {
      ...card,
      card_id: cid,
      step_id: sid,
      depends_on: depSteps,
    };
  });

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

  const canonicalPlanPayload = {
    milestone_id: plan.milestone_id.trim(),
    packages: normalizedPackages,
    cards: normalizedCards,
    worker_adapter_id: plan.worker_adapter_id?.trim() || 'codex-cli',
    internal_reviewer_adapter_id: plan.internal_reviewer_adapter_id ?? null,
    external_reviewer_adapter_id: plan.external_reviewer_adapter_id ?? null,
    account_group_id: plan.account_group_id?.trim() || 'default-local',
    resource_scope_id: plan.resource_scope_id?.trim() || projectId,
    budget_limit_units: normalizedBudgetLimit,
    ...(normalizedOverheadBudgetLimit !== null ? { overhead_budget_limit_units: normalizedOverheadBudgetLimit } : {}),
    ...(normalizedCheckRuntime !== null ? { check_runtime: normalizedCheckRuntime } : {}),
  };
  const planDigest = canonicalDigest(canonicalPlanPayload);

  return {
    kind: 'autonomous_delivery_plan_v1',
    milestone_id: canonicalPlanPayload.milestone_id,
    title: plan.title?.trim() || canonicalPlanPayload.milestone_id,
    plan_digest: planDigest,
    packages: normalizedPackages.map((p) => p.package_id),
    package_specs: normalizedPackages,
    cards: normalizedCards,
    worker_adapter_id: canonicalPlanPayload.worker_adapter_id,
    internal_reviewer_adapter_id: canonicalPlanPayload.internal_reviewer_adapter_id,
    external_reviewer_adapter_id: canonicalPlanPayload.external_reviewer_adapter_id,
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
}): ApprovePlanResult {
  if (!input.approval_id || !input.approval_id.trim()) {
    throw new ProtocolError('INVALID_ARGUMENT', 'approval_id is required.');
  }
  ensureAutonomousDeliverySchema(input.project_db, input.control_db ?? null);
  const approvalId = input.approval_id.trim();
  const normalized = validateAndNormalizePlan(input.project_id, input.plan, input.actor_ref, input.session_ref);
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
