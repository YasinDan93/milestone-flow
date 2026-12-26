// Milestone Flow pipeline runtime bridge for thin host hooks, doctor checks, and stdio MCP.
// Strictly read-only on blank/unauthorized workspaces (never auto-provisions or approves plans).
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { tableExists, type StoredAutonomousPlanBody } from "../../application/autonomous-runner-plan.ts";
import {
  assertNoLiveRestoreMaintenanceLock,
  PROJECT_RESTORE_LOCK_FILENAME,
  RESTORE_MAINTENANCE_LOCK_FILENAME,
} from "../../application/maintenance-lock.ts";
import {
  inspectProcessBirth,
  inspectProcessBirthInProcessSync,
  isKernelPrecisionProcessIdentity,
  matchesPersistedProcessIdentity,
  prepareInProcessProcessBirthInspector,
  type PersistedProcessIdentity,
} from "../../application/process-identity.ts";
import { buildProjectOverview } from "../../application/progress.ts";
import {
  getVerifiedControlPlaneFenceInCurrentContext,
  isControlPlaneLockHeldInCurrentContext,
  runWithMarkedControlPlaneLock,
  withInProcessControlPlaneSlot,
} from "../../application/write-coordinator.ts";
import { ensurePrivateSqliteFile } from "../../application/workspace-occupancy.ts";
import { canonicalStringify } from "../../protocol/canonical-json.ts";
import { ProtocolError } from "../../protocol/errors.ts";
import { atomic } from "../../storage/project-store.ts";
import { openCompatSqlite } from "../../storage/sqlite-compat.ts";
import { currentMilestoneFlowStorageConfig, trustedStorageRoot } from "./storage-locator.ts";
import {
  canonicalizeExistingOrParent,
  inspectNonSymlinkDirPath,
  isNonEmptyAbsolutePath,
  isValidPrincipal,
  resolveExistingPathPosixOrder,
} from "./trusted-paths.ts";

export const MAX_CONTEXT_BYTES = 8192;
export const DEFAULT_CONTEXT_BUDGET_BYTES = 4096;

export type WorkspaceAuthorizationStatus =
  | "ok"
  | "blank"
  | "revoked"
  | "principal_mismatch"
  | "unavailable";

export interface WorkspaceRuntimeInspection {
  readonly authorization: WorkspaceAuthorizationStatus;
  readonly projectId: string | null;
  readonly activeRun: {
    readonly runId: string;
    readonly milestoneId: string | null;
    readonly intent: string;
    readonly waitReason: string | null;
    readonly approvedBy: string | null;
  } | null;
  readonly cardsSummary: readonly {
    readonly cardId: string;
    readonly stepId: string;
    readonly lifecycle: string;
    readonly activeAttemptId: string | null;
    readonly allowedPaths: readonly string[];
  }[];
  readonly remainingBudgetUnits: number | null;
  readonly remainingOverheadUnits: number | null;
  readonly unresolvedFenceCount: number;
  readonly pendingDecisionCount: number;
}

export type CompilePipelineContextResult =
  | { readonly status: "ok"; readonly packet: string }
  | {
      readonly status:
        | "no_authorized_project"
        | "grant_revoked"
        | "principal_mismatch"
        | "no_context"
        | "context_budget_exceeded"
        | "unavailable";
    };

export interface RecordHostCommandObservationInput {
  readonly workspace: string;
  readonly authenticatedPrincipal: string;
  readonly host: "claude_code" | "codex" | "agy" | "opencode" | "grokbuild";
  readonly eventId: string;
  readonly command: string;
  readonly exitCode: number;
  readonly outputExcerpt: string;
  readonly nowMs?: number;
}

export type RecordHostCommandObservationResult =
  | { readonly status: "recorded"; readonly observationId: string }
  | { readonly status: "already_recorded"; readonly observationId: string }
  | {
      readonly status:
        | "observation_conflict"
        | "no_authorized_project"
        | "grant_revoked"
        | "principal_mismatch"
        | "unavailable";
    };

/** Ensure the host principal grant table exists and set an explicit Owner grant status. */
export function setWorkspaceHostGrant(
  projectDb: Database.Database,
  input: {
    readonly principal: string;
    readonly status: "active" | "revoked";
    readonly nowIso?: string;
  },
): void {
  projectDb.exec(`
    CREATE TABLE IF NOT EXISTS host_workspace_grants (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      principal TEXT NOT NULL CHECK(length(principal) > 0),
      status TEXT NOT NULL CHECK(status IN ('active', 'revoked')),
      updated_at TEXT NOT NULL
    ) STRICT;
  `);
  const nowIso = input.nowIso ?? new Date().toISOString();
  atomic(projectDb, () => {
    projectDb
      .prepare(
        `INSERT INTO host_workspace_grants(singleton, principal, status, updated_at)
         VALUES(1, ?, ?, ?)
         ON CONFLICT(singleton) DO UPDATE SET principal = excluded.principal, status = excluded.status, updated_at = excluded.updated_at`,
      )
      .run(input.principal, input.status, nowIso);
  });
}

/** Ensure the idempotent host command observation table exists inside a project SQLite store.
 * Atomically migrates legacy 3-host CHECK tables to include `opencode` and `grokbuild` without data loss. */
export function ensureHostCommandObservationsTable(projectDb: Database.Database): void {
  projectDb.exec(`
    CREATE TABLE IF NOT EXISTS host_command_observations (
      observation_id TEXT PRIMARY KEY NOT NULL,
      event_id TEXT NOT NULL UNIQUE,
      host TEXT NOT NULL CHECK(host IN ('claude_code', 'codex', 'agy', 'opencode', 'grokbuild')),
      project_id TEXT NOT NULL,
      run_id TEXT,
      attempt_id TEXT,
      command_sha256 TEXT NOT NULL,
      exit_code INTEGER NOT NULL,
      output_excerpt TEXT NOT NULL,
      content_digest TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    ) STRICT;
  `);

  const existing = projectDb
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='host_command_observations'")
    .get() as { readonly sql?: unknown } | undefined;
  const ddl = typeof existing?.sql === "string" ? existing.sql : "";
  if (ddl.length > 0 && (!ddl.includes("'opencode'") || !ddl.includes("'grokbuild'"))) {
    atomic(projectDb, () => {
      projectDb.exec(`
        DROP TABLE IF EXISTS host_command_observations_v2;
        CREATE TABLE host_command_observations_v2 (
          observation_id TEXT PRIMARY KEY NOT NULL,
          event_id TEXT NOT NULL UNIQUE,
          host TEXT NOT NULL CHECK(host IN ('claude_code', 'codex', 'agy', 'opencode', 'grokbuild')),
          project_id TEXT NOT NULL,
          run_id TEXT,
          attempt_id TEXT,
          command_sha256 TEXT NOT NULL,
          exit_code INTEGER NOT NULL,
          output_excerpt TEXT NOT NULL,
          content_digest TEXT NOT NULL,
          recorded_at TEXT NOT NULL
        ) STRICT;
        INSERT INTO host_command_observations_v2(
          observation_id, event_id, host, project_id, run_id, attempt_id,
          command_sha256, exit_code, output_excerpt, content_digest, recorded_at
        )
        SELECT
          observation_id, event_id, host, project_id, run_id, attempt_id,
          command_sha256, exit_code, output_excerpt, content_digest, recorded_at
        FROM host_command_observations;
        DROP TABLE host_command_observations;
        ALTER TABLE host_command_observations_v2 RENAME TO host_command_observations;
      `);
    });
  }
}

export function resolveProjectSqlitePath(workspaceDir: string): string | null {
  try {
    const realWs = resolveExistingPathPosixOrder(workspaceDir);
    const mfDir = join(realWs, ".milestone-flow");
    if (!existsSync(mfDir)) {
      return null;
    }
    const dirStat = lstatSync(mfDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return null;
    }
    const dbPath = join(mfDir, "state.sqlite");
    if (!existsSync(dbPath)) {
      return null;
    }
    const fileStat = lstatSync(dbPath);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      return null;
    }
    return resolveExistingPathPosixOrder(dbPath);
  } catch {
    return null;
  }
}

export interface ResolvedControlStoreLocation {
  readonly controlRoot: string;
  readonly controlDbPath: string;
}

function resolveRegularControlDbInDir(dir: string): ResolvedControlStoreLocation | null {
  try {
    const inspected = inspectNonSymlinkDirPath(dir);
    if (inspected.status !== "directory") return null;
    const realDir = inspected.realPath;
    const dbPath = join(realDir, "control.sqlite");
    if (!existsSync(dbPath)) return null;
    const st = lstatSync(dbPath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return { controlRoot: realDir, controlDbPath: resolveExistingPathPosixOrder(dbPath) };
  } catch {
    return null;
  }
}

function readControlRootFromInstallationRecord(recordPath: string): string | null {
  try {
    if (!existsSync(recordPath)) return null;
    const st = lstatSync(recordPath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const rec = JSON.parse(readFileSync(resolveExistingPathPosixOrder(recordPath), "utf8")) as {
      owner?: unknown;
      name?: unknown;
      control_root?: unknown;
    };
    if (
      rec.owner === "milestone-flow-macos-installer" &&
      rec.name === "milestone-flow" &&
      isNonEmptyAbsolutePath(rec.control_root)
    ) {
      return rec.control_root;
    }
  } catch {
    // Ignore unreadable installation record.
  }
  return null;
}

/** Resolve the authoritative formal control store (`control.sqlite`) and its owning `controlRoot`:
 * 1. Explicit `explicitControlRoot` (from MCP config) — strict, no silent fallback.
 * 2. Explicit `env.MILESTONE_FLOW_CONTROL_ROOT` — strict, no silent fallback.
 * 3. `<storageRoot>/current/installation-record.json` `control_root` — if the installation record exists,
 *    strictly resolve ONLY its recorded `control_root` (fail closed if invalid or missing `control.sqlite`;
 *    NEVER fall back to another directory).
 * 4. `<storageRoot>/user-data/control` (formal installation default layout; NEVER silently falls back
 *    to `<storageRoot>/control.sqlite`). */
export function resolveControlStoreLocation(
  storageRoot: string,
  env?: Readonly<Record<string, string | undefined>>,
  explicitControlRoot?: string,
): ResolvedControlStoreLocation | null {
  if (explicitControlRoot !== undefined) {
    return isNonEmptyAbsolutePath(explicitControlRoot)
      ? resolveRegularControlDbInDir(explicitControlRoot)
      : null;
  }
  const envCtrl = env?.MILESTONE_FLOW_CONTROL_ROOT;
  if (typeof envCtrl === "string" && envCtrl.length > 0) {
    return isNonEmptyAbsolutePath(envCtrl)
      ? resolveRegularControlDbInDir(envCtrl)
      : null;
  }

  const canonicalStorageRoot = canonicalizeExistingOrParent(storageRoot);
  if (canonicalStorageRoot === null) {
    return null;
  }

  const recordPath = join(canonicalStorageRoot, "current", "installation-record.json");
  if (existsSync(recordPath)) {
    const fromRecord = readControlRootFromInstallationRecord(recordPath);
    return fromRecord !== null ? resolveRegularControlDbInDir(fromRecord) : null;
  }

  return resolveRegularControlDbInDir(join(canonicalStorageRoot, "user-data", "control"));
}

export function resolveControlSqlitePath(
  storageRoot: string,
  env?: Readonly<Record<string, string | undefined>>,
  explicitControlRoot?: string,
): string | null {
  return resolveControlStoreLocation(storageRoot, env, explicitControlRoot)?.controlDbPath ?? null;
}

export interface FormalServiceWriteGateResult {
  readonly allowed: boolean;
  readonly code?: "MAINTENANCE_ACTIVE" | "FORBIDDEN" | "PROJECT_UNAVAILABLE";
  readonly reason_code?: string;
  readonly reason?: string;
  readonly serviceInstanceId?: string;
}

interface ServiceLifecycleStaticValidation extends FormalServiceWriteGateResult {
  readonly normalizedLease?: PersistedProcessIdentity;
}

function isAsciiDigits(value: string): boolean {
  if (value.length === 0) return false;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

function serializeNormalizedLeaseKey(lease: PersistedProcessIdentity): string {
  return JSON.stringify([
    lease.pid,
    lease.ppid,
    lease.pgid,
    lease.boot_id,
    lease.start_sec,
    lease.start_usec,
    lease.start_ticks ?? "",
    lease.source,
  ]);
}

function sameNormalizedLease(a: PersistedProcessIdentity, b: PersistedProcessIdentity): boolean {
  return (
    a.pid === b.pid &&
    a.ppid === b.ppid &&
    a.pgid === b.pgid &&
    a.boot_id === b.boot_id &&
    a.start_sec === b.start_sec &&
    a.start_usec === b.start_usec &&
    (a.start_ticks ?? "") === (b.start_ticks ?? "") &&
    a.source === b.source
  );
}

/** Pure in-process validation of `service-state.sqlite` JSON + `discovery.json` with ZERO subprocesses.
 * Safe to run inside `BEGIN IMMEDIATE` after Phase 1 already observed the lease PID outside the lock. */
function parseAndValidateServiceLifecycleStatic(
  rawBody: string,
  controlRoot: string,
): ServiceLifecycleStaticValidation {
  let parsed: {
    instance_id?: unknown;
    desired_service?: unknown;
    phase?: unknown;
    lease?: unknown;
  };
  try {
    parsed = JSON.parse(rawBody) as typeof parsed;
  } catch {
    return {
      allowed: false,
      code: "PROJECT_UNAVAILABLE",
      reason_code: "SERVICE_STATE_CORRUPT",
      reason: "Formal service lifecycle state JSON is malformed.",
    };
  }
  const instanceId =
    typeof parsed.instance_id === "string" && parsed.instance_id.trim().length > 0
      ? parsed.instance_id.trim()
      : null;
  const desired = typeof parsed.desired_service === "string" ? parsed.desired_service : "unknown";
  const phase = typeof parsed.phase === "string" ? parsed.phase : "unknown";
  if (desired !== "running" || phase !== "running" || instanceId === null) {
    return {
      allowed: false,
      code: "MAINTENANCE_ACTIVE",
      reason_code: "SERVICE_NOT_RUNNING",
      reason: `Formal service is "${phase}" (desired="${desired}"); mutating MCP operations are blocked until service is running.`,
    };
  }
  const lease =
    parsed.lease && typeof parsed.lease === "object" && !Array.isArray(parsed.lease)
      ? (parsed.lease as {
          pid?: unknown;
          ppid?: unknown;
          pgid?: unknown;
          boot_id?: unknown;
          start_sec?: unknown;
          start_usec?: unknown;
          start_ticks?: unknown;
          source?: unknown;
        })
      : null;
  if (
    !lease ||
    typeof lease.pid !== "number" ||
    !Number.isSafeInteger(lease.pid) ||
    lease.pid <= 1 ||
    typeof lease.boot_id !== "string" ||
    lease.boot_id.trim().length === 0 ||
    typeof lease.start_sec !== "string" ||
    !isAsciiDigits(lease.start_sec) ||
    typeof lease.start_usec !== "string" ||
    !isAsciiDigits(lease.start_usec)
  ) {
    return {
      allowed: false,
      code: "MAINTENANCE_ACTIVE",
      reason_code: "SERVICE_LEASE_INVALID",
      reason: "Formal service lifecycle lease is missing or malformed.",
    };
  }
  if (lease.source === "ps_lstart") {
    return {
      allowed: false,
      code: "MAINTENANCE_ACTIVE",
      reason_code: "SERVICE_LEASE_PRECISION_INSUFFICIENT",
      reason:
        "Formal service lifecycle lease uses second-only ps_lstart identity; re-register the formal service with kernel-precision birth identity.",
    };
  }
  let normalizedLease: PersistedProcessIdentity;
  if (lease.source === undefined || lease.source === "attempt_supervisor") {
    normalizedLease = {
      pid: lease.pid,
      ppid: typeof lease.ppid === "number" && Number.isSafeInteger(lease.ppid) ? lease.ppid : 0,
      pgid: typeof lease.pgid === "number" && Number.isSafeInteger(lease.pgid) ? lease.pgid : lease.pid,
      boot_id: lease.boot_id,
      start_sec: lease.start_sec,
      start_usec: lease.start_usec,
      source: "attempt_supervisor",
    };
  } else if (lease.source === "linux_proc_stat") {
    if (typeof lease.start_ticks !== "string" || !isAsciiDigits(lease.start_ticks)) {
      return {
        allowed: false,
        code: "MAINTENANCE_ACTIVE",
        reason_code: "SERVICE_LEASE_PRECISION_INSUFFICIENT",
        reason:
          "Linux formal service lifecycle lease is missing kernel start_ticks birth identity; re-register the formal service.",
      };
    }
    normalizedLease = {
      pid: lease.pid,
      ppid: typeof lease.ppid === "number" && Number.isSafeInteger(lease.ppid) ? lease.ppid : 0,
      pgid: typeof lease.pgid === "number" && Number.isSafeInteger(lease.pgid) ? lease.pgid : lease.pid,
      boot_id: lease.boot_id,
      start_sec: lease.start_sec,
      start_usec: lease.start_usec,
      start_ticks: lease.start_ticks,
      source: "linux_proc_stat",
    };
  } else {
    return {
      allowed: false,
      code: "MAINTENANCE_ACTIVE",
      reason_code: "SERVICE_LEASE_INVALID",
      reason: "Formal service lifecycle lease has an unsupported birth identity source.",
    };
  }

  // Mandatory discovery.json alongside service-state.sqlite: MUST exist as a regular non-symlink file
  // with a non-empty string instance_id matching the exact active service-state.sqlite lease.
  const discoveryPath = join(controlRoot, "discovery.json");
  if (!existsSync(discoveryPath)) {
    return {
      allowed: false,
      code: "MAINTENANCE_ACTIVE",
      reason_code: "DISCOVERY_REQUIRED",
      reason: "Formal service discovery.json is missing from control root.",
    };
  }
  try {
    const dst = lstatSync(discoveryPath);
    if (dst.isSymbolicLink() || !dst.isFile()) {
      return {
        allowed: false,
        code: "PROJECT_UNAVAILABLE",
        reason_code: "DISCOVERY_INVALID",
        reason: "Refusing symlinked or non-regular discovery.json in control root.",
      };
    }
    const disc = JSON.parse(readFileSync(resolveExistingPathPosixOrder(discoveryPath), "utf8")) as {
      instance_id?: unknown;
    };
    if (typeof disc.instance_id !== "string" || disc.instance_id.trim().length === 0) {
      return {
        allowed: false,
        code: "MAINTENANCE_ACTIVE",
        reason_code: "DISCOVERY_INVALID",
        reason: "Published discovery.json is missing a valid non-empty string instance_id.",
      };
    }
    if (disc.instance_id.trim() !== instanceId) {
      return {
        allowed: false,
        code: "MAINTENANCE_ACTIVE",
        reason_code: "SERVICE_INSTANCE_MISMATCH",
        reason: "Published discovery.json instance_id does not match active service-state.sqlite lease.",
      };
    }
  } catch {
    return {
      allowed: false,
      code: "PROJECT_UNAVAILABLE",
      reason_code: "DISCOVERY_UNREADABLE",
      reason: "Unable to verify control root discovery.json.",
    };
  }

  return { allowed: true, serviceInstanceId: instanceId, normalizedLease };
}

function validateServiceLifecycleBodyWithLease(
  rawBody: string,
  controlRoot: string,
): ServiceLifecycleStaticValidation {
  const staticVerdict = parseAndValidateServiceLifecycleStatic(rawBody, controlRoot);
  if (!staticVerdict.allowed || !staticVerdict.normalizedLease) {
    return staticVerdict;
  }
  const obs = inspectProcessBirth(staticVerdict.normalizedLease.pid, controlRoot);
  if (
    obs.absent ||
    obs.unverified ||
    !obs.identity ||
    !isKernelPrecisionProcessIdentity(obs.identity) ||
    !matchesPersistedProcessIdentity(obs.identity, staticVerdict.normalizedLease)
  ) {
    return {
      allowed: false,
      code: "MAINTENANCE_ACTIVE",
      reason_code: "SERVICE_LEASE_INVALID",
      reason: "Formal service lifecycle lease owner is absent, unverified, or mismatched (PID reused).",
    };
  }
  return staticVerdict;
}

function validateServiceLifecycleBody(
  rawBody: string,
  controlRoot: string,
): FormalServiceWriteGateResult {
  const res = validateServiceLifecycleBodyWithLease(rawBody, controlRoot);
  if (!res.allowed) {
    return {
      allowed: false,
      ...(res.code !== undefined ? { code: res.code } : {}),
      ...(res.reason_code !== undefined ? { reason_code: res.reason_code } : {}),
      ...(res.reason !== undefined ? { reason: res.reason } : {}),
    };
  }
  return {
    allowed: true,
    ...(res.serviceInstanceId !== undefined ? { serviceInstanceId: res.serviceInstanceId } : {}),
  };
}

const CONTENDED_LOCK_REVERIFY_MS = 10;
const MAX_FENCE_OBSERVATION_AGE_MS = 250;
const MAX_FENCE_ACQUIRE_ATTEMPTS = 4;

/** Zero-subprocess in-process kernel lease verification safe for execution inside `BEGIN IMMEDIATE`
 * (both Phase 2 and reentrant write-fence calls). On macOS/Linux, invokes the already-loaded
 * in-process kernel inspector (`proc_pidinfo` / `/proc/<pid>/stat`, ~3 us, zero subprocesses) to
 * reject exited, unreaped zombie (`Z` / `SZOMB`), and reused-PID owners fail-closed without ever
 * downgrading silently to zombie-blind `process.kill(pid, 0)`. */
function verifyLeaseLiveInsideLockNoSubprocess(
  lease: PersistedProcessIdentity,
):
  | { readonly ok: true }
  | { readonly ok: false; readonly retry: boolean; readonly reason: string } {
  const inProc = inspectProcessBirthInProcessSync(lease.pid);
  if (inProc !== null) {
    if (
      inProc.absent ||
      inProc.unverified ||
      !inProc.identity ||
      !isKernelPrecisionProcessIdentity(inProc.identity) ||
      !matchesPersistedProcessIdentity(inProc.identity, lease)
    ) {
      return {
        ok: false,
        retry: false,
        reason:
          "Formal service lifecycle lease owner exited, entered zombie state, or mismatched (PID reused) before write fence executed.",
      };
    }
    return { ok: true };
  }
  if (process.platform === "darwin" || process.platform === "linux") {
    return {
      ok: false,
      retry: false,
      reason:
        "In-process kernel lease verification is unavailable; refusing zombie-blind write fence admission.",
    };
  }
  const pidState = probePidAliveNoSubprocess(lease.pid);
  if (pidState === "dead") {
    return {
      ok: false,
      retry: false,
      reason: "Formal service lifecycle lease owner exited before write fence acquired.",
    };
  }
  if (pidState === "eperm") {
    return {
      ok: false,
      retry: true,
      reason: "Formal service lifecycle lease PID returned EPERM inside write fence.",
    };
  }
  return { ok: true };
}
function probePidAliveNoSubprocess(pid: number): "alive" | "dead" | "eperm" {
  if (!Number.isSafeInteger(pid) || pid <= 1) return "dead";
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ESRCH") return "dead";
    if (code === "EPERM") return "eperm";
    return "dead";
  }
}

/** Subprocess-free restore maintenance lock presence check safe for execution inside `BEGIN IMMEDIATE`. */
function checkRestoreMaintenanceLockPresenceSync(
  controlRoot: string,
  projectRoot: string,
):
  | { readonly state: "clear" }
  | { readonly state: "symlink"; readonly reason: string }
  | { readonly state: "present"; readonly lockPath: string }
  | { readonly state: "error"; readonly reason: string } {
  const candidates = new Set<string>();
  try {
    if (existsSync(controlRoot)) {
      candidates.add(join(resolveExistingPathPosixOrder(controlRoot), RESTORE_MAINTENANCE_LOCK_FILENAME));
    }
    if (projectRoot && existsSync(projectRoot)) {
      candidates.add(join(resolveExistingPathPosixOrder(projectRoot), PROJECT_RESTORE_LOCK_FILENAME));
    }
  } catch (err) {
    return {
      state: "error",
      reason: err instanceof Error ? err.message : "Unable to inspect restore maintenance lock directory.",
    };
  }
  for (const lockPath of candidates) {
    try {
      const st = lstatSync(lockPath);
      if (st.isSymbolicLink()) {
        return { state: "symlink", reason: "restore_maintenance_lock_symlink_rejected" };
      }
      return { state: "present", lockPath };
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
        continue;
      }
      return {
        state: "error",
        reason: err instanceof Error ? err.message : "Unable to stat restore maintenance lock file.",
      };
    }
  }
  return { state: "clear" };
}

/** Read-only probe checking whether a formal service currently holds a running lifecycle state in `controlRoot`. */
export function isFormalServiceRunningReadOnly(controlRoot: string | null | undefined): boolean {
  if (!controlRoot) return false;
  const svcStatePath = join(controlRoot, "service-state.sqlite");
  if (!existsSync(svcStatePath)) return false;
  let svcDb: Database.Database | null = null;
  try {
    const st = lstatSync(svcStatePath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    svcDb = openCompatSqlite(resolveExistingPathPosixOrder(svcStatePath), { readonly: true, busyTimeoutMs: 100 });
    const row = svcDb
      .prepare("SELECT body FROM service_state WHERE id=1")
      .get() as { body?: unknown } | undefined;
    if (!row || typeof row.body !== "string") return false;
    return validateServiceLifecycleBody(row.body, controlRoot).allowed;
  } catch {
    return false;
  } finally {
    if (svcDb !== null) {
      try {
        svcDb.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
}

/** Inspect formal service control-plane write gates (restore maintenance lock + mandatory `service-state.sqlite` + live lease).
 * Strictly fail-closed: missing `service-state.sqlite`, missing/dead lease, stopped/draining phase, or active restore lock all deny writes. */
export function inspectFormalServiceWriteGate(
  controlRoot: string | null,
  projectRoot: string,
): FormalServiceWriteGateResult {
  try {
    assertNoLiveRestoreMaintenanceLock(controlRoot, projectRoot);
  } catch (err) {
    if (err instanceof ProtocolError) {
      const code =
        err.code === "FORBIDDEN" || err.code === "PROJECT_UNAVAILABLE"
          ? err.code
          : "MAINTENANCE_ACTIVE";
      return { allowed: false, code, reason_code: err.reason_code ?? "RESTORE_MAINTENANCE_ACTIVE", reason: err.message };
    }
    return {
      allowed: false,
      code: "MAINTENANCE_ACTIVE",
      reason_code: "RESTORE_MAINTENANCE_ACTIVE",
      reason: err instanceof Error ? err.message : "Restore maintenance lock check failed.",
    };
  }

  if (controlRoot === null) {
    return {
      allowed: false,
      code: "PROJECT_UNAVAILABLE",
      reason_code: "CONTROL_DB_REQUIRED",
      reason: "Formal control root is required for mutating MCP operations.",
    };
  }

  const svcStatePath = join(controlRoot, "service-state.sqlite");
  if (!existsSync(svcStatePath)) {
    return {
      allowed: false,
      code: "MAINTENANCE_ACTIVE",
      reason_code: "SERVICE_STATE_REQUIRED",
      reason: "Formal service lifecycle store (service-state.sqlite) is missing; mutating MCP operations require an active formal service.",
    };
  }

  let svcDb: Database.Database | null = null;
  try {
    const st = lstatSync(svcStatePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return {
        allowed: false,
        code: "PROJECT_UNAVAILABLE",
        reason_code: "SERVICE_STATE_INVALID",
        reason: "Refusing symlinked or non-regular service-state.sqlite.",
      };
    }
    svcDb = openCompatSqlite(resolveExistingPathPosixOrder(svcStatePath), { readonly: true, busyTimeoutMs: 150 });
    const row = svcDb
      .prepare("SELECT body FROM service_state WHERE id=1")
      .get() as { body?: unknown } | undefined;
    if (!row || typeof row.body !== "string") {
      return {
        allowed: false,
        code: "MAINTENANCE_ACTIVE",
        reason_code: "SERVICE_STATE_MISSING",
        reason: "Formal service lifecycle state row is missing; mutating MCP operations are blocked.",
      };
    }
    return validateServiceLifecycleBody(row.body, controlRoot);
  } catch (err) {
    return {
      allowed: false,
      code: "MAINTENANCE_ACTIVE",
      reason_code: "SERVICE_STATE_UNAVAILABLE",
      reason: `Unable to verify formal service lifecycle state: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (svcDb !== null) {
      try {
        svcDb.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
}

export type FormalWriteFenceOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly code: "MAINTENANCE_ACTIVE" | "FORBIDDEN" | "PROJECT_UNAVAILABLE" | "CONFLICT";
      readonly reason_code: string;
      readonly reason: string;
    };

export interface FormalServiceWriteFenceOptions {
  /** Optional pre-flight daemon `instance_id` that MUST still own the running formal service
   * when committing later phases (e.g. post-cancel commits in `mf_recover`), rejecting restarts
   * under a different service instance fail-closed with `CONFLICT / SERVICE_INSTANCE_CHANGED`. */
  readonly expectedServiceInstanceId?: string;
}

/** Execute a mutating MCP operation strictly INSIDE the formal daemon's `service-state.sqlite` `BEGIN IMMEDIATE`
 * single-writer coordination fence using two-phase lock-free process observation:
 * - Phase 1 (OUTSIDE any write lock): verifies restore maintenance lock (reclaiming stale dead-owner locks if any)
 *   and observes the daemon lease PID via `inspectProcessBirth` (`attempt-supervisor --inspect` / `ps`).
 * - Phase 2 (INSIDE `BEGIN IMMEDIATE`, ZERO subprocesses): serializes directly with `changeLifecycle` / `stopService` /
 *   `drainInstallation`, re-verifies no restore lock file exists, re-reads `service_state` + `discovery.json`, and
 *   verifies that `instance_id` and every persisted `lease` identity field match Phase 1 verbatim. If a restore lock
 *   appeared or the persisted lease rotated mid-flight, Phase 2 releases `BEGIN IMMEDIATE` first and re-observes
 *   outside the lock (bounded retries, still enforcing `expectedServiceInstanceId`). */
export async function withFormalServiceWriteFence<T>(
  controlRoot: string,
  projectRoot: string,
  fn: (ctx: { readonly serviceInstanceId: string }) => Promise<T>,
  options?: FormalServiceWriteFenceOptions,
): Promise<FormalWriteFenceOutcome<T>> {
  const svcStatePath = join(controlRoot, "service-state.sqlite");
  if (!existsSync(svcStatePath)) {
    return {
      ok: false,
      code: "MAINTENANCE_ACTIVE",
      reason_code: "SERVICE_STATE_REQUIRED",
      reason: "Formal service lifecycle store (service-state.sqlite) is missing; mutating MCP operations require an active formal service.",
    };
  }

  let realSvcPath: string;
  try {
    const st = lstatSync(svcStatePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return {
        ok: false,
        code: "PROJECT_UNAVAILABLE",
        reason_code: "SERVICE_STATE_INVALID",
        reason: "Refusing symlinked or non-regular service-state.sqlite.",
      };
    }
    realSvcPath = resolveExistingPathPosixOrder(svcStatePath);
  } catch (err) {
    return {
      ok: false,
      code: "PROJECT_UNAVAILABLE",
      reason_code: "SERVICE_STATE_UNAVAILABLE",
      reason: `Cannot inspect service-state.sqlite: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const alreadyHeldInContext = isControlPlaneLockHeldInCurrentContext(realSvcPath);
  if (alreadyHeldInContext) {
    const lockPresence = checkRestoreMaintenanceLockPresenceSync(controlRoot, projectRoot);
    if (lockPresence.state === "symlink") {
      return {
        ok: false,
        code: "FORBIDDEN",
        reason_code: "restore_maintenance_lock_symlink_rejected",
        reason: lockPresence.reason,
      };
    }
    if (lockPresence.state !== "clear") {
      return {
        ok: false,
        code: "MAINTENANCE_ACTIVE",
        reason_code: "RESTORE_MAINTENANCE_ACTIVE",
        reason:
          lockPresence.state === "error"
            ? lockPresence.reason
            : "Restore maintenance lock is present while reentering write fence.",
      };
    }

    let svcDb: Database.Database | null = null;
    try {
      svcDb = openCompatSqlite(realSvcPath, { readonly: true, busyTimeoutMs: 1500 });
      const row = svcDb
        .prepare("SELECT body FROM service_state WHERE id=1")
        .get() as { body?: unknown } | undefined;
      if (!row || typeof row.body !== "string") {
        return {
          ok: false,
          code: "MAINTENANCE_ACTIVE",
          reason_code: "SERVICE_STATE_MISSING",
          reason: "Formal service lifecycle state row is missing; mutating MCP operations are blocked.",
        };
      }
      const liveVerdict = parseAndValidateServiceLifecycleStatic(row.body, controlRoot);
      if (!liveVerdict.allowed || !liveVerdict.serviceInstanceId || !liveVerdict.normalizedLease) {
        return {
          ok: false,
          code: liveVerdict.code ?? "MAINTENANCE_ACTIVE",
          reason_code: liveVerdict.reason_code ?? "SERVICE_NOT_RUNNING",
          reason: liveVerdict.reason ?? "Formal service is not running.",
        };
      }
      if (
        options?.expectedServiceInstanceId !== undefined &&
        liveVerdict.serviceInstanceId !== options.expectedServiceInstanceId
      ) {
        return {
          ok: false,
          code: "CONFLICT",
          reason_code: "SERVICE_INSTANCE_CHANGED",
          reason: `Formal service instance changed during fenced operation (expected "${options.expectedServiceInstanceId}", observed "${liveVerdict.serviceInstanceId}"); refusing stale commit.`,
        };
      }
      const verified = getVerifiedControlPlaneFenceInCurrentContext(realSvcPath);
      if (
        verified === null ||
        verified.serviceInstanceId !== liveVerdict.serviceInstanceId ||
        verified.leaseKey !== serializeNormalizedLeaseKey(liveVerdict.normalizedLease)
      ) {
        return {
          ok: false,
          code: "CONFLICT",
          reason_code: "SERVICE_LEASE_UNVERIFIED_IN_REENTRANT_LOCK",
          reason:
            "Formal service lease was not verified outside the active write lock or changed during reentrant execution.",
        };
      }
      const reentrantLive = verifyLeaseLiveInsideLockNoSubprocess(liveVerdict.normalizedLease);
      if (!reentrantLive.ok) {
        return {
          ok: false,
          code: "MAINTENANCE_ACTIVE",
          reason_code: "SERVICE_LEASE_INVALID",
          reason: reentrantLive.reason,
        };
      }
      const value = await fn({ serviceInstanceId: liveVerdict.serviceInstanceId });
      return { ok: true, value };
    } catch (err) {
      if (err instanceof ProtocolError) {
        throw err;
      }
      return {
        ok: false,
        code: "MAINTENANCE_ACTIVE",
        reason_code: "WRITE_FENCE_CONTENDED",
        reason: `Unable to verify formal service single-writer fence on service-state.sqlite: ${err instanceof Error ? err.message : String(err)}`,
      };
    } finally {
      if (svcDb !== null) {
        try {
          svcDb.close();
        } catch {
          // Ignore close errors.
        }
      }
    }
  }

  // Acquire in-process FIFO slot FIRST (without holding SQLite `BEGIN IMMEDIATE`!) so any queued
  // caller observes live daemon health via full native `inspectProcessBirth` ONLY AFTER winning its
  // FIFO turn — eliminating stale pre-queue liveness observations while keeping `BEGIN IMMEDIATE`
  // completely free during every external process inspection!
  return await withInProcessControlPlaneSlot(realSvcPath, async (): Promise<FormalWriteFenceOutcome<T>> => {
    type FenceRetryReason = "restore_lock_appeared" | "lease_changed" | "observation_stale" | "lease_reverify";
    let lastRetryReason: FenceRetryReason | null = null;

    for (let attempt = 0; attempt < MAX_FENCE_ACQUIRE_ATTEMPTS; attempt++) {
      // Phase 1 (STRICTLY OUTSIDE SQLite `BEGIN IMMEDIATE`): pre-warm attested in-process kernel
      // inspector, observe restore maintenance lock, and verify daemon lease PID!
      prepareInProcessProcessBirthInspector(controlRoot);
      try {
        assertNoLiveRestoreMaintenanceLock(controlRoot, projectRoot);
      } catch (err) {
        if (err instanceof ProtocolError) {
          return {
            ok: false,
            code:
              err.code === "FORBIDDEN" || err.code === "PROJECT_UNAVAILABLE"
                ? err.code
                : "MAINTENANCE_ACTIVE",
            reason_code: err.reason_code ?? "RESTORE_MAINTENANCE_ACTIVE",
            reason: err.message,
          };
        }
        return {
          ok: false,
          code: "MAINTENANCE_ACTIVE",
          reason_code: "RESTORE_MAINTENANCE_ACTIVE",
          reason: err instanceof Error ? err.message : "Restore maintenance lock active.",
        };
      }

      let preflight: ServiceLifecycleStaticValidation;
      let preflightDb: Database.Database | null = null;
      try {
        preflightDb = openCompatSqlite(realSvcPath, { readonly: true, busyTimeoutMs: 1500 });
        const row = preflightDb
          .prepare("SELECT body FROM service_state WHERE id=1")
          .get() as { body?: unknown } | undefined;
        if (!row || typeof row.body !== "string") {
          return {
            ok: false,
            code: "MAINTENANCE_ACTIVE",
            reason_code: "SERVICE_STATE_MISSING",
            reason: "Formal service lifecycle state row is missing; mutating MCP operations are blocked.",
          };
        }
        preflight = validateServiceLifecycleBodyWithLease(row.body, controlRoot);
      } catch (err) {
        return {
          ok: false,
          code: "MAINTENANCE_ACTIVE",
          reason_code: "SERVICE_STATE_UNAVAILABLE",
          reason: `Unable to verify formal service lifecycle state: ${err instanceof Error ? err.message : String(err)}`,
        };
      } finally {
        if (preflightDb !== null) {
          try {
            preflightDb.close();
          } catch {
            // Ignore close errors.
          }
        }
      }

      if (!preflight.allowed || !preflight.serviceInstanceId || !preflight.normalizedLease) {
        return {
          ok: false,
          code: preflight.code ?? "MAINTENANCE_ACTIVE",
          reason_code: preflight.reason_code ?? "SERVICE_NOT_RUNNING",
          reason: preflight.reason ?? "Formal service is not running.",
        };
      }
      if (
        options?.expectedServiceInstanceId !== undefined &&
        preflight.serviceInstanceId !== options.expectedServiceInstanceId
      ) {
        return {
          ok: false,
          code: "CONFLICT",
          reason_code: "SERVICE_INSTANCE_CHANGED",
          reason: `Formal service instance changed during fenced operation (expected "${options.expectedServiceInstanceId}", observed "${preflight.serviceInstanceId}"); refusing stale commit.`,
        };
      }
      const observedInstanceId = preflight.serviceInstanceId;
      const observedLease = preflight.normalizedLease;
      const observedAtMs = Date.now();

      // Phase 2 (INSIDE SQLite `BEGIN IMMEDIATE` — ZERO subprocesses!):
      type Phase2Step =
        | { readonly kind: "done"; readonly outcome: FormalWriteFenceOutcome<T> }
        | { readonly kind: "retry"; readonly reason: FenceRetryReason };

      let step: Phase2Step;
      let svcDb: Database.Database | null = null;
      let txOpen = false;
      try {
        svcDb = openCompatSqlite(realSvcPath, {
          readonly: false,
          busyTimeoutMs: 1500,
        });
        const preBeginMs = Date.now();
        svcDb.exec("BEGIN IMMEDIATE");
        txOpen = true;
        const postBeginMs = Date.now();
        const beginWaitMs = postBeginMs - preBeginMs;
        const observationAgeMs = postBeginMs - observedAtMs;

        const lockPresence = checkRestoreMaintenanceLockPresenceSync(controlRoot, projectRoot);
        if (lockPresence.state === "symlink") {
          step = {
            kind: "done",
            outcome: {
              ok: false,
              code: "FORBIDDEN",
              reason_code: "restore_maintenance_lock_symlink_rejected",
              reason: lockPresence.reason,
            },
          };
        } else if (lockPresence.state === "error") {
          step = {
            kind: "done",
            outcome: {
              ok: false,
              code: "MAINTENANCE_ACTIVE",
              reason_code: "RESTORE_MAINTENANCE_ACTIVE",
              reason: lockPresence.reason,
            },
          };
        } else if (lockPresence.state === "present") {
          step = { kind: "retry", reason: "restore_lock_appeared" };
        } else {
          const row = svcDb
            .prepare("SELECT body FROM service_state WHERE id=1")
            .get() as { body?: unknown } | undefined;
          if (!row || typeof row.body !== "string") {
            step = {
              kind: "done",
              outcome: {
                ok: false,
                code: "MAINTENANCE_ACTIVE",
                reason_code: "SERVICE_STATE_MISSING",
                reason: "Formal service lifecycle state row is missing; mutating MCP operations are blocked.",
              },
            };
          } else {
            const liveVerdict = parseAndValidateServiceLifecycleStatic(row.body, controlRoot);
            if (!liveVerdict.allowed || !liveVerdict.serviceInstanceId || !liveVerdict.normalizedLease) {
              step = {
                kind: "done",
                outcome: {
                  ok: false,
                  code: liveVerdict.code ?? "MAINTENANCE_ACTIVE",
                  reason_code: liveVerdict.reason_code ?? "SERVICE_NOT_RUNNING",
                  reason: liveVerdict.reason ?? "Formal service is not running.",
                },
              };
            } else if (
              options?.expectedServiceInstanceId !== undefined &&
              liveVerdict.serviceInstanceId !== options.expectedServiceInstanceId
            ) {
              step = {
                kind: "done",
                outcome: {
                  ok: false,
                  code: "CONFLICT",
                  reason_code: "SERVICE_INSTANCE_CHANGED",
                  reason: `Formal service instance changed during fenced operation (expected "${options.expectedServiceInstanceId}", observed "${liveVerdict.serviceInstanceId}"); refusing stale commit.`,
                },
              };
            } else if (
              liveVerdict.serviceInstanceId !== observedInstanceId ||
              !sameNormalizedLease(liveVerdict.normalizedLease, observedLease)
            ) {
              step = { kind: "retry", reason: "lease_changed" };
            } else {
              const liveCheck = verifyLeaseLiveInsideLockNoSubprocess(liveVerdict.normalizedLease);
              if (!liveCheck.ok) {
                if (liveCheck.retry) {
                  step = { kind: "retry", reason: "lease_reverify" };
                } else {
                  step = {
                    kind: "done",
                    outcome: {
                      ok: false,
                      code: "MAINTENANCE_ACTIVE",
                      reason_code: "SERVICE_LEASE_INVALID",
                      reason: liveCheck.reason,
                    },
                  };
                }
              } else if (
                beginWaitMs >= CONTENDED_LOCK_REVERIFY_MS ||
                observationAgeMs >= MAX_FENCE_OBSERVATION_AGE_MS
              ) {
                // Cross-process SQLite `BEGIN IMMEDIATE` contention or long delay elapsed since
                // Phase 1 observed external state: release `BEGIN IMMEDIATE` FIRST and re-run
                // full Phase 1 verification outside the lock!
                step = { kind: "retry", reason: "observation_stale" };
              } else {
                const value = await runWithMarkedControlPlaneLock(
                  realSvcPath,
                  () => fn({ serviceInstanceId: liveVerdict.serviceInstanceId! }),
                  {
                    verifiedFence: {
                      serviceInstanceId: liveVerdict.serviceInstanceId,
                      leaseKey: serializeNormalizedLeaseKey(liveVerdict.normalizedLease),
                    },
                  },
                );
                step = { kind: "done", outcome: { ok: true, value } };
              }
            }
          }
        }
      } catch (err) {
        if (err instanceof ProtocolError) {
          throw err;
        }
        step = {
          kind: "done",
          outcome: {
            ok: false,
            code: "MAINTENANCE_ACTIVE",
            reason_code: "WRITE_FENCE_CONTENDED",
            reason: `Unable to acquire formal service single-writer fence on service-state.sqlite: ${err instanceof Error ? err.message : String(err)}`,
          },
        };
      } finally {
        if (svcDb !== null) {
          if (txOpen) {
            try {
              svcDb.exec("ROLLBACK");
            } catch {
              // Ignore rollback errors on closed/busy handle.
            }
          }
          try {
            svcDb.close();
          } catch {
            // Ignore close errors.
          }
        }
      }

      if (step.kind === "done") {
        return step.outcome;
      }
      lastRetryReason = step.reason;
    }

    if (lastRetryReason === "restore_lock_appeared") {
      return {
        ok: false,
        code: "MAINTENANCE_ACTIVE",
        reason_code: "RESTORE_MAINTENANCE_ACTIVE",
        reason: "Restore maintenance lock appeared concurrently while acquiring formal service write fence.",
      };
    }
    if (lastRetryReason === "observation_stale" || lastRetryReason === "lease_reverify") {
      return {
        ok: false,
        code: "MAINTENANCE_ACTIVE",
        reason_code: "SERVICE_LEASE_UNVERIFIED_UNDER_CONTENTION",
        reason:
          "Formal service lease could not be freshly verified before acquiring write fence under contention; retry operation.",
      };
    }
    return {
      ok: false,
      code: "CONFLICT",
      reason_code: "SERVICE_LEASE_CHANGED",
      reason: "Formal service lifecycle lease changed concurrently while acquiring write fence; retry operation.",
    };
  });
}

/** Execute a mutating MCP tool inside the manual-mode write fence (`<MF_HOME>/manual/<namespace>/write.sqlite`
 * `BEGIN IMMEDIATE` + in-process FIFO + restore maintenance lock + manual `control.sqlite` maintenance gate).
 * Never requires or creates `service-state.sqlite` and never touches formal `user-data/control`. */
export async function withManualWriteFence<T>(
  manualControlRoot: string,
  projectRoot: string,
  fn: () => Promise<T> | T,
): Promise<FormalWriteFenceOutcome<T>> {
  let realControlRoot: string;
  try {
    const dirSt = lstatSync(manualControlRoot);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
      return {
        ok: false,
        code: "PROJECT_UNAVAILABLE",
        reason_code: "MANUAL_CONTROL_UNAVAILABLE",
        reason: "Manual control directory is missing, non-directory, or symlink.",
      };
    }
    realControlRoot = resolveExistingPathPosixOrder(manualControlRoot);
  } catch {
    return {
      ok: false,
      code: "PROJECT_UNAVAILABLE",
      reason_code: "MANUAL_CONTROL_UNAVAILABLE",
      reason: "Manual control directory could not be resolved.",
    };
  }

  // Phase 1 (outside SQLite write lock): verify no active restore maintenance lock.
  try {
    assertNoLiveRestoreMaintenanceLock(realControlRoot, projectRoot);
  } catch (err) {
    if (err instanceof ProtocolError) {
      return {
        ok: false,
        code: err.code === "FORBIDDEN" ? "FORBIDDEN" : "MAINTENANCE_ACTIVE",
        reason_code: err.reason_code ?? "RESTORE_MAINTENANCE_ACTIVE",
        reason: err.message,
      };
    }
    return {
      ok: false,
      code: "MAINTENANCE_ACTIVE",
      reason_code: "RESTORE_MAINTENANCE_ACTIVE",
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  const lockDbPath = join(realControlRoot, "write.sqlite");
  return await withInProcessControlPlaneSlot(lockDbPath, async (): Promise<FormalWriteFenceOutcome<T>> => {
    let lockDb: Database.Database | null = null;
    let txOpen = false;
    try {
      ensurePrivateSqliteFile(lockDbPath);
      lockDb = openCompatSqlite(lockDbPath, { readonly: false, busyTimeoutMs: 2500 });
      lockDb.exec("PRAGMA busy_timeout = 2500;");
      const curMode = lockDb.prepare("PRAGMA journal_mode").get() as { readonly journal_mode?: string } | undefined;
      if (curMode?.journal_mode?.toLowerCase() !== "wal") {
        lockDb.exec("PRAGMA journal_mode = WAL;");
      }
      lockDb.exec("PRAGMA synchronous = FULL;");
      const hasMeta = Boolean(
        lockDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='manual_write_fence'").get(),
      );
      if (!hasMeta) {
        atomic(lockDb, () => {
          lockDb!.exec(
            "CREATE TABLE IF NOT EXISTS manual_write_fence(singleton INTEGER PRIMARY KEY CHECK(singleton=1), updated_at TEXT NOT NULL) STRICT;",
          );
        });
      }

      lockDb.exec("BEGIN IMMEDIATE");
      txOpen = true;

      const lockPresence = checkRestoreMaintenanceLockPresenceSync(realControlRoot, projectRoot);
      if (lockPresence.state === "symlink") {
        lockDb.exec("ROLLBACK");
        txOpen = false;
        return {
          ok: false,
          code: "FORBIDDEN",
          reason_code: "restore_maintenance_lock_symlink_rejected",
          reason: lockPresence.reason,
        };
      }
      if (lockPresence.state === "present") {
        lockDb.exec("ROLLBACK");
        txOpen = false;
        return {
          ok: false,
          code: "MAINTENANCE_ACTIVE",
          reason_code: "RESTORE_MAINTENANCE_ACTIVE",
          reason: `Restore maintenance lock appeared at ${lockPresence.lockPath}.`,
        };
      }
      if (lockPresence.state === "error") {
        lockDb.exec("ROLLBACK");
        txOpen = false;
        return {
          ok: false,
          code: "MAINTENANCE_ACTIVE",
          reason_code: "RESTORE_MAINTENANCE_ACTIVE",
          reason: lockPresence.reason,
        };
      }

      lockDb
        .prepare(
          "INSERT INTO manual_write_fence(singleton, updated_at) VALUES(1, ?) ON CONFLICT(singleton) DO UPDATE SET updated_at=excluded.updated_at",
        )
        .run(new Date().toISOString());

      const value = await runWithMarkedControlPlaneLock(lockDbPath, async () => await fn());
      lockDb.exec("COMMIT");
      txOpen = false;
      return { ok: true, value };
    } catch (err) {
      if (lockDb !== null && txOpen) {
        try {
          lockDb.exec("ROLLBACK");
        } catch {
          // Ignore rollback errors.
        }
        txOpen = false;
      }
      if (err instanceof ProtocolError) {
        return {
          ok: false,
          code:
            err.code === "FORBIDDEN" ||
            err.code === "CONFLICT" ||
            err.code === "PROJECT_UNAVAILABLE"
              ? err.code
              : "MAINTENANCE_ACTIVE",
          reason_code: err.reason_code ?? "MANUAL_WRITE_FENCE_ERROR",
          reason: err.message,
        };
      }
      return {
        ok: false,
        code: "PROJECT_UNAVAILABLE",
        reason_code: "MANUAL_WRITE_LOCK_CONTENDED",
        reason: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (lockDb !== null) {
        if (txOpen) {
          try {
            lockDb.exec("ROLLBACK");
          } catch {
            // Ignore rollback errors.
          }
        }
        try {
          lockDb.close();
        } catch {
          // Ignore close errors.
        }
      }
    }
  });
}

function parsePlan(frozenBody: string): StoredAutonomousPlanBody | null {
  try {
    const parsed = JSON.parse(frozenBody) as Partial<StoredAutonomousPlanBody>;
    if (parsed && typeof parsed.milestone_id === "string" && Array.isArray(parsed.cards)) {
      return parsed as StoredAutonomousPlanBody;
    }
  } catch {
    // Non-autonomous or unparseable run body.
  }
  return null;
}

/** Evaluate project authorization on an already-open project SQLite handle.
 * Precedence:
 * 1) Explicit `host_workspace_grants` singleton row (if present) is authoritative.
 * 2) For manual projects (`options.requireExplicitGrant === true` or `project_mode.mode === 'manual'`),
 *    NEVER fall back to `runs.frozen_body.approved_by_actor_ref` — missing grant => `blank`.
 * 3) For legacy formal projects only, fall back to latest run's `frozen_body.approved_by_actor_ref`.
 * 4) No grant & no matching run => `blank`. */
export function evaluateFormalProjectAuthorizationOnDb(
  db: Database.Database,
  projectId: string,
  authenticatedPrincipal: string,
  options?: { readonly requireExplicitGrant?: boolean },
): WorkspaceAuthorizationStatus {
  let requireExplicitGrant = options?.requireExplicitGrant === true;
  if (!requireExplicitGrant && tableExists(db, "project_mode")) {
    const modeRow = db
      .prepare("SELECT mode FROM project_mode WHERE singleton=1 LIMIT 1")
      .get() as { readonly mode?: unknown } | undefined;
    if (modeRow && modeRow.mode === "manual") {
      requireExplicitGrant = true;
    }
  }

  if (tableExists(db, "host_workspace_grants")) {
    const grant = db
      .prepare("SELECT principal, status FROM host_workspace_grants WHERE singleton=1 LIMIT 1")
      .get() as { readonly principal?: unknown; readonly status?: unknown } | undefined;
    if (grant) {
      if (grant.principal !== authenticatedPrincipal) {
        return "principal_mismatch";
      }
      if (grant.status === "active") {
        return "ok";
      }
      return "revoked";
    }
  }

  if (requireExplicitGrant) {
    return "blank";
  }

  const latestRun = tableExists(db, "runs")
    ? (db
        .prepare(
          "SELECT frozen_body FROM runs WHERE project_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1",
        )
        .get(projectId) as { readonly frozen_body?: unknown } | undefined)
    : undefined;
  const plan =
    latestRun && typeof latestRun.frozen_body === "string"
      ? parsePlan(latestRun.frozen_body)
      : null;

  if (
    plan &&
    typeof plan.approved_by_actor_ref === "string" &&
    plan.approved_by_actor_ref.length > 0
  ) {
    return plan.approved_by_actor_ref === authenticatedPrincipal
      ? "ok"
      : "principal_mismatch";
  }

  return "blank";
}

const MAX_ZERO_WRITE_SQLITE_BYTES = 256 * 1024 * 1024;

type BoundedFileRead =
  | { readonly ok: true; readonly buf: Buffer }
  | { readonly ok: false; readonly missing: boolean };

function readRegularFileNoFollowBounded(filePath: string, maxBytes: number): BoundedFileRead {
  try {
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > maxBytes) {
      return { ok: false, missing: false };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return { ok: false, missing: code === "ENOENT" };
  }
  const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let fd = -1;
  try {
    fd = openSync(filePath, openFlags);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) {
      return { ok: false, missing: false };
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const scratch = Buffer.allocUnsafe(65_536);
    for (;;) {
      const n = readSync(fd, scratch, 0, scratch.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        return { ok: false, missing: false };
      }
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    return { ok: true, buf: chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return { ok: false, missing: code === "ENOENT" };
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function openZeroWriteReadOnlySqliteCopy(
  dbPath: string,
): { readonly db: Database.Database; readonly cleanup: () => void } | null {
  const mainRead = readRegularFileNoFollowBounded(dbPath, MAX_ZERO_WRITE_SQLITE_BYTES);
  if (!mainRead.ok) {
    return null;
  }
  const walRead = readRegularFileNoFollowBounded(`${dbPath}-wal`, MAX_ZERO_WRITE_SQLITE_BYTES);
  if (!walRead.ok && !walRead.missing) {
    return null;
  }
  const tmpDir = mkdtempSync(join(tmpdir(), "mf-ro-db-"));
  const cleanup = (): void => {
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of ephemeral read-only snapshot directory.
    }
  };
  try {
    if (process.platform !== "win32") {
      try {
        chmodSync(tmpDir, 0o700);
      } catch {
        // Best-effort permission tightening.
      }
    }
    const copyDbPath = join(tmpDir, "state.sqlite");
    writeFileSync(copyDbPath, mainRead.buf, { mode: 0o600 });
    if (walRead.ok && walRead.buf.length > 0) {
      writeFileSync(`${copyDbPath}-wal`, walRead.buf, { mode: 0o600 });
    }
    // Always open the private ephemeral copy in tmpDir with readonly:false so SQLite can cleanly
    // initialize -shm / replay -wal for WAL-mode databases without ever touching the workspace dir;
    // then immediately lock queries read-only via PRAGMA query_only = ON.
    const db = openCompatSqlite(copyDbPath, { readonly: false });
    db.exec("PRAGMA query_only = ON;");
    return { db, cleanup };
  } catch {
    cleanup();
    return null;
  }
}

export interface WorkspacePrincipalInspection {
  readonly status: "blank" | "active" | "revoked" | "unavailable";
  readonly principal: string | null;
  readonly source?: "grant" | "plan" | "standalone_console_plan" | "none";
  readonly isStandaloneConsoleDb?: boolean;
}

const NON_PLAN_RUN_KINDS = new Set<string>([
  "cli_qualification_v1",
  "agy_cli_qualification_v1",
  "agy_cli_reviewer_diagnostic_v1",
]);

function isStandaloneConsoleDeliverySchema(db: Database.Database): boolean {
  return (
    tableExists(db, "runs") &&
    tableExists(db, "run_identities") &&
    tableExists(db, "definition_revisions") &&
    tableExists(db, "promotions")
  );
}

/** Strictly read-only, zero-side-effects inspection of an existing workspace's bound principal
 * (from `host_workspace_grants` or latest `autonomous_delivery_plan_v1` run `approved_by_actor_ref`).
 * Recognizes both full foundation (`project_meta`) stores and standalone console (`serve --workspace`)
 * delivery-schema stores, while always validating `runs` integrity even when a grant exists.
 * Never creates or writes any file in the workspace directory, including `-wal` or `-shm`. */
export function inspectWorkspacePrincipalReadOnly(workspaceDir: string): WorkspacePrincipalInspection {
  let realWs: string;
  try {
    realWs = resolveExistingPathPosixOrder(workspaceDir);
  } catch {
    return { status: "unavailable", principal: null };
  }

  const mfDir = join(realWs, ".milestone-flow");
  try {
    const dirStat = lstatSync(mfDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { status: "unavailable", principal: null };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      return { status: "blank", principal: null };
    }
    return { status: "unavailable", principal: null };
  }

  const dbPath = join(mfDir, "state.sqlite");
  try {
    const fileStat = lstatSync(dbPath);
    if (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.size === 0) {
      return { status: "unavailable", principal: null };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      return { status: "blank", principal: null };
    }
    return { status: "unavailable", principal: null };
  }

  let realDbPath: string;
  try {
    realDbPath = resolveExistingPathPosixOrder(dbPath);
  } catch {
    return { status: "unavailable", principal: null };
  }

  const snap = openZeroWriteReadOnlySqliteCopy(realDbPath);
  if (snap === null) {
    return { status: "unavailable", principal: null };
  }
  const { db, cleanup } = snap;
  try {
    const hasProjectMeta = tableExists(db, "project_meta");
    let projectId: string | null = null;
    if (hasProjectMeta) {
      const meta = db
        .prepare("SELECT project_id FROM project_meta WHERE singleton=1")
        .get() as { readonly project_id?: unknown } | undefined;
      if (!meta || typeof meta.project_id !== "string" || meta.project_id.length === 0) {
        return { status: "unavailable", principal: null };
      }
      projectId = meta.project_id;
    } else if (!isStandaloneConsoleDeliverySchema(db)) {
      return { status: "unavailable", principal: null };
    }

    let grantResult: WorkspacePrincipalInspection | null = null;
    if (tableExists(db, "host_workspace_grants")) {
      const grant = db
        .prepare("SELECT principal, status FROM host_workspace_grants WHERE singleton=1 LIMIT 1")
        .get() as { readonly principal?: unknown; readonly status?: unknown } | undefined;
      if (grant) {
        if (
          !isValidPrincipal(grant.principal) ||
          (grant.status !== "active" && grant.status !== "revoked")
        ) {
          return { status: "unavailable", principal: null };
        }
        grantResult = {
          status: grant.status === "active" ? "active" : "revoked",
          principal: grant.principal,
        };
      }
    }

    let latestPlanPrincipal: string | null = null;
    if (tableExists(db, "runs")) {
      const runRows = db
        .prepare("SELECT project_id, frozen_body FROM runs ORDER BY created_at DESC, rowid DESC")
        .all() as ReadonlyArray<{ readonly project_id?: unknown; readonly frozen_body?: unknown }>;
      for (let i = 0; i < runRows.length; i += 1) {
        const row = runRows[i]!;
        if (projectId !== null && row.project_id !== projectId) {
          return { status: "unavailable", principal: null };
        }
        if (typeof row.frozen_body !== "string") {
          return { status: "unavailable", principal: null };
        }
        let parsedBody: unknown;
        try {
          parsedBody = JSON.parse(row.frozen_body);
        } catch {
          return { status: "unavailable", principal: null };
        }
        if (typeof parsedBody !== "object" || parsedBody === null || Array.isArray(parsedBody)) {
          return { status: "unavailable", principal: null };
        }
        const kind = (parsedBody as { readonly kind?: unknown }).kind;
        if (typeof kind === "string" && NON_PLAN_RUN_KINDS.has(kind)) {
          continue;
        }
        if (kind !== "autonomous_delivery_plan_v1") {
          return { status: "unavailable", principal: null };
        }
        const plan = parsePlan(row.frozen_body);
        if (plan === null || !isValidPrincipal(plan.approved_by_actor_ref)) {
          return { status: "unavailable", principal: null };
        }
        if (latestPlanPrincipal === null) {
          latestPlanPrincipal = plan.approved_by_actor_ref;
        }
      }
    }

    if (grantResult !== null) {
      return {
        ...grantResult,
        source: "grant",
        isStandaloneConsoleDb: !hasProjectMeta,
      };
    }
    if (latestPlanPrincipal !== null) {
      return {
        status: "active",
        principal: latestPlanPrincipal,
        source: hasProjectMeta ? "plan" : "standalone_console_plan",
        isStandaloneConsoleDb: !hasProjectMeta,
      };
    }
    return {
      status: "blank",
      principal: null,
      source: "none",
      isStandaloneConsoleDb: !hasProjectMeta,
    };
  } catch {
    return { status: "unavailable", principal: null };
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close errors.
    }
    cleanup();
  }
}

export function inspectWorkspaceRuntimeReadOnly(
  workspaceDir: string,
  authenticatedPrincipal: string,
  options?: { readonly requireExplicitGrant?: boolean; readonly zeroSideEffects?: boolean },
): WorkspaceRuntimeInspection {
  const empty = (authorization: WorkspaceAuthorizationStatus): WorkspaceRuntimeInspection => ({
    authorization,
    projectId: null,
    activeRun: null,
    cardsSummary: [],
    remainingBudgetUnits: null,
    remainingOverheadUnits: null,
    unresolvedFenceCount: 0,
    pendingDecisionCount: 0,
  });

  const storageCfg = currentMilestoneFlowStorageConfig();
  if (trustedStorageRoot(storageCfg, workspaceDir) === null) {
    return empty("unavailable");
  }

  const dbPath = resolveProjectSqlitePath(workspaceDir);
  if (dbPath === null) {
    return empty("blank");
  }

  let db: Database.Database | null = null;
  let cleanupSnapshot: (() => void) | null = null;
  try {
    if (options?.zeroSideEffects === true) {
      const snap = openZeroWriteReadOnlySqliteCopy(dbPath);
      if (snap === null) {
        return empty("unavailable");
      }
      db = snap.db;
      cleanupSnapshot = snap.cleanup;
    } else {
      db = openCompatSqlite(dbPath, { readonly: true });
    }
    if (!tableExists(db, "project_meta")) {
      return empty("blank");
    }
    const meta = db
      .prepare("SELECT project_id FROM project_meta WHERE singleton=1")
      .get() as { project_id: string } | undefined;
    if (!meta || typeof meta.project_id !== "string") {
      return empty("blank");
    }

    const latestRun = tableExists(db, "runs")
      ? (db
          .prepare(
            "SELECT run_id, intent, wait_reason, frozen_body FROM runs WHERE project_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1",
          )
          .get(meta.project_id) as
          | { run_id: string; intent: string; wait_reason: string | null; frozen_body: string }
          | undefined)
      : undefined;

    const plan = latestRun ? parsePlan(latestRun.frozen_body) : null;

    // Authorization check order (shared with formal write-fence lock-internal re-verification):
    // 1) Explicit `host_workspace_grants` table (if present) is authoritative.
    // 2) Otherwise derive from latest run's `approved_by_actor_ref` if present.
    // 3) No grant & no run => blank (not authorized).
    const authStatus = evaluateFormalProjectAuthorizationOnDb(
      db,
      meta.project_id,
      authenticatedPrincipal,
      options,
    );

    if (authStatus !== "ok") {
      return {
        authorization: authStatus,
        projectId: meta.project_id,
        activeRun: latestRun
          ? {
              runId: latestRun.run_id,
              milestoneId: plan?.milestone_id ?? null,
              intent: latestRun.intent,
              waitReason: latestRun.wait_reason,
              approvedBy: plan?.approved_by_actor_ref ?? null,
            }
          : null,
        cardsSummary: [],
        remainingBudgetUnits: null,
        remainingOverheadUnits: null,
        unresolvedFenceCount: 0,
        pendingDecisionCount: 0,
      };
    }

    const steps =
      latestRun && tableExists(db, "steps")
        ? (db
            .prepare("SELECT node_id, lifecycle, active_attempt_id FROM steps WHERE run_id=? ORDER BY rowid ASC")
            .all(latestRun.run_id) as Array<{
            node_id: string;
            lifecycle: string;
            active_attempt_id: string | null;
          }>)
        : [];

    const cardsSummary = steps.map((s) => {
      const spec = plan?.cards.find((c) => c.step_id === s.node_id || c.card_id === s.node_id);
      return {
        cardId: spec?.card_id ?? s.node_id,
        stepId: s.node_id,
        lifecycle: s.lifecycle,
        activeAttemptId: s.active_attempt_id,
        allowedPaths: spec?.allowed_paths ?? [],
      };
    });

    let remainingBudgetUnits: number | null = plan?.budget_limit_units ?? null;
    let remainingOverheadUnits: number | null = plan?.overhead_budget_limit_units ?? null;
    if (latestRun && tableExists(db, "budget_reservations")) {
      const rows = db
        .prepare("SELECT class, status, COUNT(*) AS cnt FROM budget_reservations WHERE run_id=? GROUP BY class, status")
        .all(latestRun.run_id) as Array<{ class: string; status: string; cnt: number }>;
      let normalUsed = 0;
      let overheadUsed = 0;
      for (let i = 0; i < rows.length; i += 1) {
        const r = rows[i]!;
        if (r.status !== "held" && r.status !== "settled") continue;
        if (r.class === "overhead") overheadUsed += r.cnt;
        else normalUsed += r.cnt;
      }
      const budgetCap = plan?.budget_limit_units ?? null;
      const overheadCap = plan?.overhead_budget_limit_units ?? null;
      if (budgetCap !== null) {
        remainingBudgetUnits =
          overheadCap !== null
            ? Math.max(0, budgetCap - normalUsed)
            : Math.max(0, budgetCap - (normalUsed + overheadUsed));
      }
      if (overheadCap !== null) {
        remainingOverheadUnits = Math.max(0, overheadCap - overheadUsed);
      } else {
        remainingOverheadUnits = remainingBudgetUnits;
      }
    }

    let unresolvedFenceCount = 0;
    if (latestRun && tableExists(db, "external_effect_obligations")) {
      unresolvedFenceCount += (
        db
          .prepare("SELECT COUNT(*) AS cnt FROM external_effect_obligations WHERE run_id=? AND status='unresolved'")
          .get(latestRun.run_id) as { cnt: number }
      ).cnt;
    }
    if (latestRun && tableExists(db, "outbox")) {
      unresolvedFenceCount += (
        db
          .prepare("SELECT COUNT(*) AS cnt FROM outbox WHERE run_id=? AND delivery IN ('sending','unknown_delivery')")
          .get(latestRun.run_id) as { cnt: number }
      ).cnt;
    }

    let pendingDecisionCount = 0;
    try {
      const overview = buildProjectOverview({
        project_db: db,
        project_id: meta.project_id,
      });
      pendingDecisionCount = overview.pending_decisions.length;
    } catch {
      pendingDecisionCount = 0;
    }

    return {
      authorization: "ok",
      projectId: meta.project_id,
      activeRun: latestRun
        ? {
            runId: latestRun.run_id,
            milestoneId: plan?.milestone_id ?? null,
            intent: latestRun.intent,
            waitReason: latestRun.wait_reason,
            approvedBy: plan?.approved_by_actor_ref ?? null,
          }
        : null,
      cardsSummary,
      remainingBudgetUnits,
      remainingOverheadUnits,
      unresolvedFenceCount,
      pendingDecisionCount,
    };
  } catch {
    return empty("unavailable");
  } finally {
    if (db !== null) {
      try {
        db.close();
      } catch {
        // Ignore close errors.
      }
    }
    if (cleanupSnapshot !== null) {
      cleanupSnapshot();
    }
  }
}

export function clampContextBudget(rawBudget: number | undefined): number {
  if (rawBudget === undefined || !Number.isFinite(rawBudget)) {
    return DEFAULT_CONTEXT_BUDGET_BYTES;
  }
  const floored = Math.floor(rawBudget);
  if (floored < 0) return 0;
  if (floored > MAX_CONTEXT_BYTES) return MAX_CONTEXT_BYTES;
  return floored;
}

/** Compile a deterministic, prompt-free runtime delivery context packet for thin host hooks. */
export function compilePipelineContextPacket(
  workspaceDir: string,
  authenticatedPrincipal: string,
  budgetBytes: number,
): CompilePipelineContextResult {
  const inspected = inspectWorkspaceRuntimeReadOnly(workspaceDir, authenticatedPrincipal);
  if (inspected.authorization === "blank") {
    return { status: "no_authorized_project" };
  }
  if (inspected.authorization === "revoked") {
    return { status: "grant_revoked" };
  }
  if (inspected.authorization === "principal_mismatch") {
    return { status: "principal_mismatch" };
  }
  if (inspected.authorization === "unavailable") {
    return { status: "unavailable" };
  }

  const run = inspected.activeRun;
  if (run === null || run.intent !== "running") {
    return { status: "no_context" };
  }

  const lines: string[] = [
    `[milestone-flow] project=${inspected.projectId ?? "unknown"} milestone=${run.milestoneId ?? "unknown"} run=${run.runId} intent=${run.intent}`,
  ];
  if (run.waitReason !== null && run.waitReason.length > 0) {
    lines.push(`wait_reason=${run.waitReason}`);
  }
  if (inspected.remainingBudgetUnits !== null) {
    const oh = inspected.remainingOverheadUnits !== null ? ` overhead_remaining=${inspected.remainingOverheadUnits}` : "";
    lines.push(`budget_remaining=${inspected.remainingBudgetUnits}${oh}`);
  }
  if (inspected.unresolvedFenceCount > 0) {
    lines.push(`unresolved_fences=${inspected.unresolvedFenceCount} (call mf_recover before claiming new cards)`);
  }
  if (inspected.pendingDecisionCount > 0) {
    lines.push(`pending_human_decisions=${inspected.pendingDecisionCount} (human Owner action required in local formal UI/CLI)`);
  }

  const activeCards = inspected.cardsSummary.filter((c) => c.lifecycle === "running" || c.lifecycle === "ready");
  for (let i = 0; i < activeCards.length && i < 6; i += 1) {
    const c = activeCards[i]!;
    const paths = c.allowedPaths.length > 0 ? c.allowedPaths.join(", ") : "(none)";
    const att = c.activeAttemptId !== null ? ` attempt=${c.activeAttemptId}` : "";
    lines.push(`card ${c.cardId} [${c.lifecycle}${att}] allowed_paths: ${paths}`);
  }
  lines.push("protocol: mf_status -> mf_claim_card -> mf_submit_candidate -> mf_request_review -> mf_get_presentation (never self-approve or edit outside allowed_paths)");

  const packet = lines.join("\n");
  const effectiveBudget = clampContextBudget(budgetBytes);
  if (Buffer.byteLength(packet, "utf8") > effectiveBudget) {
    return { status: "context_budget_exceeded" };
  }
  return { status: "ok", packet };
}

/** Idempotently record a verified host command execution observation into an already-authorized project store.
 * Never creates a database on blank workspaces and never writes when authorization fails. */
export function recordHostCommandObservation(
  input: RecordHostCommandObservationInput,
): RecordHostCommandObservationResult {
  const inspected = inspectWorkspaceRuntimeReadOnly(input.workspace, input.authenticatedPrincipal);
  if (inspected.authorization === "blank") {
    return { status: "no_authorized_project" };
  }
  if (inspected.authorization === "revoked") {
    return { status: "grant_revoked" };
  }
  if (inspected.authorization === "principal_mismatch") {
    return { status: "principal_mismatch" };
  }
  if (inspected.authorization === "unavailable" || inspected.projectId === null) {
    return { status: "unavailable" };
  }

  const dbPath = resolveProjectSqlitePath(input.workspace);
  if (dbPath === null) {
    return { status: "no_authorized_project" };
  }

  const commandSha256 =
    "sha256:" + createHash("sha256").update(input.command, "utf8").digest("hex");
  const contentDigest =
    "sha256:" +
    createHash("sha256")
      .update(
        canonicalStringify({
          command_sha256: commandSha256,
          exit_code: input.exitCode,
          output_excerpt: input.outputExcerpt,
        }),
        "utf8",
      )
      .digest("hex");

  const activeCard = inspected.cardsSummary.find((c) => c.activeAttemptId !== null);
  const recordedAt = new Date(input.nowMs ?? Date.now()).toISOString();

  let db: Database.Database | null = null;
  try {
    db = openCompatSqlite(dbPath, { readonly: false });
    ensureHostCommandObservationsTable(db);
    return atomic(db, () => {
      const existing = db!
        .prepare("SELECT observation_id, content_digest FROM host_command_observations WHERE event_id=? LIMIT 1")
        .get(input.eventId) as { observation_id: string; content_digest: string } | undefined;
      if (existing) {
        if (existing.content_digest === contentDigest) {
          return { status: "already_recorded" as const, observationId: existing.observation_id };
        }
        return { status: "observation_conflict" as const };
      }

      const observationId = randomUUID();
      db!
        .prepare(
          `INSERT INTO host_command_observations(
             observation_id, event_id, host, project_id, run_id, attempt_id,
             command_sha256, exit_code, output_excerpt, content_digest, recorded_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          observationId,
          input.eventId,
          input.host,
          inspected.projectId,
          inspected.activeRun?.runId ?? null,
          activeCard?.activeAttemptId ?? null,
          commandSha256,
          input.exitCode,
          input.outputExcerpt,
          contentDigest,
          recordedAt,
        );
      return { status: "recorded" as const, observationId };
    });
  } catch {
    return { status: "unavailable" };
  } finally {
    if (db !== null) {
      try {
        db.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
}
