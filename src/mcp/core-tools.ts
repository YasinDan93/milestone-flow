import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type Database from 'better-sqlite3';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { resolveExistingPathPosixOrder } from '../host/shared/trusted-paths.ts';
import {
  computeLiveCandidateDigest,
  refreshExpiredPresentationsIfNeeded,
} from '../application/acceptance.ts';
import {
  appendProjectDomainEvent,
  ensureAutonomousDeliverySchema,
  insertProjectDomainEventInTx,
  reserveAttemptBudget,
  tableExists,
  type AutonomousCardSpec,
  type StoredAutonomousPlanBody,
} from '../application/autonomous-runner-plan.ts';
import { ensureReviewDurabilityTables } from '../application/closeout.ts';
import {
  assertNoLiveRestoreMaintenanceLock,
  assertNoRestoreMaintenanceLockFilePresentSync,
} from '../application/maintenance-lock.ts';
import { captureFullVerificationInputSnapshot } from '../application/mcp-verification-snapshot.ts';
import {
  applyManualPostReviewDriftInvalidation,
  captureLiveSnapshotForManualSubmission,
  captureManualVerificationSnapshot,
  ensureManual2bSchema,
  normalizeManualReadonlyPromotionDepsInTx,
  reconcileManualSettlementJournal,
  refreshManualExpiredPresentation,
  verifyManualPresentationLiveReadOnly,
  type ManualPresentationRow,
} from '../application/manual-runtime.ts';
import { buildProjectOverview } from '../application/progress.ts';
import { evaluatePendingStepPreconditionsInTx, type PromotedFileSnapshot } from '../application/promotion.ts';
import { consumeTerminationObligations } from '../application/control.ts';
import { reconcileOrphanedBudgetHolds } from '../application/recovery-holds.ts';
import {
  reconcileOnStartup,
  reconcileProjectRunsOnStartup,
  reconcileQualificationOperationsAsync,
} from '../application/recovery-startup.ts';
import {
  isAnyControlPlaneLockHeldInCurrentContext,
  withControlPlaneWriteLockAsync,
} from '../application/write-coordinator.ts';
import { evaluateReviewReceiptEvidence, isValidReviewEvidenceDeclaration } from '../application/review-evidence.ts';
import { canonicalDigest } from '../protocol/canonical-json.ts';
import { ProtocolError, protocolFailure } from '../protocol/errors.ts';
import { assertRelPath } from '../protocol/scalars.ts';
import { atomic } from '../storage/project-store.ts';
import { isFormalServiceRunningReadOnly } from '../host/shared/workspace-runtime.ts';

/** Standard M2 core MCP tool names exposed to IDE/CLI agents.
 * Deliberately excludes plan approval and human acceptance signing:
 * both remain Owner-only actions through the local formal UI/CLI. */
export const CORE_MCP_TOOL_NAMES = [
  'mf_status',
  'mf_claim_card',
  'mf_submit_candidate',
  'mf_request_review',
  'mf_get_presentation',
  'mf_recover',
] as const;

export type CoreMcpToolName = (typeof CORE_MCP_TOOL_NAMES)[number];

/** Argument keys rejected anywhere in tool payloads to prevent identity or owner-authority spoofing. */
export const FORBIDDEN_CORE_MCP_AUTHORITY_KEYS = new Set([
  'actor',
  'actor_ref',
  'actor_kind',
  'credential',
  'bearer_token',
  'authorization',
  'approval_authority',
  'permissions',
  'scopes',
  'owner_decision',
  'decision_receipt_id',
  'accept_presentation',
  'approve_plan',
  'bypass_budget',
  'bypass_review',
]);

const EMBEDDED_SECRET_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: 'mf_control_token', regex: new RegExp(`\\b${['mf', 'ctrl'].join('-')}-[A-Za-z0-9._-]{6,}`) },
  { label: 'mf_effect_token', regex: new RegExp(`\\b${['mf', 'eff'].join('-')}-[A-Za-z0-9._-]{6,}`) },
  { label: 'bearer_token', regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/ },
  { label: 'api_secret_key', regex: /\bsk-[A-Za-z0-9_-]{16,}/ },
  { label: 'private_key_block', regex: new RegExp(['-----BEGIN ', '(?:[A-Z0-9 ]+ )?PRIVATE KEY-----'].join('')) },
];

export interface CoreMcpToolDefinition {
  name: CoreMcpToolName;
  description: string;
  inputSchema: {
    type: 'object';
    additionalProperties: false;
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export const CORE_MCP_TOOL_DEFINITIONS: readonly CoreMcpToolDefinition[] = [
  {
    name: 'mf_status',
    description:
      'Inspect the active Milestone Flow milestone, card lifecycles, dual-ledger budget usage/remaining units, isolation mode, pending human decisions, and unresolved side-effect fences (read-only, 0 model calls).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        run_id: { type: 'string', description: 'Optional specific run_id; defaults to the latest run for the bound project.' },
      },
    },
  },
  {
    name: 'mf_claim_card',
    description:
      'Claim the next ready card (or a specified ready card) strictly inside an Owner-approved run and dual-DB budget gate. Never approves plans or bypasses unresolved side-effect fences.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        run_id: { type: 'string', description: 'Optional run_id; defaults to the latest running run.' },
        card_id: { type: 'string', description: 'Optional specific card_id to claim; defaults to the next ready card in plan order.' },
        idempotency_key: { type: 'string', description: 'Stable caller idempotency key to avoid duplicate claims/budget holds on retry.' },
      },
    },
  },
  {
    name: 'mf_submit_candidate',
    description:
      'Freeze the current candidate files for a claimed attempt into an immutable canonical SHA-256 + file-mode manifest after validating path scope, rejecting symlinks/non-regular files, and scanning for embedded secrets.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        attempt_id: { type: 'string', description: 'Active attempt_id returned by mf_claim_card.' },
        scope_paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional subset of the card allowed_paths to snapshot; defaults to all card allowed_paths.',
        },
        summary: { type: 'string', description: 'Optional concise implementation summary for reviewers.' },
      },
      required: ['attempt_id'],
    },
  },
  {
    name: 'mf_request_review',
    description:
      'Enqueue an independent review request in the durable review_outbox with a paired dual-DB overhead budget reservation and distinct reviewer session identity, preserving D13 strict isolation evidence requirements.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        attempt_id: { type: 'string', description: 'Implementer attempt_id that produced the submitted candidate.' },
        candidate_digest: { type: 'string', description: 'Exact sha256:... candidate_digest returned by mf_submit_candidate.' },
        stage: {
          type: 'string',
          enum: ['internal_independent', 'external_reviewer'],
          description: 'Review stage to enqueue (defaults to internal_independent).',
        },
        reviewer_adapter_id: {
          type: 'string',
          description: 'Optional reviewer adapter override; defaults to the frozen plan reviewer adapter.',
        },
      },
      required: ['attempt_id', 'candidate_digest'],
    },
  },
  {
    name: 'mf_get_presentation',
    description:
      'Retrieve the pending human acceptance presentation after verifying live workspace files byte-for-byte and mode-for-mode against the reviewed candidate_digest (anti-TOCTOU). Never signs human acceptance.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        run_id: { type: 'string', description: 'Optional run_id; defaults to the latest run for the bound project.' },
        refresh_if_expired: {
          type: 'boolean',
          description: 'If true and an existing presentation expired with zero file drift, re-issues a fresh 7-day presentation (0 model calls).',
        },
      },
    },
  },
  {
    name: 'mf_recover',
    description:
      'Run offline startup reconciliation across promotions, outbox, unresolved external-effect obligations, orphaned dual-DB budget holds, and termination obligations, returning the exact ledger disposition (0 model calls).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        run_id: { type: 'string', description: 'Optional run_id filter for reporting; reconciliation always inspects active/paused runs safely.' },
        mode: {
          type: 'string',
          enum: ['live', 'startup'],
          description: 'Use "live" (default when owner_instance_id is set) to preserve holds owned by the live process while releasing dead-instance orphans, or "startup" for full cold-restart reconciliation.',
        },
      },
    },
  },
];

export type IsolationModeStatus = 'docker' | 'wsl2' | 'local_verified' | 'unconfigured';

export interface CoreMcpToolDependencies {
  project_id: string;
  formal_root: string;
  project_db: Database.Database;
  control_db?: Database.Database | null;
  control_root?: string | null;
  /** Require a bound `control_db` (paired dual-DB budget & maintenance ledger) for every mutating MCP tool.
   * Defaults to `true` (fail closed with `CONTROL_DB_REQUIRED`); never silently falls back to project-only holds. */
  require_control_db?: boolean;
  /** Whether the formal service daemon is currently running (blocks `mf_recover(mode="startup")`). */
  service_running?: boolean;
  /** Project operational mode (`service` default, or `manual` for 2a/2b standalone mode). */
  project_mode?: 'service' | 'manual';
  /** Current workspace host grant status (`active` when authorized). */
  grant_status?: 'active' | 'revoked';
  owner_instance_id?: string | null;
  isolation_mode?: IsolationModeStatus;
  max_concurrent_write_claims?: number;
  /** Optional single-writer / control-plane gate called before every mutating MCP tool.
   * Return `{ allowed: false, code?, reason }` to fail closed (e.g. when service is paused/stopped). */
  checkWriteGate?: (toolName: CoreMcpToolName) => {
    allowed: boolean;
    code?: 'MAINTENANCE_ACTIVE' | 'FORBIDDEN' | 'PROJECT_UNAVAILABLE';
    reason?: string;
  };
  /** Optional per-commit formal write fence wrapper (used by formal stdio MCP for `mf_recover`
   * so process-tree/cancel waits run strictly outside the fence while every short DB commit
   * re-acquires and re-verifies `service-state.sqlite` + maintenance lock). */
  runFencedWrite?: <T>(fn: () => Promise<T> | T) => Promise<T>;
}

export interface CoreMcpToolCallResponse {
  isError: boolean;
  result: unknown;
}

export interface CoreMcpToolExecutor {
  readonly project_id: string;
  readonly tool_names: readonly CoreMcpToolName[];
  listTools(): readonly CoreMcpToolDefinition[];
  callTool(toolName: string, rawArgs?: unknown): Promise<CoreMcpToolCallResponse>;
}

interface StoredRunRow {
  run_id: string;
  project_id: string;
  snapshot_id: string;
  approval_id: string;
  resource_scope_id: string;
  maintenance_epoch: number;
  intent: string;
  wait_reason: string | null;
  frozen_body: string;
  created_at: string;
}

interface StoredStepRow {
  run_id: string;
  node_id: string;
  dependencies: string;
  promotions: string;
  mode: 'read' | 'write';
  lifecycle: string;
  active_attempt_id: string | null;
  disposition: string | null;
}

interface CandidateSubmissionRow {
  submission_id: string;
  project_id: string;
  run_id: string;
  card_id: string;
  step_id: string;
  attempt_id: string;
  candidate_digest: string;
  verification_input_digest: string | null;
  scope_paths_json: string;
  files_json: string;
  summary: string | null;
  submitted_at: string;
}

/** Ensure the immutable candidate submission table used by `mf_submit_candidate` / `mf_request_review` exists.
 * Submissions are immutable per `(run_id, attempt_id, candidate_digest, verification_input_digest)` so re-submitting
 * after a non-candidate context change creates a new row instead of mutating historical verification inputs in place! */
export function ensureMcpCandidateSubmissionsTable(project_db: Database.Database): void {
  project_db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_candidate_submissions (
      submission_id TEXT PRIMARY KEY NOT NULL,
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL REFERENCES runs(run_id),
      card_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      candidate_digest TEXT NOT NULL,
      verification_input_digest TEXT,
      scope_paths_json TEXT NOT NULL CHECK(json_valid(scope_paths_json)),
      files_json TEXT NOT NULL CHECK(json_valid(files_json)),
      summary TEXT,
      submitted_at TEXT NOT NULL,
      UNIQUE(run_id, attempt_id, candidate_digest, verification_input_digest),
      FOREIGN KEY(run_id, attempt_id) REFERENCES attempts(run_id, attempt_id)
    ) STRICT;
  `);
  const cols = project_db.prepare('PRAGMA table_info(mcp_candidate_submissions)').all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === 'verification_input_digest')) {
    project_db.exec('ALTER TABLE mcp_candidate_submissions ADD COLUMN verification_input_digest TEXT');
  }
  // Upgrade legacy 3-column UNIQUE(run_id, attempt_id, candidate_digest) tables to 4-column immutable uniqueness.
  const ddlRow = project_db
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='mcp_candidate_submissions'")
    .get() as { sql?: string } | undefined;
  if (
    typeof ddlRow?.sql === 'string' &&
    ddlRow.sql.includes('UNIQUE(run_id, attempt_id, candidate_digest)') &&
    !ddlRow.sql.includes('UNIQUE(run_id, attempt_id, candidate_digest, verification_input_digest)')
  ) {
    atomic(project_db, () => {
      project_db.exec(`
        CREATE TABLE mcp_candidate_submissions_v2 (
          submission_id TEXT PRIMARY KEY NOT NULL,
          project_id TEXT NOT NULL,
          run_id TEXT NOT NULL REFERENCES runs(run_id),
          card_id TEXT NOT NULL,
          step_id TEXT NOT NULL,
          attempt_id TEXT NOT NULL,
          candidate_digest TEXT NOT NULL,
          verification_input_digest TEXT,
          scope_paths_json TEXT NOT NULL CHECK(json_valid(scope_paths_json)),
          files_json TEXT NOT NULL CHECK(json_valid(files_json)),
          summary TEXT,
          submitted_at TEXT NOT NULL,
          UNIQUE(run_id, attempt_id, candidate_digest, verification_input_digest),
          FOREIGN KEY(run_id, attempt_id) REFERENCES attempts(run_id, attempt_id)
        ) STRICT;
        INSERT INTO mcp_candidate_submissions_v2(
          submission_id, project_id, run_id, card_id, step_id, attempt_id,
          candidate_digest, verification_input_digest, scope_paths_json, files_json, summary, submitted_at)
        SELECT
          submission_id, project_id, run_id, card_id, step_id, attempt_id,
          candidate_digest, verification_input_digest, scope_paths_json, files_json, summary, submitted_at
        FROM mcp_candidate_submissions;
        DROP TABLE mcp_candidate_submissions;
        ALTER TABLE mcp_candidate_submissions_v2 RENAME TO mcp_candidate_submissions;
      `);
    });
  }
}

function assertNoForbiddenAuthorityKeys(value: unknown, path = 'arguments'): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoForbiddenAuthorityKeys(value[i], `${path}[${i}]`);
    }
    return;
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_CORE_MCP_AUTHORITY_KEYS.has(key)) {
      throw new ProtocolError(
        'FORBIDDEN',
        `MCP tool payload cannot supply identity, approval, or authority field "${key}" (at ${path}).`,
        'FORBIDDEN_AUTHORITY_KEY',
      );
    }
    assertNoForbiddenAuthorityKeys(obj[key], `${path}.${key}`);
  }
}

function normalizeObjectArgs(rawArgs: unknown, allowedKeys: readonly string[]): Record<string, unknown> {
  if (rawArgs === undefined || rawArgs === null) return {};
  if (typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    throw new ProtocolError('INVALID_ARGUMENT', 'Tool arguments must be a JSON object.');
  }
  assertNoForbiddenAuthorityKeys(rawArgs);
  const obj = rawArgs as Record<string, unknown>;
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new ProtocolError('INVALID_ARGUMENT', `Unexpected tool argument "${key}".`);
    }
  }
  return obj;
}

function parsePlanBody(frozenBody: string): StoredAutonomousPlanBody | null {
  try {
    const parsed = JSON.parse(frozenBody) as Partial<StoredAutonomousPlanBody>;
    if (parsed && Array.isArray(parsed.cards) && typeof parsed.milestone_id === 'string') {
      return parsed as StoredAutonomousPlanBody;
    }
  } catch { /* non-autonomous legacy run */ }
  return null;
}

function loadRun(project_db: Database.Database, projectId: string, runId?: string | null): StoredRunRow | null {
  if (!tableExists(project_db, 'runs')) return null;
  if (runId && runId.trim()) {
    const row = project_db
      .prepare('SELECT * FROM runs WHERE project_id=? AND run_id=? LIMIT 1')
      .get(projectId, runId.trim()) as StoredRunRow | undefined;
    return row ?? null;
  }
  const row = project_db
    .prepare('SELECT * FROM runs WHERE project_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1')
    .get(projectId) as StoredRunRow | undefined;
  return row ?? null;
}

function readBudgetSummary(
  project_db: Database.Database,
  control_db: Database.Database | null | undefined,
  run: StoredRunRow | null,
  plan: StoredAutonomousPlanBody | null,
): Record<string, unknown> {
  const empty = {
    budget_limit_units: plan?.budget_limit_units ?? null,
    overhead_budget_limit_units: plan?.overhead_budget_limit_units ?? null,
    normal_held: 0,
    normal_settled: 0,
    overhead_held: 0,
    overhead_settled: 0,
    released: 0,
    total_used: 0,
    remaining_units: plan?.budget_limit_units ?? null,
    remaining_overhead_units: plan?.overhead_budget_limit_units ?? null,
    control_db_held: null as number | null,
    control_db_settled: null as number | null,
  };
  if (!run || !tableExists(project_db, 'budget_reservations')) return empty;

  const rows = project_db
    .prepare(
      `SELECT class, status, COUNT(*) AS cnt
       FROM budget_reservations
       WHERE run_id=?
       GROUP BY class, status`,
    )
    .all(run.run_id) as Array<{ class: string; status: string; cnt: number }>;

  let normalHeld = 0;
  let normalSettled = 0;
  let overheadHeld = 0;
  let overheadSettled = 0;
  let released = 0;
  for (const r of rows) {
    if (r.status === 'released') {
      released += r.cnt;
    } else if (r.class === 'normal' && r.status === 'held') {
      normalHeld += r.cnt;
    } else if (r.class === 'normal' && r.status === 'settled') {
      normalSettled += r.cnt;
    } else if (r.class === 'overhead' && r.status === 'held') {
      overheadHeld += r.cnt;
    } else if (r.class === 'overhead' && r.status === 'settled') {
      overheadSettled += r.cnt;
    }
  }

  const normalUsed = normalHeld + normalSettled;
  const overheadUsed = overheadHeld + overheadSettled;
  const totalUsed = normalUsed + overheadUsed;
  const budgetCap = plan?.budget_limit_units ?? null;
  const overheadCap = plan?.overhead_budget_limit_units ?? null;

  const remainingUnits =
    budgetCap === null
      ? null
      : overheadCap !== null
        ? Math.max(0, budgetCap - normalUsed)
        : Math.max(0, budgetCap - totalUsed);
  const remainingOverheadUnits =
    overheadCap === null
      ? remainingUnits
      : Math.max(0, overheadCap - overheadUsed);

  let controlHeld: number | null = null;
  let controlSettled: number | null = null;
  if (control_db && tableExists(control_db, 'account_reservations')) {
    const cRows = control_db
      .prepare("SELECT status, COUNT(*) AS cnt FROM account_reservations WHERE run_id=? AND status IN ('held','settled') GROUP BY status")
      .all(run.run_id) as Array<{ status: string; cnt: number }>;
    controlHeld = cRows.find((r) => r.status === 'held')?.cnt ?? 0;
    controlSettled = cRows.find((r) => r.status === 'settled')?.cnt ?? 0;
  }

  return {
    budget_limit_units: budgetCap,
    overhead_budget_limit_units: overheadCap,
    normal_held: normalHeld,
    normal_settled: normalSettled,
    overhead_held: overheadHeld,
    overhead_settled: overheadSettled,
    released,
    total_used: totalUsed,
    remaining_units: remainingUnits,
    remaining_overhead_units: remainingOverheadUnits,
    control_db_held: controlHeld,
    control_db_settled: controlSettled,
  };
}

function readUnresolvedFences(project_db: Database.Database, runId: string | null): {
  unresolved_effect_obligations: Array<{
    obligation_id: string;
    step_id: string;
    target_key: string;
    effect_kind: string;
    evidence: unknown;
  }>;
  unknown_delivery_attempts: Array<{ attempt_id: string; delivery: string; wait_reason: string | null }>;
} {
  if (!runId) return { unresolved_effect_obligations: [], unknown_delivery_attempts: [] };
  const rawObligations = tableExists(project_db, 'external_effect_obligations')
    ? (project_db
        .prepare(
          `SELECT obligation_id, step_id, target_key, effect_kind, evidence_json
           FROM external_effect_obligations
           WHERE run_id=? AND status='unresolved'
           ORDER BY created_at ASC`,
        )
        .all(runId) as Array<{
          obligation_id: string;
          step_id: string;
          target_key: string;
          effect_kind: string;
          evidence_json: string;
        }>)
    : [];
  const obligations = rawObligations.map((row) => {
    let evidence: unknown = null;
    try {
      evidence = JSON.parse(row.evidence_json);
    } catch { /* ignore */ }
    return {
      obligation_id: row.obligation_id,
      step_id: row.step_id,
      target_key: row.target_key,
      effect_kind: row.effect_kind,
      evidence,
    };
  });
  const unknownOutbox = tableExists(project_db, 'outbox')
    ? (project_db
        .prepare(
          `SELECT attempt_id, delivery, wait_reason
           FROM outbox
           WHERE run_id=? AND delivery IN ('sending','unknown_delivery')
           ORDER BY updated_at ASC`,
        )
        .all(runId) as Array<{ attempt_id: string; delivery: string; wait_reason: string | null }>)
    : [];
  return { unresolved_effect_obligations: obligations, unknown_delivery_attempts: unknownOutbox };
}

function scanSnapshotFilesStrict(
  formalRoot: string,
  scopePaths: readonly string[],
  checkSecrets: boolean,
): {
  entries: PromotedFileSnapshot[];
  detailed: Array<PromotedFileSnapshot & { byte_length: number | null }>;
  candidate_digest: string;
} {
  const formalReal = resolveExistingPathPosixOrder(formalRoot);
  const sortedPaths = [...new Set(scopePaths)].sort();
  if (sortedPaths.length === 0) {
    throw new ProtocolError('INVALID_ARGUMENT', 'Candidate snapshot requires at least one scope path.');
  }

  const entries: PromotedFileSnapshot[] = [];
  const detailed: Array<PromotedFileSnapshot & { byte_length: number | null }> = [];

  for (const relPath of sortedPaths) {
    assertRelPath(relPath);
    const abs = join(formalReal, relPath);
    const relCheck = relative(formalReal, abs);
    if (!relCheck || relCheck.startsWith('..') || relCheck.includes(`${sep}..${sep}`)) {
      throw new ProtocolError('FORBIDDEN', `Path escapes workspace root: ${relPath}`, 'PATH_ESCAPE');
    }
    if (!existsSync(abs)) {
      const snap: PromotedFileSnapshot = { path: relPath, present: false, sha256: null, mode: null };
      entries.push(snap);
      detailed.push({ ...snap, byte_length: null });
      continue;
    }

    // Verify no intermediate symlink component between formalReal and abs
    const parts = relPath.split('/');
    let walk = formalReal;
    for (let i = 0; i < parts.length; i += 1) {
      walk = join(walk, parts[i]!);
      const st = lstatSync(walk);
      if (st.isSymbolicLink()) {
        throw new ProtocolError(
          'FORBIDDEN',
          `Symlink is forbidden inside candidate scope: ${parts.slice(0, i + 1).join('/')}`,
          'SYMLINK_FORBIDDEN',
        );
      }
      if (i < parts.length - 1 && !st.isDirectory()) {
        throw new ProtocolError('FORBIDDEN', `Non-directory parent in candidate scope: ${relPath}`);
      }
      if (i === parts.length - 1 && !st.isFile()) {
        throw new ProtocolError('FORBIDDEN', `Non-regular file is forbidden inside candidate scope: ${relPath}`);
      }
    }

    const st = lstatSync(abs);
    const bytes = readFileSync(abs);
    if (checkSecrets && !bytes.includes(0)) {
      const text = bytes.toString('utf8');
      for (const pat of EMBEDDED_SECRET_PATTERNS) {
        if (pat.regex.test(text)) {
          throw new ProtocolError(
            'FORBIDDEN',
            `Embedded secret pattern (${pat.label}) detected in candidate file "${relPath}". Remove raw secrets before submitting.`,
            'SECRET_LEAK_DETECTED',
          );
        }
      }
    }

    const sha256 = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
    const mode = st.mode & 0o777;
    const snap: PromotedFileSnapshot = { path: relPath, present: true, sha256, mode };
    entries.push(snap);
    detailed.push({ ...snap, byte_length: bytes.length });
  }

  const candidate_digest = canonicalDigest({ version: 2, entries });
  return { entries, detailed, candidate_digest };
}

function assertControlPlaneWritable(deps: CoreMcpToolDependencies, toolName: CoreMcpToolName): void {
  if (deps.checkWriteGate) {
    const verdict = deps.checkWriteGate(toolName);
    if (!verdict.allowed) {
      throw new ProtocolError(
        verdict.code ?? 'MAINTENANCE_ACTIVE',
        verdict.reason ?? `Write tool "${toolName}" rejected by service control-plane gate.`,
        'WRITE_GATE_BLOCKED',
      );
    }
  }
  if (isAnyControlPlaneLockHeldInCurrentContext()) {
    // Already executing inside an active SQLite write fence (`withFormalServiceWriteFence` /
    // `withControlPlaneWriteLockAsync`): NEVER spawn `inspectProcessBirth` or stale-lock reclaim
    // inside the write lock! Fail closed immediately if any restore lock file appeared.
    assertNoRestoreMaintenanceLockFilePresentSync(deps.control_root ?? null, deps.formal_root);
  } else {
    assertNoLiveRestoreMaintenanceLock(deps.control_root ?? null, deps.formal_root);
  }
  if (deps.require_control_db !== false && !deps.control_db) {
    throw new ProtocolError(
      'PROJECT_UNAVAILABLE',
      `Control database (control.sqlite) is required for mutating tool "${toolName}"; refusing project-only fallback.`,
      'CONTROL_DB_REQUIRED',
    );
  }
  if (deps.control_db && tableExists(deps.control_db, 'maintenance')) {
    const row = deps.control_db
      .prepare('SELECT phase FROM maintenance WHERE singleton=1')
      .get() as { phase: string } | undefined;
    if (row && row.phase !== 'idle') {
      throw new ProtocolError(
        'MAINTENANCE_ACTIVE',
        `Control plane maintenance phase is "${row.phase}"; mutating tool "${toolName}" is blocked.`,
        'MAINTENANCE_ACTIVE',
      );
    }
  }
}

function findCardSpecForStep(
  plan: StoredAutonomousPlanBody | null,
  stepOrCardId: string,
): (AutonomousCardSpec & { step_id: string; depends_on: string[]; mode?: 'read' | 'write' }) | null {
  if (!plan) return null;
  return plan.cards.find((c) => c.step_id === stepOrCardId || c.card_id === stepOrCardId) ?? null;
}

/** Create the core Milestone Flow MCP tool executor bound directly to SQLite project & control stores.
 * Shares the exact same dual-DB budget ledger, review outbox, anti-TOCTOU verification, and startup
 * reconciler as the background daemon so IDE MCP usage and autonomous execution stay 100% consistent. */
export function createCoreMcpToolExecutor(deps: CoreMcpToolDependencies): CoreMcpToolExecutor {
  const maxConcurrentWrites = Math.max(1, deps.max_concurrent_write_claims ?? 1);
  const isolationMode: IsolationModeStatus = deps.isolation_mode ?? 'unconfigured';

  async function handleStatus(rawArgs: unknown): Promise<unknown> {
    const args = normalizeObjectArgs(rawArgs, ['run_id']);
    const reqRunId = typeof args.run_id === 'string' && args.run_id.trim() ? args.run_id.trim() : null;
    const run = loadRun(deps.project_db, deps.project_id, reqRunId);
    const plan = run ? parsePlanBody(run.frozen_body) : null;

    const steps =
      run && tableExists(deps.project_db, 'steps')
        ? (deps.project_db
            .prepare('SELECT * FROM steps WHERE run_id=? ORDER BY rowid ASC')
            .all(run.run_id) as StoredStepRow[])
        : [];

    const cards = steps.map((s) => {
      const spec = findCardSpecForStep(plan, s.node_id);
      return {
        card_id: spec?.card_id ?? s.node_id,
        step_id: s.node_id,
        package_id: spec?.package_id ?? null,
        title: spec?.title ?? spec?.card_id ?? s.node_id,
        mode: s.mode,
        lifecycle: s.lifecycle,
        active_attempt_id: s.active_attempt_id,
        disposition: s.disposition,
        allowed_paths: spec?.allowed_paths ?? [],
        depends_on: JSON.parse(s.dependencies) as string[],
      };
    });

    const overview = buildProjectOverview({
      project_db: deps.project_db,
      project_id: deps.project_id,
    });
    const budget = readBudgetSummary(deps.project_db, deps.control_db, run, plan);
    const fences = readUnresolvedFences(deps.project_db, run?.run_id ?? null);

    const baseStatus = {
      project_id: deps.project_id,
      isolation_mode: isolationMode,
      active_run: run
        ? {
            run_id: run.run_id,
            milestone_id: plan?.milestone_id ?? null,
            approval_id: run.approval_id,
            intent: run.intent,
            wait_reason: run.wait_reason,
            created_at: run.created_at,
          }
        : null,
      cards,
      budget,
      pending_decisions: overview.pending_decisions,
      unresolved_fences: fences,
      model_calls_triggered: 0,
      human_authority_note:
        'Plan approval and final milestone acceptance require genuine Owner action in the local formal UI/CLI and cannot be executed via MCP tools.',
    };
    if (deps.project_mode === 'manual') {
      return {
        ok: true,
        project_mode: 'manual',
        grant_status: deps.grant_status ?? 'active',
        service_running: false,
        ...baseStatus,
      };
    }
    return baseStatus;
  }

  async function handleClaimCard(rawArgs: unknown): Promise<unknown> {
    const args = normalizeObjectArgs(rawArgs, ['run_id', 'card_id', 'idempotency_key']);
    assertControlPlaneWritable(deps, 'mf_claim_card');
    ensureAutonomousDeliverySchema(deps.project_db, deps.control_db ?? null);
    if (deps.project_mode === 'manual') {
      ensureManual2bSchema(deps.project_db);
    }

    const reqRunId = typeof args.run_id === 'string' && args.run_id.trim() ? args.run_id.trim() : null;
    const reqCardId = typeof args.card_id === 'string' && args.card_id.trim() ? args.card_id.trim() : null;
    const idempotencyKey =
      typeof args.idempotency_key === 'string' && args.idempotency_key.trim()
        ? args.idempotency_key.trim()
        : null;

    const run = loadRun(deps.project_db, deps.project_id, reqRunId);
    if (!run) {
      throw new ProtocolError(
        'APPROVAL_REQUIRED',
        'No Owner-approved run exists for this project. Approve a milestone plan via the local formal entry before claiming cards.',
        'NO_APPROVED_RUN',
      );
    }
    if (run.intent !== 'running') {
      throw new ProtocolError(
        'FORBIDDEN',
        `Cannot claim card while run intent is "${run.intent}".`,
        `RUN_INTENT_${run.intent.toUpperCase()}`,
      );
    }
    if (
      run.wait_reason === 'candidate_reverification_in_progress' ||
      (deps.project_mode !== 'manual' && run.wait_reason === 'candidate_reverification_required')
    ) {
      throw new ProtocolError(
        'CONFLICT',
        `Run is currently waiting on "${run.wait_reason}"; resolve reverification before claiming a new card.`,
        run.wait_reason.toUpperCase(),
      );
    }

    const plan = parsePlanBody(run.frozen_body);
    if (!plan) {
      throw new ProtocolError('INVALID_ARGUMENT', 'Run frozen_body is not a valid autonomous delivery plan.');
    }

    if (deps.project_mode === 'manual') {
      applyManualPostReviewDriftInvalidation(
        deps.project_db,
        deps.control_db ?? null,
        run.run_id,
        deps.formal_root,
      );
    }

    // Refresh pending/ready step preconditions from durable step_checkpoints before selection.
    atomic(deps.project_db, () => {
      if (deps.project_mode === 'manual') {
        normalizeManualReadonlyPromotionDepsInTx(deps.project_db, run.run_id);
      }
      evaluatePendingStepPreconditionsInTx(deps.project_db, run.run_id);
    });

    // Idempotency replay check by explicit caller key (never reserves a second budget unit!).
    if (idempotencyKey) {
      const requestKey = `mcp-claim:${run.run_id}:${idempotencyKey}`;
      const existingAttempt = deps.project_db
        .prepare(
          `SELECT a.attempt_id, a.step_id, a.execution_session_ref, a.status,
                  o.reservation_id, o.account_reservation_id
           FROM attempts a
           LEFT JOIN outbox o ON o.attempt_id = a.attempt_id
           WHERE a.run_id=? AND a.request_key=?
           LIMIT 1`,
        )
        .get(run.run_id, requestKey) as
        | {
            attempt_id: string;
            step_id: string;
            execution_session_ref: string;
            status: string;
            reservation_id: string | null;
            account_reservation_id: string | null;
          }
        | undefined;
      if (existingAttempt) {
        const existingCard = findCardSpecForStep(plan, existingAttempt.step_id);
        if (reqCardId && existingCard && existingCard.card_id !== reqCardId && existingAttempt.step_id !== reqCardId) {
          throw new ProtocolError(
            'IDEMPOTENCY_CONFLICT',
            `idempotency_key "${idempotencyKey}" is already bound to step "${existingAttempt.step_id}", not "${reqCardId}".`,
          );
        }
        if (existingAttempt.status === 'discarded' || existingAttempt.status === 'failed') {
          throw new ProtocolError(
            'STALE_ATTEMPT',
            `Attempt "${existingAttempt.attempt_id}" for idempotency_key "${idempotencyKey}" is "${existingAttempt.status}" and cannot be replayed; claim with a fresh idempotency_key once dependencies are satisfied.`,
            'ATTEMPT_DISCARDED',
          );
        }
        if (deps.project_mode === 'manual') {
          const curStep = deps.project_db
            .prepare('SELECT lifecycle, active_attempt_id FROM steps WHERE run_id=? AND node_id=? LIMIT 1')
            .get(run.run_id, existingAttempt.step_id) as
            | { lifecycle: string; active_attempt_id: string | null }
            | undefined;
          if (existingAttempt.status === 'active' || existingAttempt.status === 'prepared') {
            if (!curStep || curStep.active_attempt_id !== existingAttempt.attempt_id) {
              throw new ProtocolError(
                'STALE_ATTEMPT',
                `Attempt "${existingAttempt.attempt_id}" for idempotency_key "${idempotencyKey}" is no longer the active attempt for step "${existingAttempt.step_id}"; claim with a fresh idempotency_key.`,
                'ATTEMPT_INVALIDATED',
              );
            }
          } else {
            const acceptedMatch = tableExists(deps.project_db, 'card_acceptances')
              ? deps.project_db
                  .prepare(
                    `SELECT 1 FROM card_acceptances
                     WHERE run_id=? AND step_id=? AND attempt_id=? AND status='accepted'
                     LIMIT 1`,
                  )
                  .get(run.run_id, existingAttempt.step_id, existingAttempt.attempt_id)
              : undefined;
            const activeReceiptMatch = tableExists(deps.project_db, 'manual_review_receipts')
              ? deps.project_db
                  .prepare(
                    `SELECT 1 FROM manual_review_receipts
                     WHERE run_id=? AND step_id=? AND attempt_id=? AND status='active'
                     LIMIT 1`,
                  )
                  .get(run.run_id, existingAttempt.step_id, existingAttempt.attempt_id)
              : undefined;
            const completionCheckpointMatch = tableExists(deps.project_db, 'step_checkpoints')
              ? deps.project_db
                  .prepare(
                    `SELECT 1 FROM step_checkpoints
                     WHERE run_id=? AND node_id=? AND kind='completion' AND attempt_id=?
                     LIMIT 1`,
                  )
                  .get(run.run_id, existingAttempt.step_id, existingAttempt.attempt_id)
              : undefined;
            if (
              !curStep ||
              curStep.lifecycle !== 'completed' ||
              !acceptedMatch ||
              !activeReceiptMatch ||
              !completionCheckpointMatch
            ) {
              throw new ProtocolError(
                'STALE_ATTEMPT',
                `Attempt "${existingAttempt.attempt_id}" for idempotency_key "${idempotencyKey}" is no longer the current accepted attempt for step "${existingAttempt.step_id}"; claim with a fresh idempotency_key.`,
                'ATTEMPT_INVALIDATED',
              );
            }
          }
        }
        return {
          run_id: run.run_id,
          card_id: existingCard?.card_id ?? existingAttempt.step_id,
          step_id: existingAttempt.step_id,
          package_id: existingCard?.package_id ?? null,
          attempt_id: existingAttempt.attempt_id,
          execution_session_ref: existingAttempt.execution_session_ref,
          reservation_id: existingAttempt.reservation_id,
          account_reservation_id: existingAttempt.account_reservation_id,
          allowed_paths: existingCard?.allowed_paths ?? [],
          checks: existingCard?.checks ?? [],
          model: existingCard?.model ?? null,
          replayed: true,
        };
      }
    }

    // Check run-level unresolved side-effect fences & unknown delivery entries.
    const fences = readUnresolvedFences(deps.project_db, run.run_id);
    if (fences.unknown_delivery_attempts.length > 0) {
      throw new ProtocolError(
        'EFFECT_UNRESOLVED',
        `Cannot claim a card while ${fences.unknown_delivery_attempts.length} outbox attempt(s) have unresolved delivery status; run mf_recover first.`,
        'UNKNOWN_DELIVERY_FENCE',
      );
    }

    const steps = deps.project_db
      .prepare('SELECT * FROM steps WHERE run_id=? ORDER BY rowid ASC')
      .all(run.run_id) as StoredStepRow[];

    let targetStep: StoredStepRow | undefined;
    if (reqCardId) {
      const requestedSpec = findCardSpecForStep(plan, reqCardId);
      const targetStepId = requestedSpec?.step_id ?? reqCardId;
      targetStep = steps.find((s) => s.node_id === targetStepId);
      if (!targetStep) {
        throw new ProtocolError('INVALID_ARGUMENT', `Card/step "${reqCardId}" does not exist in run "${run.run_id}".`);
      }
      if (targetStep.lifecycle !== 'ready') {
        throw new ProtocolError(
          'CONFLICT',
          `Card "${reqCardId}" is in lifecycle "${targetStep.lifecycle}" and cannot be claimed.`,
          `STEP_${targetStep.lifecycle.toUpperCase()}`,
        );
      }
    } else {
      targetStep = steps.find((s) => s.lifecycle === 'ready');
      if (!targetStep) {
        throw new ProtocolError(
          'CAPACITY_BLOCKED',
          'No ready cards are currently available to claim in the active run.',
          'NO_READY_CARDS',
        );
      }
    }

    const stepObligations = fences.unresolved_effect_obligations.filter((o) => o.step_id === targetStep!.node_id);
    if (stepObligations.length > 0) {
      throw new ProtocolError(
        'EFFECT_UNRESOLVED',
        `Step "${targetStep.node_id}" is fenced by ${stepObligations.length} unresolved external-effect obligation(s).`,
        'STEP_EFFECT_UNRESOLVED',
      );
    }

    if (targetStep.mode === 'write') {
      const liveWriteCount = (deps.project_db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM attempts a
           JOIN steps s ON s.run_id = a.run_id AND s.node_id = a.step_id
           WHERE a.run_id=? AND s.mode='write' AND a.status IN ('prepared','active')`,
        )
        .get(run.run_id) as { cnt: number }).cnt;
      if (liveWriteCount >= maxConcurrentWrites) {
        throw new ProtocolError(
          'CAPACITY_BLOCKED',
          `Write claim concurrency limit reached (${liveWriteCount}/${maxConcurrentWrites}). Complete or recover active write attempts first.`,
          'WRITE_CONCURRENCY_LIMIT',
        );
      }
    }

    const cardSpec = findCardSpecForStep(plan, targetStep.node_id);
    if (!cardSpec) {
      throw new ProtocolError('INVALID_ARGUMENT', `Plan specification missing for step "${targetStep.node_id}".`);
    }
    if (cardSpec.incomplete_reason) {
      throw new ProtocolError('FORBIDDEN', `Card "${cardSpec.card_id}" is incomplete: ${cardSpec.incomplete_reason}`);
    }

    const priorAttempts = (deps.project_db
      .prepare('SELECT COUNT(*) AS cnt FROM attempts WHERE run_id=? AND step_id=?')
      .get(run.run_id, targetStep.node_id) as { cnt: number }).cnt;
    const round = priorAttempts + 1;
    const attemptId = randomUUID();
    const executionSessionRef = randomUUID();
    const requestKey = idempotencyKey ? `mcp-claim:${run.run_id}:${idempotencyKey}` : `mcp-claim:${run.run_id}:${attemptId}`;
    const workspaceRef = `mcp-workspace:${run.run_id}:${attemptId}`;
    const operationId = `mcp-op:${run.run_id}:${attemptId}`;
    const nowIso = new Date().toISOString();

    // Reserve paired dual-DB budget BEFORE transitioning the step to running!
    const reservation = reserveAttemptBudget({
      project_db: deps.project_db,
      control_db: deps.control_db ?? null,
      require_control_db: deps.require_control_db !== false,
      project_id: deps.project_id,
      run_id: run.run_id,
      step_id: targetStep.node_id,
      attempt_id: attemptId,
      approval_id: run.approval_id,
      account_group_id: plan.account_group_id,
      resource_scope_id: plan.resource_scope_id,
      budget_limit_units: plan.budget_limit_units,
      overhead_budget_limit_units: plan.overhead_budget_limit_units ?? null,
      reservation_class: 'normal',
      round,
      predecessor_attempt_id: null,
      owner_instance_id: deps.owner_instance_id ?? 'mcp-server',
    });

    if (!reservation.ok || !reservation.reservation_id) {
      throw new ProtocolError(
        'CAPACITY_BLOCKED',
        `Budget gate denied card claim: ${reservation.reason ?? 'budget_exhausted'}`,
        'BUDGET_EXHAUSTED',
      );
    }

    const releaseDualHold = (reason: string): void => {
      atomic(deps.project_db, () => {
        deps.project_db
          .prepare("UPDATE budget_reservations SET status='released', blocked_reason=? WHERE reservation_id=? AND status='held'")
          .run(reason, reservation.reservation_id);
      });
      if (reservation.account_reservation_id && deps.control_db && tableExists(deps.control_db, 'account_reservations')) {
        atomic(deps.control_db, () => {
          deps.control_db!
            .prepare("UPDATE account_reservations SET status='released', blocked_reason=? WHERE reservation_id=? AND status='held'")
            .run(reason, reservation.account_reservation_id);
        });
      }
    };

    try {
      atomic(deps.project_db, () => {
        const currentStep = deps.project_db
          .prepare('SELECT lifecycle, active_attempt_id FROM steps WHERE run_id=? AND node_id=?')
          .get(run.run_id, targetStep!.node_id) as { lifecycle: string; active_attempt_id: string | null } | undefined;
        if (!currentStep || currentStep.lifecycle !== 'ready' || currentStep.active_attempt_id !== null) {
          throw new ProtocolError('CONFLICT', `Step "${targetStep!.node_id}" is no longer ready to claim.`);
        }

        const bindingRow = deps.project_db
          .prepare("SELECT generation FROM bindings WHERE run_id=? AND status='active' ORDER BY generation DESC LIMIT 1")
          .get(run.run_id) as { generation: number } | undefined;
        const bindingGeneration = bindingRow?.generation ?? 1;

        const provJson = JSON.stringify({
          source: 'mcp_claim_card',
          card_id: cardSpec.card_id,
          step_id: targetStep!.node_id,
          round,
          owner_instance_id: deps.owner_instance_id ?? 'mcp-server',
        });

        deps.project_db
          .prepare('INSERT OR IGNORE INTO binding_identities(run_id, generation, control_session_ref, provenance) VALUES(?,?,?,?)')
          .run(run.run_id, bindingGeneration, 'mcp-control-host', provJson);

        deps.project_db
          .prepare('INSERT OR IGNORE INTO attempt_identities(attempt_id, run_id, logical_step_key, provenance) VALUES(?,?,?,?)')
          .run(attemptId, run.run_id, targetStep!.node_id, provJson);

        deps.project_db
          .prepare(
            `INSERT INTO execution_sessions(
               execution_session_ref, run_id, worker_route_id, execution_environment_id,
               launch_binding_generation, native_session_id, native_thread_id, native_turn_id,
               native_request_id, status, evidence)
             VALUES(?,?,?,?,?,NULL,NULL,NULL,NULL,'active',?)`,
          )
          .run(
            executionSessionRef,
            run.run_id,
            plan.worker_adapter_id,
            isolationMode,
            bindingGeneration,
            JSON.stringify([{ claimed_at: nowIso, via: 'mf_claim_card' }]),
          );

        deps.project_db
          .prepare(
            `INSERT INTO execution_session_attempts(execution_session_ref, run_id, attempt_id, logical_step_key, provenance)
             VALUES(?,?,?,?,?)`,
          )
          .run(executionSessionRef, run.run_id, attemptId, targetStep!.node_id, provJson);

        const taskPacket = JSON.stringify({
          card_id: cardSpec.card_id,
          step_id: targetStep!.node_id,
          package_id: cardSpec.package_id,
          allowed_paths: cardSpec.allowed_paths,
          model: cardSpec.model,
          round,
        });

        deps.project_db
          .prepare(
            `INSERT INTO attempts(
               attempt_id, run_id, step_id, snapshot_id, execution_session_ref,
               binding_generation, workspace_ref, request_key, write_scope_id,
               input_manifest, task_packet, expected_result_schema, status, created_at)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'active',?)`,
          )
          .run(
            attemptId,
            run.run_id,
            targetStep!.node_id,
            run.snapshot_id,
            executionSessionRef,
            bindingGeneration,
            workspaceRef,
            requestKey,
            cardSpec.package_id,
            JSON.stringify({ allowed_paths: cardSpec.allowed_paths }),
            taskPacket,
            JSON.stringify({ kind: 'mcp_candidate_manifest_v2' }),
            nowIso,
          );

        deps.project_db
          .prepare(
            `INSERT INTO outbox(
               attempt_id, run_id, request_key, operation_id, reservation_id, account_reservation_id,
               delivery, wait_reason, native_session_id, native_thread_id, native_turn_id,
               native_request_id, acknowledgement, guard_evidence, updated_at)
             VALUES(?,?,?,?,?,?,'acknowledged',NULL,NULL,NULL,NULL,NULL,?,?,?)`,
          )
          .run(
            attemptId,
            run.run_id,
            requestKey,
            operationId,
            reservation.reservation_id,
            reservation.account_reservation_id ?? null,
            JSON.stringify({ claimed_via: 'mf_claim_card', claimed_at: nowIso }),
            JSON.stringify(reservation.guard_evidence ?? {}),
            nowIso,
          );

        deps.project_db
          .prepare(
            `UPDATE steps SET lifecycle='running', active_attempt_id=?, disposition='claimed_via_mcp'
             WHERE run_id=? AND node_id=? AND lifecycle='ready'`,
          )
          .run(attemptId, run.run_id, targetStep!.node_id);

        if (deps.project_mode === 'manual') {
          deps.project_db
            .prepare(
              `UPDATE runs SET wait_reason=NULL
               WHERE run_id=? AND wait_reason='candidate_reverification_required'`,
            )
            .run(run.run_id);
        }
      });
    } catch (err) {
      releaseDualHold('mcp_claim_commit_failed');
      throw err;
    }

    appendProjectDomainEvent(deps.project_db, deps.project_id, 'card_claimed_mcp', {
      run_id: run.run_id,
      card_id: cardSpec.card_id,
      step_id: targetStep.node_id,
      attempt_id: attemptId,
      reservation_id: reservation.reservation_id,
      account_reservation_id: reservation.account_reservation_id ?? null,
    });

    return {
      run_id: run.run_id,
      card_id: cardSpec.card_id,
      step_id: targetStep.node_id,
      package_id: cardSpec.package_id,
      attempt_id: attemptId,
      execution_session_ref: executionSessionRef,
      reservation_id: reservation.reservation_id,
      account_reservation_id: reservation.account_reservation_id ?? null,
      allowed_paths: cardSpec.allowed_paths,
      checks: cardSpec.checks,
      model: cardSpec.model,
      replayed: false,
    };
  }

  async function handleSubmitCandidate(rawArgs: unknown): Promise<unknown> {
    const args = normalizeObjectArgs(rawArgs, ['attempt_id', 'scope_paths', 'summary']);
    assertControlPlaneWritable(deps, 'mf_submit_candidate');
    ensureAutonomousDeliverySchema(deps.project_db, deps.control_db ?? null);
    ensureMcpCandidateSubmissionsTable(deps.project_db);
    if (deps.project_mode === 'manual') {
      ensureManual2bSchema(deps.project_db);
    }

    const attemptId = typeof args.attempt_id === 'string' && args.attempt_id.trim() ? args.attempt_id.trim() : null;
    if (!attemptId) {
      throw new ProtocolError('INVALID_ARGUMENT', 'attempt_id is required.');
    }

    const attempt = deps.project_db
      .prepare(
        `SELECT a.attempt_id, a.run_id, a.step_id, a.execution_session_ref, a.status,
                r.project_id, r.intent, r.frozen_body
         FROM attempts a
         JOIN runs r ON r.run_id = a.run_id
         WHERE a.attempt_id=? AND r.project_id=?
         LIMIT 1`,
      )
      .get(attemptId, deps.project_id) as
      | {
          attempt_id: string;
          run_id: string;
          step_id: string;
          execution_session_ref: string;
          status: string;
          project_id: string;
          intent: string;
          frozen_body: string;
        }
      | undefined;

    if (!attempt) {
      throw new ProtocolError('INVALID_ARGUMENT', `Attempt "${attemptId}" not found for project "${deps.project_id}".`);
    }
    if (attempt.intent !== 'running') {
      throw new ProtocolError('FORBIDDEN', `Cannot submit candidate while run intent is "${attempt.intent}".`);
    }

    let currentAttemptStatus = attempt.status;
    if (deps.project_mode === 'manual') {
      applyManualPostReviewDriftInvalidation(
        deps.project_db,
        deps.control_db ?? null,
        attempt.run_id,
        deps.formal_root,
      );
      const refreshedStatus = deps.project_db
        .prepare('SELECT status FROM attempts WHERE attempt_id=? LIMIT 1')
        .get(attempt.attempt_id) as { status: string } | undefined;
      if (refreshedStatus) {
        currentAttemptStatus = refreshedStatus.status;
      }
    }

    if (currentAttemptStatus !== 'active' && currentAttemptStatus !== 'prepared') {
      throw new ProtocolError(
        'STALE_ATTEMPT',
        `Attempt "${attemptId}" is in status "${currentAttemptStatus}" and cannot accept new candidate submissions.`,
      );
    }

    const plan = parsePlanBody(attempt.frozen_body);
    const cardSpec = findCardSpecForStep(plan, attempt.step_id);
    if (!plan || !cardSpec) {
      throw new ProtocolError('INVALID_ARGUMENT', `Card specification not found for step "${attempt.step_id}".`);
    }

    const summary = typeof args.summary === 'string' && args.summary.trim() ? args.summary.trim().slice(0, 2000) : null;

    let candidateDigest: string;
    let verificationInputDigest: string;
    let storedScopePaths: readonly string[];
    let storedDetailedFiles: readonly unknown[];

    if (deps.project_mode === 'manual') {
      let explicitScopePaths: string[] | undefined;
      if (args.scope_paths !== undefined) {
        if (!Array.isArray(args.scope_paths)) {
          throw new ProtocolError('INVALID_ARGUMENT', 'scope_paths must be an array of relative file paths.');
        }
        explicitScopePaths = [];
        for (const rawPath of args.scope_paths) {
          if (typeof rawPath !== 'string' || !rawPath.trim()) {
            throw new ProtocolError('INVALID_ARGUMENT', 'Every path in scope_paths must be a non-empty string.');
          }
          explicitScopePaths.push(rawPath);
        }
      }

      const manualSnap = captureManualVerificationSnapshot(deps.formal_root, {
        cardMode: cardSpec.mode === 'read' ? 'read' : 'write',
        allowedPaths: cardSpec.allowed_paths,
        ...(explicitScopePaths !== undefined ? { explicitScopePaths } : {}),
      });
      for (const scanPath of manualSnap.secret_scan_paths) {
        const fileData = manualSnap.filesByPath.get(scanPath);
        if (fileData && !fileData.bytes.includes(0)) {
          const text = fileData.bytes.toString('utf8');
          for (const pat of EMBEDDED_SECRET_PATTERNS) {
            if (pat.regex.test(text)) {
              throw new ProtocolError(
                'FORBIDDEN',
                `Embedded secret pattern (${pat.label}) detected in candidate file "${scanPath}". Remove raw secrets before submitting.`,
                'SECRET_LEAK_DETECTED',
              );
            }
          }
        }
      }
      candidateDigest = manualSnap.candidate_digest;
      verificationInputDigest = manualSnap.verification_input_digest;
      storedScopePaths = manualSnap.scope_paths;
      storedDetailedFiles = manualSnap.candidate_files_json_entries;
    } else {
      const allowedSet = new Set(cardSpec.allowed_paths);
      let targetPaths: string[];
      if (args.scope_paths !== undefined) {
        if (!Array.isArray(args.scope_paths) || args.scope_paths.length === 0) {
          throw new ProtocolError('INVALID_ARGUMENT', 'scope_paths must be a non-empty array of relative file paths.');
        }
        targetPaths = [];
        for (const rawPath of args.scope_paths) {
          if (typeof rawPath !== 'string' || !rawPath.trim()) {
            throw new ProtocolError('INVALID_ARGUMENT', 'Every path in scope_paths must be a non-empty string.');
          }
          assertRelPath(rawPath);
          if (!allowedSet.has(rawPath)) {
            throw new ProtocolError(
              'FORBIDDEN',
              `Submitted path "${rawPath}" is outside card "${cardSpec.card_id}" allowed_paths.`,
              'OUT_OF_SCOPE_PATH',
            );
          }
          targetPaths.push(rawPath);
        }
      } else {
        targetPaths = [...cardSpec.allowed_paths];
      }

      // Validate paths, reject symlinks/non-regular files, scan for raw secrets, and freeze BOTH
      // candidate_digest AND full workspace verification_input_digest (candidate + non-candidate context)!
      const fullSnap = captureFullVerificationInputSnapshot(deps.formal_root, targetPaths);
      for (const entry of fullSnap.entries) {
        if (!entry.present) continue;
        const fileData = fullSnap.allFilesByPath.get(entry.path);
        if (fileData && !fileData.bytes.includes(0)) {
          const text = fileData.bytes.toString('utf8');
          for (const pat of EMBEDDED_SECRET_PATTERNS) {
            if (pat.regex.test(text)) {
              throw new ProtocolError(
                'FORBIDDEN',
                `Embedded secret pattern (${pat.label}) detected in candidate file "${entry.path}". Remove raw secrets before submitting.`,
                'SECRET_LEAK_DETECTED',
              );
            }
          }
        }
      }
      candidateDigest = fullSnap.candidate_digest;
      verificationInputDigest = fullSnap.verification_input_digest;
      storedScopePaths = fullSnap.entries.map((e) => e.path);
      storedDetailedFiles = fullSnap.detailed;
    }

    const nowIso = new Date().toISOString();

    const stored = atomic(deps.project_db, () => {
      const existing = deps.project_db
        .prepare(
          `SELECT * FROM mcp_candidate_submissions
           WHERE run_id=? AND attempt_id=? AND candidate_digest=? AND verification_input_digest=?
           LIMIT 1`,
        )
        .get(
          attempt.run_id,
          attempt.attempt_id,
          candidateDigest,
          verificationInputDigest,
        ) as CandidateSubmissionRow | undefined;
      if (existing) {
        return { row: existing, replayed: true };
      }

      // Immutable insert: when non-candidate context changes while candidate bytes stay identical,
      // insert a brand-new submission row so prior queued reviews retain their exact enqueue-time input digest!
      const submissionId = randomUUID();
      deps.project_db
        .prepare(
          `INSERT INTO mcp_candidate_submissions(
             submission_id, project_id, run_id, card_id, step_id, attempt_id,
             candidate_digest, verification_input_digest, scope_paths_json, files_json, summary, submitted_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          submissionId,
          deps.project_id,
          attempt.run_id,
          cardSpec.card_id,
          attempt.step_id,
          attempt.attempt_id,
          candidateDigest,
          verificationInputDigest,
          JSON.stringify(storedScopePaths),
          JSON.stringify(storedDetailedFiles),
          summary,
          nowIso,
        );

      const inserted = deps.project_db
        .prepare('SELECT * FROM mcp_candidate_submissions WHERE submission_id=?')
        .get(submissionId) as CandidateSubmissionRow;
      return { row: inserted, replayed: false };
    });

    if (!stored.replayed) {
      appendProjectDomainEvent(deps.project_db, deps.project_id, 'candidate_submitted_mcp', {
        run_id: attempt.run_id,
        card_id: cardSpec.card_id,
        step_id: attempt.step_id,
        attempt_id: attempt.attempt_id,
        submission_id: stored.row.submission_id,
        candidate_digest: candidateDigest,
        verification_input_digest: verificationInputDigest,
        file_count: storedDetailedFiles.length,
      });
    }

    return {
      submission_id: stored.row.submission_id,
      run_id: attempt.run_id,
      card_id: cardSpec.card_id,
      step_id: attempt.step_id,
      attempt_id: attempt.attempt_id,
      candidate_digest: stored.row.candidate_digest,
      verification_input_digest: stored.row.verification_input_digest,
      file_count: storedDetailedFiles.length,
      files: storedDetailedFiles,
      submitted_at: stored.row.submitted_at,
      replayed: stored.replayed,
    };
  }

  async function handleRequestReview(rawArgs: unknown): Promise<unknown> {
    const args = normalizeObjectArgs(rawArgs, ['attempt_id', 'candidate_digest', 'stage', 'reviewer_adapter_id']);
    assertControlPlaneWritable(deps, 'mf_request_review');
    ensureAutonomousDeliverySchema(deps.project_db, deps.control_db ?? null);
    ensureReviewDurabilityTables(deps.project_db);
    ensureMcpCandidateSubmissionsTable(deps.project_db);
    if (deps.project_mode === 'manual') {
      ensureManual2bSchema(deps.project_db);
    }

    const attemptId = typeof args.attempt_id === 'string' && args.attempt_id.trim() ? args.attempt_id.trim() : null;
    const candidateDigest =
      typeof args.candidate_digest === 'string' && args.candidate_digest.trim() ? args.candidate_digest.trim() : null;
    if (!attemptId || !candidateDigest) {
      throw new ProtocolError('INVALID_ARGUMENT', 'attempt_id and candidate_digest are required.');
    }

    const stageRaw = args.stage ?? 'internal_independent';
    if (stageRaw !== 'internal_independent' && stageRaw !== 'external_reviewer') {
      throw new ProtocolError('INVALID_ARGUMENT', 'stage must be "internal_independent" or "external_reviewer".');
    }
    const stage: 'internal_independent' | 'external_reviewer' = stageRaw;

    const attemptRow = deps.project_db
      .prepare(
        `SELECT a.attempt_id, a.run_id, a.step_id, a.status, r.intent
         FROM attempts a
         JOIN runs r ON r.run_id = a.run_id
         WHERE a.attempt_id=? AND r.project_id=?
         LIMIT 1`,
      )
      .get(attemptId, deps.project_id) as
      | { attempt_id: string; run_id: string; step_id: string; status: string; intent: string }
      | undefined;

    if (attemptRow) {
      let attemptStatus = attemptRow.status;
      if (deps.project_mode === 'manual') {
        applyManualPostReviewDriftInvalidation(
          deps.project_db,
          deps.control_db ?? null,
          attemptRow.run_id,
          deps.formal_root,
        );
        const refreshed = deps.project_db
          .prepare('SELECT status FROM attempts WHERE attempt_id=? LIMIT 1')
          .get(attemptRow.attempt_id) as { status: string } | undefined;
        if (refreshed) {
          attemptStatus = refreshed.status;
        }
        if (attemptStatus !== 'active' && attemptStatus !== 'prepared') {
          throw new ProtocolError(
            'STALE_ATTEMPT',
            `Attempt "${attemptId}" is in status "${attemptStatus}" and cannot request review.`,
          );
        }
      } else if (attemptStatus === 'discarded' || attemptStatus === 'failed') {
        throw new ProtocolError(
          'STALE_ATTEMPT',
          `Attempt "${attemptId}" is in status "${attemptStatus}" and cannot request review.`,
        );
      }
    }

    const submissionCandidates = deps.project_db
      .prepare(
        `SELECT s.*, a.execution_session_ref AS implementer_session_ref, a.binding_generation,
                r.approval_id, r.intent, r.frozen_body
         FROM mcp_candidate_submissions s
         JOIN attempts a ON a.attempt_id = s.attempt_id
         JOIN runs r ON r.run_id = s.run_id
         WHERE s.project_id=? AND s.attempt_id=? AND s.candidate_digest=?
         ORDER BY s.submitted_at DESC, s.rowid DESC`,
      )
      .all(deps.project_id, attemptId, candidateDigest) as Array<
      CandidateSubmissionRow & {
        implementer_session_ref: string;
        binding_generation: number;
        approval_id: string;
        intent: string;
        frozen_body: string;
      }
    >;

    if (submissionCandidates.length === 0) {
      throw new ProtocolError(
        'EVIDENCE_INVALID',
        `No submitted candidate found for attempt "${attemptId}" with digest "${candidateDigest}". Call mf_submit_candidate first.`,
        'CANDIDATE_NOT_SUBMITTED',
      );
    }
    const latestSub = submissionCandidates[0]!;
    if (latestSub.intent !== 'running') {
      throw new ProtocolError('FORBIDDEN', `Cannot request review while run intent is "${latestSub.intent}".`);
    }

    const plan = parsePlanBody(latestSub.frozen_body);
    const cardSpec = findCardSpecForStep(plan, latestSub.step_id);
    if (!plan || !cardSpec) {
      throw new ProtocolError('INVALID_ARGUMENT', `Plan specification missing for step "${latestSub.step_id}".`);
    }

    // Fail closed if NO submission row has a non-empty verification_input_digest (legacy NULL row MUST re-submit!).
    const validSubmissions = submissionCandidates.filter(
      (s) => typeof s.verification_input_digest === 'string' && s.verification_input_digest.trim().length > 0,
    );
    if (validSubmissions.length === 0) {
      throw new ProtocolError(
        'EVIDENCE_INVALID',
        `Submitted candidate "${candidateDigest}" lacks a bound verification_input_digest. Re-run mf_submit_candidate before requesting review.`,
        'VERIFICATION_INPUT_DIGEST_REQUIRED',
      );
    }

    // Anti-TOCTOU check: live workspace candidate files AND full non-candidate verification context MUST match
    // an immutable submitted row with non-null verification_input_digest!
    let matchedSubmission: (typeof validSubmissions)[number] | null = null;
    let lastLiveCandidateDigest = '';
    let lastLiveInputDigest = '';
    for (const candidateRow of validSubmissions) {
      const scopePaths = JSON.parse(candidateRow.scope_paths_json) as string[];
      const liveCheck =
        deps.project_mode === 'manual'
          ? captureLiveSnapshotForManualSubmission(deps.formal_root, cardSpec, scopePaths)
          : captureFullVerificationInputSnapshot(deps.formal_root, scopePaths);
      lastLiveCandidateDigest = liveCheck.candidate_digest;
      lastLiveInputDigest = liveCheck.verification_input_digest;
      if (
        liveCheck.candidate_digest === candidateRow.candidate_digest &&
        liveCheck.verification_input_digest === candidateRow.verification_input_digest
      ) {
        matchedSubmission = candidateRow;
        break;
      }
    }
    if (!matchedSubmission) {
      throw new ProtocolError(
        'VERSION_CONFLICT',
        `Workspace files or verification context drifted since candidate submission (${lastLiveCandidateDigest} / ${lastLiveInputDigest}). Re-run mf_submit_candidate before requesting review.`,
        'CANDIDATE_DRIFTED',
      );
    }
    const submission = matchedSubmission;
    const lockedInputDigest = submission.verification_input_digest!;

    // Manual mode (2b): persist durable `manual_review_requests` binding (run, card, attempt, submission, digests),
    // idempotently replaying identical active requests and superseding previous generations (including A -> B -> A)
    // WITHOUT reserving overhead budget or dispatching any model reviewer!
    if (deps.project_mode === 'manual') {
      const nowIso = new Date().toISOString();
      const extraReadonlyJson = JSON.stringify(
        Array.isArray(cardSpec.extra_readonly_paths) ? cardSpec.extra_readonly_paths : [],
      );
      const reqOutcome = atomic(deps.project_db, () => {
        const existingPending = deps.project_db
          .prepare(
            `SELECT request_id, attempt_id, submission_id, candidate_digest, verification_input_digest
             FROM manual_review_requests
             WHERE run_id=? AND card_id=? AND status='pending'
             LIMIT 1`,
          )
          .get(submission.run_id, submission.card_id) as
          | {
              request_id: string;
              attempt_id: string;
              submission_id: string;
              candidate_digest: string;
              verification_input_digest: string;
            }
          | undefined;

        if (
          existingPending &&
          existingPending.attempt_id === submission.attempt_id &&
          existingPending.submission_id === submission.submission_id &&
          existingPending.candidate_digest === submission.candidate_digest &&
          existingPending.verification_input_digest === lockedInputDigest
        ) {
          const matchedEvent = deps.project_db
            .prepare(
              `SELECT event_id FROM events
               WHERE json_extract(body, '$.type') = 'human_review_requested_mcp'
                 AND json_extract(body, '$.request_id') = ?
               LIMIT 1`,
            )
            .get(existingPending.request_id) as { event_id: string } | undefined;
          if (!matchedEvent) {
            throw new ProtocolError(
              'PROJECT_UNAVAILABLE',
              `Pending manual review request "${existingPending.request_id}" is missing its durable human_review_requested_mcp domain event.`,
              'REVIEW_REQUEST_EVENT_MISSING',
            );
          }
          return { request_id: existingPending.request_id, replayed: true };
        }

        const newRequestId = randomUUID();
        if (existingPending) {
          deps.project_db
            .prepare(
              `UPDATE manual_review_requests
               SET status='superseded', superseded_by_request_id=?, decided_at=?
               WHERE request_id=? AND status='pending'`,
            )
            .run(newRequestId, nowIso, existingPending.request_id);
        }

        deps.project_db
          .prepare(
            `INSERT INTO manual_review_requests(
               request_id, project_id, run_id, card_id, step_id, package_id,
               attempt_id, submission_id, candidate_digest, verification_input_digest,
               scope_paths_json, extra_readonly_paths_json, status, superseded_by_request_id,
               requested_at, decided_at)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'pending',NULL,?,NULL)`,
          )
          .run(
            newRequestId,
            deps.project_id,
            submission.run_id,
            submission.card_id,
            submission.step_id,
            cardSpec.package_id,
            submission.attempt_id,
            submission.submission_id,
            submission.candidate_digest,
            lockedInputDigest,
            submission.scope_paths_json,
            extraReadonlyJson,
            nowIso,
          );

        insertProjectDomainEventInTx(deps.project_db, deps.project_id, 'human_review_requested_mcp', {
          request_id: newRequestId,
          run_id: submission.run_id,
          card_id: submission.card_id,
          step_id: submission.step_id,
          package_id: cardSpec.package_id,
          attempt_id: submission.attempt_id,
          submission_id: submission.submission_id,
          candidate_digest: submission.candidate_digest,
          verification_input_digest: lockedInputDigest,
          status: 'awaiting_human_review',
          replayed: false,
          model_calls_triggered: 0,
          human_review_required: true,
        });

        return { request_id: newRequestId, replayed: false };
      });

      return {
        status: 'awaiting_human_review',
        request_id: reqOutcome.request_id,
        run_id: submission.run_id,
        card_id: submission.card_id,
        step_id: submission.step_id,
        package_id: cardSpec.package_id,
        attempt_id: submission.attempt_id,
        submission_id: submission.submission_id,
        candidate_digest: submission.candidate_digest,
        verification_input_digest: lockedInputDigest,
        replayed: reqOutcome.replayed,
        model_calls_triggered: 0,
        human_review_required: true,
      };
    }

    // Resolve effective reviewer_adapter_id BEFORE checking active review_outbox OR passed receipts!
    const reviewerAdapterId =
      (typeof args.reviewer_adapter_id === 'string' && args.reviewer_adapter_id.trim()) ||
      (stage === 'external_reviewer' ? plan.external_reviewer_adapter_id : plan.internal_reviewer_adapter_id) ||
      plan.worker_adapter_id;

    // Idempotency & conflict check against active review_outbox for THIS `(project_id, run_id, step_id, stage)`:
    // ONLY replay when candidate_digest, verification_input_digest, AND reviewer_adapter_id ALL match exactly!
    const existingOutbox = deps.project_db
      .prepare(
        `SELECT review_id, candidate_digest, verification_input_digest,
                reviewer_adapter_id, reviewer_session_ref,
                reservation_id, account_reservation_id, delivery
         FROM review_outbox
         WHERE project_id=? AND run_id=? AND step_id=? AND stage=?
           AND delivery IN ('dispatchable','sending','acknowledged')
         ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
      )
      .get(deps.project_id, submission.run_id, submission.step_id, stage) as
      | {
          review_id: string;
          candidate_digest: string;
          verification_input_digest: string | null;
          reviewer_adapter_id: string;
          reviewer_session_ref: string;
          reservation_id: string;
          account_reservation_id: string | null;
          delivery: string;
        }
      | undefined;

    if (existingOutbox) {
      const exactMatch =
        existingOutbox.candidate_digest === submission.candidate_digest &&
        typeof existingOutbox.verification_input_digest === 'string' &&
        existingOutbox.verification_input_digest === lockedInputDigest &&
        existingOutbox.reviewer_adapter_id === reviewerAdapterId;
      if (!exactMatch) {
        throw new ProtocolError(
          'VERSION_CONFLICT',
          `Active review_outbox "${existingOutbox.review_id}" for stage "${stage}" is locked to a different candidate_digest, verification_input_digest, or reviewer_adapter_id ("${existingOutbox.reviewer_adapter_id}" vs "${reviewerAdapterId}"). Wait for it to settle or retire before enqueuing a new review.`,
          'REVIEW_OUTBOX_MISMATCH',
        );
      }
      return {
        review_id: existingOutbox.review_id,
        run_id: submission.run_id,
        card_id: submission.card_id,
        step_id: submission.step_id,
        stage,
        reviewer_adapter_id: existingOutbox.reviewer_adapter_id,
        reviewer_session_ref: existingOutbox.reviewer_session_ref,
        candidate_digest: submission.candidate_digest,
        verification_input_digest: existingOutbox.verification_input_digest,
        reservation_id: existingOutbox.reservation_id,
        account_reservation_id: existingOutbox.account_reservation_id,
        delivery: existingOutbox.delivery,
        d13_strict_evidence_required: true,
        replayed: true,
      };
    }

    // Idempotency check against already-settled strictly D13-verified passed review_receipts:
    // NEVER reserve additional overhead budget or enqueue duplicate reviews for an already-passed stage!
    if (tableExists(deps.project_db, 'review_receipts')) {
      const passedReceipts = deps.project_db
        .prepare(
          `SELECT review_id, implementer_attempt_id, implementer_session_ref,
                  reviewer_adapter_id, reviewer_session_ref, verdict_json
           FROM review_receipts
           WHERE project_id=? AND run_id=? AND step_id=? AND candidate_digest=? AND stage=? AND outcome='passed'
           ORDER BY recorded_at DESC, rowid DESC`,
        )
        .all(deps.project_id, submission.run_id, submission.step_id, submission.candidate_digest, stage) as Array<{
        review_id: string;
        implementer_attempt_id: string;
        implementer_session_ref: string | null;
        reviewer_adapter_id: string;
        reviewer_session_ref: string;
        verdict_json: string | null;
      }>;

      if (passedReceipts.length > 0) {
        const impSessions = new Set<string>();
        const impAttemptIds = new Set<string>();
        const impNativeSessions = new Set<string>();
        const impNativeThreads = new Set<string>();
        if (tableExists(deps.project_db, 'attempts')) {
          const attRows = deps.project_db
            .prepare('SELECT attempt_id, execution_session_ref FROM attempts WHERE run_id=? AND step_id=?')
            .all(submission.run_id, submission.step_id) as Array<{ attempt_id: string; execution_session_ref: string | null }>;
          for (const a of attRows) {
            impAttemptIds.add(a.attempt_id);
            if (a.execution_session_ref) impSessions.add(a.execution_session_ref);
          }
        }
        if (impSessions.size > 0 && tableExists(deps.project_db, 'execution_sessions')) {
          for (const sessRef of impSessions) {
            const sRow = deps.project_db
              .prepare('SELECT native_session_id, native_thread_id FROM execution_sessions WHERE execution_session_ref=? LIMIT 1')
              .get(sessRef) as { native_session_id: string | null; native_thread_id: string | null } | undefined;
            if (sRow?.native_session_id) impNativeSessions.add(sRow.native_session_id);
            if (sRow?.native_thread_id) impNativeThreads.add(sRow.native_thread_id);
          }
        }

        for (const r of passedReceipts) {
          if (reviewerAdapterId && r.reviewer_adapter_id !== reviewerAdapterId) continue;
          if (!r.verdict_json) continue;
          let parsedVerdict: Record<string, unknown>;
          try {
            const raw = JSON.parse(r.verdict_json) as unknown;
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
            parsedVerdict = raw as Record<string, unknown>;
          } catch {
            continue;
          }
          // Stage replay MUST strictly match the exact non-null full verification_input_digest (ZERO NULL bypass!).
          if (
            typeof parsedVerdict.verification_input_digest !== 'string' ||
            parsedVerdict.verification_input_digest !== lockedInputDigest
          ) {
            continue;
          }
          const decl = isValidReviewEvidenceDeclaration(parsedVerdict.adapter_evidence_declaration)
            ? parsedVerdict.adapter_evidence_declaration
            : null;
          const d13 = evaluateReviewReceiptEvidence({
            reviewer_adapter_id: r.reviewer_adapter_id,
            reviewer_session_ref: r.reviewer_session_ref,
            implementer_session_ref: r.implementer_session_ref,
            review_id: r.review_id,
            implementer_attempt_id: r.implementer_attempt_id,
            implementer_sessions: impSessions,
            implementer_attempt_ids: impAttemptIds,
            implementer_native_sessions: impNativeSessions,
            implementer_native_threads: impNativeThreads,
            declaration: decl,
            verdict_json_present: true,
            native_session_id: typeof parsedVerdict.native_session_id === 'string' ? parsedVerdict.native_session_id : null,
            native_thread_id: typeof parsedVerdict.native_thread_id === 'string' ? parsedVerdict.native_thread_id : null,
            isolation_evidence:
              parsedVerdict.isolation_evidence &&
              typeof parsedVerdict.isolation_evidence === 'object' &&
              !Array.isArray(parsedVerdict.isolation_evidence)
                ? (parsedVerdict.isolation_evidence as Record<string, unknown>)
                : null,
          });
          if (!d13.sufficient) continue;

          const priorOutbox = tableExists(deps.project_db, 'review_outbox')
            ? (deps.project_db
                .prepare('SELECT reservation_id, account_reservation_id, delivery FROM review_outbox WHERE review_id=? LIMIT 1')
                .get(r.review_id) as { reservation_id: string | null; account_reservation_id: string | null; delivery: string } | undefined)
            : undefined;
          return {
            review_id: r.review_id,
            run_id: submission.run_id,
            card_id: submission.card_id,
            step_id: submission.step_id,
            stage,
            reviewer_adapter_id: r.reviewer_adapter_id,
            reviewer_session_ref: r.reviewer_session_ref,
            candidate_digest: submission.candidate_digest,
            verification_input_digest: lockedInputDigest,
            reservation_id: priorOutbox?.reservation_id ?? null,
            account_reservation_id: priorOutbox?.account_reservation_id ?? null,
            delivery: priorOutbox?.delivery ?? 'retired',
            outcome: 'passed',
            already_passed: true,
            d13_strict_evidence_required: true,
            replayed: true,
          };
        }
      }
    }

    const reviewId = randomUUID();
    const reviewerSessionRef = randomUUID();
    // Enforce D13 distinctness invariant explicitly even on UUID collision paranoia.
    if (reviewerSessionRef === submission.implementer_session_ref || reviewId === submission.attempt_id) {
      throw new ProtocolError('EVIDENCE_INVALID', 'Reviewer session/review identity must be distinct from implementer.');
    }

    // Reserve paired dual-DB OVERHEAD budget BEFORE writing review_outbox!
    const reservation = reserveAttemptBudget({
      project_db: deps.project_db,
      control_db: deps.control_db ?? null,
      require_control_db: deps.require_control_db !== false,
      project_id: deps.project_id,
      run_id: submission.run_id,
      step_id: `${submission.step_id}:${stage}`,
      attempt_id: reviewId,
      approval_id: submission.approval_id,
      account_group_id: plan.account_group_id,
      resource_scope_id: plan.resource_scope_id,
      budget_limit_units: plan.budget_limit_units,
      overhead_budget_limit_units: plan.overhead_budget_limit_units ?? null,
      reservation_class: 'overhead',
      round: 1,
      predecessor_attempt_id: submission.attempt_id,
      owner_instance_id: deps.owner_instance_id ?? 'mcp-server',
    });

    if (!reservation.ok || !reservation.reservation_id) {
      throw new ProtocolError(
        'CAPACITY_BLOCKED',
        `Overhead budget gate denied review request: ${reservation.reason ?? 'overhead_budget_exhausted'}`,
        'BUDGET_EXHAUSTED',
      );
    }

    const nowIso = new Date().toISOString();
    const reviewStepKey = `${submission.step_id}:${stage}`;
    const provJson = JSON.stringify({
      role: stage,
      via: 'mf_request_review',
      implementer_attempt_id: submission.attempt_id,
      implementer_session_ref: submission.implementer_session_ref,
      candidate_digest: submission.candidate_digest,
      reviewer_adapter_id: reviewerAdapterId,
      d13_strict_evidence_required: true,
    });

    const releaseReviewHold = (reason: string): void => {
      atomic(deps.project_db, () => {
        deps.project_db
          .prepare("UPDATE budget_reservations SET status='released', blocked_reason=? WHERE reservation_id=? AND status='held'")
          .run(reason, reservation.reservation_id);
      });
      if (reservation.account_reservation_id && deps.control_db && tableExists(deps.control_db, 'account_reservations')) {
        atomic(deps.control_db, () => {
          deps.control_db!
            .prepare("UPDATE account_reservations SET status='released', blocked_reason=? WHERE reservation_id=? AND status='held'")
            .run(reason, reservation.account_reservation_id);
        });
      }
    };

    try {
      atomic(deps.project_db, () => {
        deps.project_db
          .prepare('INSERT OR IGNORE INTO binding_identities(run_id, generation, control_session_ref, provenance) VALUES(?,?,?,?)')
          .run(submission.run_id, submission.binding_generation, 'mcp-control-host', provJson);

        deps.project_db
          .prepare('INSERT OR IGNORE INTO attempt_identities(attempt_id, run_id, logical_step_key, provenance) VALUES(?,?,?,?)')
          .run(reviewId, submission.run_id, reviewStepKey, provJson);

        deps.project_db
          .prepare(
            `INSERT INTO execution_sessions(
               execution_session_ref, run_id, worker_route_id, execution_environment_id,
               launch_binding_generation, native_session_id, native_thread_id, native_turn_id,
               native_request_id, status, evidence)
             VALUES(?,?,?,?,?,NULL,NULL,NULL,NULL,'created',?)`,
          )
          .run(
            reviewerSessionRef,
            submission.run_id,
            reviewerAdapterId,
            isolationMode,
            submission.binding_generation,
            JSON.stringify([JSON.parse(provJson)]),
          );

        deps.project_db
          .prepare(
            `INSERT INTO execution_session_attempts(execution_session_ref, run_id, attempt_id, logical_step_key, provenance)
             VALUES(?,?,?,?,?)`,
          )
          .run(reviewerSessionRef, submission.run_id, reviewId, reviewStepKey, provJson);

        deps.project_db
          .prepare(
            `INSERT INTO review_outbox(
               review_id, project_id, run_id, card_id, step_id, stage,
               implementer_attempt_id, implementer_session_ref,
               reviewer_adapter_id, reviewer_session_ref, candidate_digest, verification_input_digest,
               reservation_id, account_reservation_id, model,
               delivery, owner_instance_id, response_json, updated_at)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'dispatchable',?,NULL,?)`,
          )
          .run(
            reviewId,
            deps.project_id,
            submission.run_id,
            submission.card_id,
            submission.step_id,
            stage,
            submission.attempt_id,
            submission.implementer_session_ref,
            reviewerAdapterId,
            reviewerSessionRef,
            submission.candidate_digest,
            lockedInputDigest,
            reservation.reservation_id,
            reservation.account_reservation_id ?? null,
            cardSpec.model,
            deps.owner_instance_id ?? 'mcp-server',
            nowIso,
          );
      });
    } catch (err) {
      releaseReviewHold('mcp_review_outbox_commit_failed');
      throw err;
    }

    appendProjectDomainEvent(deps.project_db, deps.project_id, 'review_requested_mcp', {
      run_id: submission.run_id,
      card_id: submission.card_id,
      step_id: submission.step_id,
      review_id: reviewId,
      stage,
      reviewer_adapter_id: reviewerAdapterId,
      reviewer_session_ref: reviewerSessionRef,
      candidate_digest: submission.candidate_digest,
      verification_input_digest: lockedInputDigest,
      reservation_id: reservation.reservation_id,
      account_reservation_id: reservation.account_reservation_id ?? null,
    });

    return {
      review_id: reviewId,
      run_id: submission.run_id,
      card_id: submission.card_id,
      step_id: submission.step_id,
      stage,
      reviewer_adapter_id: reviewerAdapterId,
      reviewer_session_ref: reviewerSessionRef,
      candidate_digest: submission.candidate_digest,
      verification_input_digest: lockedInputDigest,
      reservation_id: reservation.reservation_id,
      account_reservation_id: reservation.account_reservation_id ?? null,
      delivery: 'dispatchable',
      d13_strict_evidence_required: true,
      d13_verifier_reference: evaluateReviewReceiptEvidence.name,
      replayed: false,
    };
  }

  async function handleGetPresentation(rawArgs: unknown): Promise<unknown> {
    const args = normalizeObjectArgs(rawArgs, ['run_id', 'refresh_if_expired']);
    const reqRunId = typeof args.run_id === 'string' && args.run_id.trim() ? args.run_id.trim() : null;
    const refreshIfExpired = args.refresh_if_expired === true;

    const run = loadRun(deps.project_db, deps.project_id, reqRunId);
    if (!run || !tableExists(deps.project_db, 'acceptance_presentations')) {
      return {
        available: false,
        reason: 'no_presentation_yet',
        human_decision_required: true,
        model_calls_triggered: 0,
      };
    }

    const loadLatestPresentation = () =>
      deps.project_db
        .prepare(
          `SELECT presentation_id, run_id, project_id, milestone_id, challenge_id, candidate_digest,
                  scope_paths_json, expected_packages_json, expected_files_json, expires_at, status, created_at
           FROM acceptance_presentations
           WHERE project_id=? AND run_id=?
           ORDER BY created_at DESC, rowid DESC
           LIMIT 1`,
        )
        .get(deps.project_id, run.run_id) as
        | {
            presentation_id: string;
            run_id: string;
            project_id: string;
            milestone_id: string;
            challenge_id: string;
            candidate_digest: string;
            scope_paths_json: string;
            expected_packages_json: string;
            expected_files_json: string;
            expires_at: string;
            status: 'presented' | 'accepted' | 'changes_requested' | 'stale';
            created_at: string;
          }
        | undefined;

    let pres = loadLatestPresentation();
    if (!pres) {
      return {
        available: false,
        run_id: run.run_id,
        reason: 'no_presentation_yet',
        human_decision_required: true,
        model_calls_triggered: 0,
      };
    }

    if (deps.project_mode === 'manual') {
      ensureManual2bSchema(deps.project_db);
      const manualPres = pres as ManualPresentationRow;

      if (manualPres.status === 'stale' && refreshIfExpired && run.wait_reason === 'presentation_expired') {
        assertControlPlaneWritable(deps, 'mf_get_presentation');
        const refreshed = refreshManualExpiredPresentation({
          projectDb: deps.project_db,
          controlDb: deps.control_db ?? null,
          runId: run.run_id,
          projectId: deps.project_id,
          formalRoot: deps.formal_root,
          pres: manualPres,
          runWaitReason: run.wait_reason,
        });
        if (!refreshed.ok) {
          if (refreshed.drifted) {
            return {
              available: false,
              status: 'candidate_drifted',
              candidate_reverification_required: true,
              presentation_id: manualPres.presentation_id,
              run_id: run.run_id,
              milestone_id: manualPres.milestone_id,
              expected_candidate_digest: manualPres.candidate_digest,
              live_candidate_digest: refreshed.live_digest,
              drifted_paths: refreshed.drifted_paths,
              error: refreshed.reason,
              anti_toctou_verified: false,
              human_decision_required: true,
              model_calls_triggered: 0,
            };
          }
          return {
            available: false,
            presentation_id: manualPres.presentation_id,
            run_id: manualPres.run_id,
            milestone_id: manualPres.milestone_id,
            status: manualPres.status,
            candidate_digest: manualPres.candidate_digest,
            reason: refreshed.reason,
            human_decision_required: true,
            model_calls_triggered: 0,
          };
        }
        pres = refreshed.presentation;
      } else if (manualPres.status !== 'presented') {
        return {
          available: false,
          presentation_id: manualPres.presentation_id,
          run_id: manualPres.run_id,
          milestone_id: manualPres.milestone_id,
          status: manualPres.status,
          candidate_digest: manualPres.candidate_digest,
          human_decision_required: manualPres.status !== 'accepted',
          model_calls_triggered: 0,
        };
      } else {
        const nowMs = Date.now();
        const expired = !Number.isFinite(Date.parse(manualPres.expires_at)) || Date.parse(manualPres.expires_at) <= nowMs;
        if (refreshIfExpired) {
          assertControlPlaneWritable(deps, 'mf_get_presentation');
        }
        if (expired && refreshIfExpired) {
          const refreshed = refreshManualExpiredPresentation({
            projectDb: deps.project_db,
            controlDb: deps.control_db ?? null,
            runId: run.run_id,
            projectId: deps.project_id,
            formalRoot: deps.formal_root,
            pres: manualPres,
            runWaitReason: run.wait_reason,
          });
          if (!refreshed.ok) {
            if (refreshed.drifted) {
              return {
                available: false,
                status: 'candidate_drifted',
                candidate_reverification_required: true,
                presentation_id: manualPres.presentation_id,
                run_id: run.run_id,
                milestone_id: manualPres.milestone_id,
                expected_candidate_digest: manualPres.candidate_digest,
                live_candidate_digest: refreshed.live_digest,
                drifted_paths: refreshed.drifted_paths,
                error: refreshed.reason,
                anti_toctou_verified: false,
                human_decision_required: true,
                model_calls_triggered: 0,
              };
            }
            return {
              available: false,
              presentation_id: manualPres.presentation_id,
              run_id: manualPres.run_id,
              milestone_id: manualPres.milestone_id,
              status: manualPres.status,
              candidate_digest: manualPres.candidate_digest,
              reason: refreshed.reason,
              human_decision_required: true,
              model_calls_triggered: 0,
            };
          }
          pres = refreshed.presentation;
        }
      }

      const activePres = pres as ManualPresentationRow;
      const liveCheck = verifyManualPresentationLiveReadOnly(deps.project_db, activePres, deps.formal_root);
      if (!liveCheck.ok) {
        assertControlPlaneWritable(deps, 'mf_get_presentation');
        applyManualPostReviewDriftInvalidation(
          deps.project_db,
          deps.control_db ?? null,
          activePres.run_id,
          deps.formal_root,
        );
        return {
          available: false,
          status: 'candidate_drifted',
          candidate_reverification_required: true,
          presentation_id: activePres.presentation_id,
          run_id: activePres.run_id,
          milestone_id: activePres.milestone_id,
          expected_candidate_digest: activePres.candidate_digest,
          live_candidate_digest: liveCheck.live_digest,
          drifted_paths: liveCheck.drifted_paths,
          error: liveCheck.reason,
          anti_toctou_verified: false,
          human_decision_required: true,
          model_calls_triggered: 0,
        };
      }

      const stillExpired = !Number.isFinite(Date.parse(activePres.expires_at)) || Date.parse(activePres.expires_at) <= Date.now();
      return {
        available: !stillExpired,
        presentation_id: activePres.presentation_id,
        run_id: activePres.run_id,
        milestone_id: activePres.milestone_id,
        challenge_id: activePres.challenge_id,
        status: activePres.status,
        expired: stillExpired,
        expires_at: activePres.expires_at,
        candidate_digest: activePres.candidate_digest,
        verified_live_digest: liveCheck.live_digest,
        anti_toctou_verified: true,
        scope_paths: JSON.parse(activePres.scope_paths_json),
        expected_packages: JSON.parse(activePres.expected_packages_json),
        files: JSON.parse(activePres.expected_files_json),
        human_decision_required: true,
        owner_action_note:
          'Present this verified candidate_digest and file list to the Owner. Final acceptance MUST be signed by the Owner through the local formal Milestone Flow entry.',
        model_calls_triggered: 0,
      };
    }

    if (pres.status !== 'presented') {
      return {
        available: false,
        presentation_id: pres.presentation_id,
        run_id: pres.run_id,
        milestone_id: pres.milestone_id,
        status: pres.status,
        candidate_digest: pres.candidate_digest,
        human_decision_required: pres.status !== 'accepted',
        model_calls_triggered: 0,
      };
    }

    const nowMs = Date.now();
    const expired = !Number.isFinite(Date.parse(pres.expires_at)) || Date.parse(pres.expires_at) <= nowMs;
    if (refreshIfExpired) {
      assertControlPlaneWritable(deps, 'mf_get_presentation');
    }
    if (expired && refreshIfExpired) {
      const renewals = refreshExpiredPresentationsIfNeeded({
        project_db: deps.project_db,
        project_id: deps.project_id,
        formal_root: deps.formal_root,
        run_id: run.run_id,
      });
      const renewal = renewals.find((r) => r.expired_presentation_id === pres!.presentation_id);
      if (renewal?.requires_reverification) {
        return {
          available: false,
          status: 'candidate_drifted',
          candidate_reverification_required: true,
          run_id: run.run_id,
          expected_candidate_digest: pres.candidate_digest,
          error: renewal.error,
          human_decision_required: true,
          model_calls_triggered: 0,
        };
      }
      pres = loadLatestPresentation() ?? pres;
    }

    // Strict anti-TOCTOU live verification on EVERY retrieval of a presented candidate!
    const scopePaths = JSON.parse(pres.scope_paths_json) as string[];
    const expectedPackages = JSON.parse(pres.expected_packages_json) as string[];
    const expectedFiles = JSON.parse(pres.expected_files_json) as PromotedFileSnapshot[];

    const driftedPaths: string[] = [];
    let liveDigest: string | null = null;
    let driftReason: string | null = null;

    try {
      const liveScan = scanSnapshotFilesStrict(deps.formal_root, scopePaths, false);
      liveDigest = computeLiveCandidateDigest(deps.formal_root, scopePaths);
      const expectedByPath = new Map(expectedFiles.map((f) => [f.path, f]));
      for (const live of liveScan.entries) {
        const exp = expectedByPath.get(live.path);
        if (!exp || live.present !== exp.present || live.sha256 !== exp.sha256 || (exp.mode !== null && live.mode !== exp.mode)) {
          driftedPaths.push(live.path);
        }
      }
      if (liveDigest !== pres.candidate_digest || driftedPaths.length > 0) {
        driftReason = 'live_workspace_differs_from_reviewed_candidate';
      }
    } catch (err) {
      driftReason = err instanceof Error ? err.message : String(err);
    }

    if (driftReason) {
      assertControlPlaneWritable(deps, 'mf_get_presentation');
      const nowIso = new Date().toISOString();
      atomic(deps.project_db, () => {
        deps.project_db
          .prepare("UPDATE acceptance_presentations SET status='stale', decided_at=? WHERE presentation_id=? AND status='presented'")
          .run(nowIso, pres!.presentation_id);
        deps.project_db
          .prepare("UPDATE runs SET wait_reason='candidate_reverification_required' WHERE run_id=? AND intent='running'")
          .run(pres!.run_id);
      });
      return {
        available: false,
        status: 'candidate_drifted',
        candidate_reverification_required: true,
        presentation_id: pres.presentation_id,
        run_id: pres.run_id,
        milestone_id: pres.milestone_id,
        expected_candidate_digest: pres.candidate_digest,
        live_candidate_digest: liveDigest,
        drifted_paths: driftedPaths,
        error: driftReason,
        anti_toctou_verified: false,
        human_decision_required: true,
        model_calls_triggered: 0,
      };
    }

    const stillExpired = !Number.isFinite(Date.parse(pres.expires_at)) || Date.parse(pres.expires_at) <= Date.now();
    return {
      available: !stillExpired,
      presentation_id: pres.presentation_id,
      run_id: pres.run_id,
      milestone_id: pres.milestone_id,
      challenge_id: pres.challenge_id,
      status: pres.status,
      expired: stillExpired,
      expires_at: pres.expires_at,
      candidate_digest: pres.candidate_digest,
      verified_live_digest: liveDigest,
      anti_toctou_verified: true,
      scope_paths: scopePaths,
      expected_packages: expectedPackages,
      files: expectedFiles,
      human_decision_required: true,
      owner_action_note:
        'Present this verified candidate_digest and file list to the Owner. Final acceptance MUST be signed by the Owner through the local formal Milestone Flow entry.',
      model_calls_triggered: 0,
    };
  }

  async function handleRecover(rawArgs: unknown): Promise<unknown> {
    const args = normalizeObjectArgs(rawArgs, ['run_id', 'mode']);
    assertControlPlaneWritable(deps, 'mf_recover');
    const reqRunId = typeof args.run_id === 'string' && args.run_id.trim() ? args.run_id.trim() : null;
    if (args.mode !== undefined && args.mode !== 'live' && args.mode !== 'startup') {
      throw new ProtocolError('INVALID_ARGUMENT', 'mode must be "live" or "startup".');
    }
    const mode: 'live' | 'startup' =
      args.mode === 'startup' || args.mode === 'live'
        ? args.mode
        : deps.owner_instance_id
          ? 'live'
          : 'startup';

    if (mode === 'startup') {
      const running =
        deps.service_running === true ||
        isAnyControlPlaneLockHeldInCurrentContext() ||
        (deps.service_running === undefined && isFormalServiceRunningReadOnly(deps.control_root));
      if (running) {
        throw new ProtocolError(
          'CONFLICT',
          'Cannot run cold-startup reconciliation (mode="startup") while the formal service is running; use mode="live".',
          'STARTUP_RECOVER_WHILE_RUNNING',
        );
      }
    }

    let report: Awaited<ReturnType<typeof reconcileProjectRunsOnStartup>>;
    let manualSettlementsReconciled: string[] = [];
    if (mode === 'startup' && !deps.runFencedWrite) {
      if (deps.project_mode === 'manual') {
        ensureManual2bSchema(deps.project_db);
        manualSettlementsReconciled = reconcileManualSettlementJournal(deps.project_db, deps.control_db ?? null);
      }
      report = await reconcileProjectRunsOnStartup({
        project_db: deps.project_db,
        control_db: deps.control_db ?? null,
        control_root: deps.control_root ?? null,
        formal_root: deps.formal_root,
      });
      if (deps.project_mode === 'manual' && tableExists(deps.project_db, 'runs')) {
        const activeRuns = deps.project_db
          .prepare("SELECT run_id FROM runs WHERE intent IN ('running','paused') ORDER BY created_at ASC")
          .all() as Array<{ run_id: string }>;
        for (const r of activeRuns) {
          applyManualPostReviewDriftInvalidation(deps.project_db, deps.control_db ?? null, r.run_id, deps.formal_root);
          atomic(deps.project_db, () => {
            normalizeManualReadonlyPromotionDepsInTx(deps.project_db, r.run_id);
            evaluatePendingStepPreconditionsInTx(deps.project_db, r.run_id);
          });
        }
      }
    } else {
      const runDbPhase = <T>(fn: () => Promise<T> | T): Promise<T> =>
        deps.runFencedWrite
          ? deps.runFencedWrite(fn)
          : withControlPlaneWriteLockAsync(deps.control_root, async () => await fn());

      // Phase 1: Reconcile active runs & orphaned holds under a short fenced DB critical section
      // (both `live` and fenced manual `startup` modes share this fence), then RELEASE the fence/lock
      // before awaiting qualification probes or cancellation/process-tree exit in Phase 2!
      const phase1 = await runDbPhase(async () => {
        const reconciledJournals: string[] = [];
        if (deps.project_mode === 'manual') {
          ensureManual2bSchema(deps.project_db);
          // MUST run strictly BEFORE reconcileOrphanedBudgetHolds so pending settlements are never mistaken for orphans!
          reconciledJournals.push(...reconcileManualSettlementJournal(deps.project_db, deps.control_db ?? null));
        }
        const hasRuns = tableExists(deps.project_db, 'runs');
        const hasPromos = tableExists(deps.project_db, 'promotions');
        const hasOutbox = tableExists(deps.project_db, 'outbox');
        const hasHolds = tableExists(deps.project_db, 'account_window_holds');
        const runReports = [];
        if (hasRuns && hasPromos && hasOutbox && hasHolds) {
          const activeRuns = deps.project_db
            .prepare("SELECT run_id FROM runs WHERE intent IN ('running','paused') ORDER BY created_at ASC")
            .all() as Array<{ run_id: string }>;
          for (const r of activeRuns) {
            runReports.push(
              await reconcileOnStartup({
                project_db: deps.project_db,
                run_id: r.run_id,
                formal_root: deps.formal_root,
                ...(deps.control_root ? { control_root: deps.control_root } : {}),
              }),
            );
            if (deps.project_mode === 'manual') {
              applyManualPostReviewDriftInvalidation(deps.project_db, deps.control_db ?? null, r.run_id, deps.formal_root);
              atomic(deps.project_db, () => {
                normalizeManualReadonlyPromotionDepsInTx(deps.project_db, r.run_id);
                evaluatePendingStepPreconditionsInTx(deps.project_db, r.run_id);
              });
            }
          }
        }
        const orphanedHoldsReleased = reconcileOrphanedBudgetHolds(deps.project_db, deps.control_db ?? null, {
          is_startup: mode === 'startup',
          current_instance_id: deps.owner_instance_id ?? null,
        });
        return { runReports, orphanedHoldsReleased, reconciledJournals };
      });
      manualSettlementsReconciled = phase1.reconciledJournals;

      if (mode === 'startup') {
        await reconcileQualificationOperationsAsync({
          project_db: deps.project_db,
          control_db: deps.control_db ?? null,
          control_root: deps.control_root ?? null,
          is_startup: true,
          commit_under_write_lock: runDbPhase,
        });
      }

      // Phase 2: Cancel/process-tree waits run COMPLETELY OUTSIDE any write fence/lock;
      // each post-cancel DB state commit re-acquires `runFencedWrite` (or shared write lock)
      // and re-verifies grant/service lifecycle + obligation unresolved status!
      const termination = await consumeTerminationObligations({
        project_db: deps.project_db,
        ...(deps.control_db ? { control_db: deps.control_db } : {}),
        ...(deps.control_root ? { control_root: deps.control_root } : {}),
        ...(deps.runFencedWrite
          ? { commit_under_write_lock: <T>(fn: () => T) => deps.runFencedWrite!(async () => fn()) }
          : {}),
      });
      report = {
        run_reports: phase1.runReports,
        termination,
        orphaned_holds_released: phase1.orphanedHoldsReleased,
      };
    }

    const run = loadRun(deps.project_db, deps.project_id, reqRunId);
    const plan = run ? parsePlanBody(run.frozen_body) : null;
    const budget = readBudgetSummary(deps.project_db, deps.control_db, run, plan);
    const fences = readUnresolvedFences(deps.project_db, run?.run_id ?? null);

    const runReports = reqRunId
      ? report.run_reports.filter((r) => r.run_id === reqRunId)
      : report.run_reports;

    return {
      project_id: deps.project_id,
      recovery_mode: mode,
      recovered_at: new Date().toISOString(),
      run_reports: runReports,
      orphaned_holds_released: report.orphaned_holds_released,
      ...(deps.project_mode === 'manual' ? { manual_settlements_reconciled: manualSettlementsReconciled } : {}),
      termination: report.termination,
      ledger_summary: budget,
      unresolved_fences: fences,
      model_calls_triggered: 0,
    };
  }

  return {
    project_id: deps.project_id,
    tool_names: CORE_MCP_TOOL_NAMES,
    listTools(): readonly CoreMcpToolDefinition[] {
      return CORE_MCP_TOOL_DEFINITIONS;
    },
    async callTool(toolName: string, rawArgs: unknown = {}): Promise<CoreMcpToolCallResponse> {
      try {
        switch (toolName) {
          case 'mf_status':
            return { isError: false, result: await handleStatus(rawArgs) };
          case 'mf_claim_card':
            return { isError: false, result: await handleClaimCard(rawArgs) };
          case 'mf_submit_candidate':
            return { isError: false, result: await handleSubmitCandidate(rawArgs) };
          case 'mf_request_review':
            return { isError: false, result: await handleRequestReview(rawArgs) };
          case 'mf_get_presentation':
            return { isError: false, result: await handleGetPresentation(rawArgs) };
          case 'mf_recover':
            return { isError: false, result: await handleRecover(rawArgs) };
          default:
            throw new ProtocolError(
              'FORBIDDEN',
              `Unknown or unauthorized MCP tool "${toolName}". Allowed tools: ${CORE_MCP_TOOL_NAMES.join(', ')}.`,
              'TOOL_UNAVAILABLE',
            );
        }
      } catch (err) {
        if (err instanceof ProtocolError) {
          return {
            isError: true,
            result: {
              ...protocolFailure(err, null),
              ...(err.code === 'CONFLICT' && err.reason_code === 'SETTLEMENT_MISMATCH' ? { code: 'CONFLICT' } : {}),
              error: err.message,
            },
          };
        }
        return {
          isError: true,
          result: {
            code: 'PROJECT_UNAVAILABLE',
            reason_code: 'INTERNAL_TOOL_ERROR',
            error: err instanceof Error ? err.message : String(err),
          },
        };
      }
    },
  };
}

/** Attach the 6 core Milestone Flow tools to a standard `@modelcontextprotocol/sdk` `Server` instance.
 * Ready to bind directly to `StdioServerTransport` or any custom transport layer without rewriting business logic. */
export function createCoreMcpServer(
  executor: CoreMcpToolExecutor,
  serverInfo: { name?: string; version?: string } = {},
): Server {
  const server = new Server(
    {
      name: serverInfo.name ?? 'milestone-flow-mcp',
      version: serverInfo.version ?? '1.0.0',
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: executor.listTools().map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const out = await executor.callTool(request.params.name, request.params.arguments ?? {});
    return {
      isError: out.isError,
      content: [{ type: 'text', text: JSON.stringify(out.result, null, 2) }],
    };
  });

  return server;
}
