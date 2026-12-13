// CLI-only human decision engine for Milestone Flow Manual Mode (2a): init, approve, revoke.
// MUST NEVER be imported directly or indirectly by src/mcp/** or src/host/** (AC-2a-23).
// Purely erasable TypeScript (Node 24 & Bun compatible). Zero regex literals. Zero better-sqlite3 runtime imports.

import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import type Database from "better-sqlite3";
import type { CliCommandOutput } from "../cli/trim.ts";
import {
  defaultMilestoneFlowHome,
  resolveUserHome,
  trustedStorageRoot,
  workspaceProjectNamespace,
} from "../host/shared/storage-locator.ts";
import {
  canonicalizeExistingOrParent,
  defaultForbiddenRoots,
  isEqualOrWithin,
  isNonEmptyAbsolutePath,
  isPathInAnyRoot,
  isStrictlyWithin,
  isValidPrincipal,
  normalizeForbiddenRoots,
  resolveExistingPathPosixOrder,
} from "../host/shared/trusted-paths.ts";
import { bindMcpWorkspace, inspectMilestoneFlowMcpConfig } from "../mcp/config.ts";
import { assertRelPath } from "../protocol/scalars.ts";
import { getEmbeddedSchemaSql } from "../storage/embedded-schemas.ts";
import { atomic, foundationMigration } from "../storage/project-store.ts";
import { openCompatSqlite } from "../storage/sqlite-compat.ts";
import {
  approveAndStartPlan,
  ensureAutonomousDeliverySchema,
  insertProjectDomainEventInTx,
  normalizeAutonomousPlan,
  tableExists,
  type AutonomousPlanSpec,
  type ManualCheckRuntimeSpec,
  type StoredAutonomousPlanBody,
} from "./autonomous-runner-plan.ts";
import {
  CONTAINER_TIMEOUT_MAX_MS,
  CONTAINER_TIMEOUT_MIN_MS,
  isPinnedImageRef,
  isValidContainerRuntime,
  runHardenedContainerCheck,
  type ContainerMountTarget,
  type ContainerProcessExecutor,
  type ContainerRuntime,
} from "../platform/container/container-runner.ts";
import {
  createWsl2ContainerExecutor,
  isValidWslDistroName,
  probeWsl2ContainerReadiness,
  type WslProcessExecutor,
} from "../platform/container/wsl2.ts";
import { assertNoLiveRestoreMaintenanceLock } from "./maintenance-lock.ts";
import {
  applyManualPostReviewDriftInvalidation,
  buildManualProtectedScopeFromSnapshot,
  buildManualSettleEvidence,
  captureLiveSnapshotForManualSubmission,
  captureManualProtectedScope,
  createManualPresentationInTx,
  detectManualPostReviewDriftReadOnly,
  ensureManual2bSchema,
  getCardlessPackageIds,
  materializeManualVerificationSnapshot,
  normalizeManualReadonlyPromotionDepsInTx,
  reconcileManualSettlementJournal,
  remapWorkspacePathForContainer,
  stripTrailingSlash,
  validateFrozenSnapshotSymlinks,
  verifyManualMilestoneCompletenessInTx,
  verifyManualPresentationLiveReadOnly,
  type ManualFullWorkspaceSnapshot,
  type ManualPresentationRow,
  type ManualProtectedScopeEntry,
} from "./manual-runtime.ts";
import { evaluatePendingStepPreconditionsInTx } from "./promotion.ts";
import {
  runDeterministicCheck,
  type CheckCommandSpec,
  type CheckRunResult,
} from "./verification.ts";
import { isMacSeatbeltAvailable } from "../platform/macos/sandbox-exec.ts";
import { ProtocolError } from "../protocol/errors.ts";
import { canonicalDigest, canonicalStringify } from "../protocol/canonical-json.ts";
import {
  discoverFormalWorkspaceRegistration,
  ensurePrivateDirectory,
  ensurePrivateSqliteFile,
  evaluateWorkspaceModeWithOccupancyRow,
  inspectWorkspaceModeConsistencyReadOnly,
  OCCUPANCY_BUSY_TIMEOUT_MS,
  readSqliteViaConsistentSnapshot,
  resolveOccupancyDbLocation,
  withOccupancyWriteTransaction,
  type WorkspaceOccupancyRow,
} from "./workspace-occupancy.ts";

export type ManualDecisionAction = "init" | "approve" | "revoke" | "review" | "accept";

export const MANUAL_AGENT_ENV_MARKERS: readonly string[] = Object.freeze([
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CODEX_SANDBOX",
  "CODEX_THREAD_ID",
  "CODEX_TOOL_CALL_ID",
  "ANTIGRAVITY_AGENT",
  "ANTIGRAVITY_CONVERSATION_ID",
  "AI_AGENT",
]);

const MANUAL_WRITE_LOCK_TIMEOUT_MS = 2500;
const MANUAL_PROJECTS_DDL = `
CREATE TABLE IF NOT EXISTS manual_projects (
  project_id TEXT PRIMARY KEY NOT NULL,
  manual_store_id TEXT NOT NULL UNIQUE,
  workspace_real_path TEXT NOT NULL UNIQUE,
  principal TEXT NOT NULL CHECK(length(principal) > 0),
  created_at TEXT NOT NULL
) STRICT;
`;

const HOST_WORKSPACE_GRANTS_DDL = `
CREATE TABLE IF NOT EXISTS host_workspace_grants (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  principal TEXT NOT NULL CHECK(length(principal) > 0),
  status TEXT NOT NULL CHECK(status IN ('active', 'revoked')),
  updated_at TEXT NOT NULL
) STRICT;
`;

export interface ManualInitCommandInput {
  readonly workspace: string;
  readonly principal: string;
  readonly apply: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots?: readonly string[];
  readonly platform?: string;
}

export interface ManualApproveCommandInput {
  readonly workspace: string;
  readonly principal: string;
  readonly planPath: string;
  readonly apply: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots?: readonly string[];
  readonly platform?: string;
}

export interface ManualRevokeCommandInput {
  readonly workspace: string;
  readonly principal: string;
  readonly apply: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots?: readonly string[];
  readonly platform?: string;
}

export interface ManualReviewCommandInput {
  readonly workspace: string;
  readonly principal: string;
  readonly cardId?: string;
  readonly requestId?: string;
  readonly decision: "pass" | "changes_requested";
  readonly feedback?: string;
  readonly apply: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots?: readonly string[];
  readonly platform?: string;
  readonly checkImage?: string;
  readonly checkRuntime?: ContainerRuntime;
  readonly wslDistro?: string;
  readonly containerExecutor?: ContainerProcessExecutor;
  readonly wslExecutor?: WslProcessExecutor;
}

export interface ManualAcceptCommandInput {
  readonly workspace: string;
  readonly principal: string;
  readonly challengeId?: string;
  readonly decision: "accept" | "changes_requested";
  readonly feedback?: string;
  readonly reopenCards?: readonly string[];
  readonly apply: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots?: readonly string[];
  readonly platform?: string;
}

function jsonSuccess(payload: Record<string, unknown>, stderr = ""): CliCommandOutput {
  return {
    exitCode: 0,
    stdout: `${JSON.stringify(payload)}\n`,
    stderr,
  };
}

function jsonError(
  action: ManualDecisionAction,
  error: string,
  extra?: Record<string, unknown>,
  stderr = "",
): CliCommandOutput {
  return {
    exitCode: 2,
    stdout: `${JSON.stringify({ action, error, ...(extra ?? {}) })}\n`,
    stderr,
  };
}

function readSchemaSql(fileName: string): string {
  try {
    return readFileSync(new URL(`../storage/schema/${fileName}`, import.meta.url), "utf8");
  } catch {
    const embedded = getEmbeddedSchemaSql(fileName);
    if (embedded !== null) return embedded;
    throw new Error(`Missing schema SQL: ${fileName}`);
  }
}

function sleepSyncMs(ms: number): void {
  try {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Bounded spin fallback.
    }
  }
}

function resolveWorkspaceDir(
  rawWorkspace: string,
  forbiddenRoots: readonly string[],
): string | null {
  if (typeof rawWorkspace !== "string" || rawWorkspace.trim().length === 0) {
    return null;
  }
  try {
    const realWs = resolveExistingPathPosixOrder(rawWorkspace);
    if (!statSync(realWs).isDirectory()) {
      return null;
    }
    if (isPathInAnyRoot(realWs, forbiddenRoots)) {
      return null;
    }
    return realWs;
  } catch {
    return null;
  }
}

function resolveMfHomeTrusted(
  env: Readonly<Record<string, string | undefined>>,
  realWs: string,
  forbiddenRoots: readonly string[],
): string | null {
  const userHome = resolveUserHome(env);
  const rawHome = defaultMilestoneFlowHome(env, userHome);
  return trustedStorageRoot({ root: rawHome, forbiddenRoots }, realWs);
}

function appendCliAuditLine(input: {
  readonly mfHome: string;
  readonly namespace: string;
  readonly action: ManualDecisionAction;
  readonly workspace: string;
  readonly principal: string;
  readonly result: string;
}): void {
  const logsDir = join(input.mfHome, "logs");
  try {
    try {
      const dirSt = lstatSync(logsDir);
      if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return;
    } catch (err) {
      const code = (err as { readonly code?: unknown } | null)?.code;
      if (code !== "ENOENT") return;
      mkdirSync(logsDir, { recursive: true, mode: 0o700 });
      chmodSync(logsDir, 0o700);
    }
    const logPath = join(logsDir, `cli-${input.namespace}.jsonl`);
    try {
      const fileSt = lstatSync(logPath);
      if (fileSt.isSymbolicLink() || !fileSt.isFile()) return;
    } catch (err) {
      const code = (err as { readonly code?: unknown } | null)?.code;
      if (code !== "ENOENT") return;
    }
    const line = `${JSON.stringify({
      action: input.action,
      workspace: input.workspace,
      principal: input.principal,
      result: input.result,
      recorded_at: new Date().toISOString(),
    })}\n`;
    const fd = openSync(
      logPath,
      constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      writeSync(fd, line, undefined, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    // Best-effort refusal audit; never leak sensitive data or crash refusal envelope.
  }
}

function readConfirmationLineSync(): string | null {
  const chunks: number[] = [];
  const oneByte = Buffer.alloc(1);
  let sawAnyByte = false;
  let eagainRetries = 0;

  while (chunks.length < 4096) {
    let n = 0;
    try {
      n = readSync(0, oneByte, 0, 1, null);
      eagainRetries = 0;
    } catch (err) {
      const code = (err as { readonly code?: unknown } | null)?.code;
      if ((code === "EAGAIN" || code === "EWOULDBLOCK") && eagainRetries < 1000) {
        eagainRetries += 1;
        sleepSyncMs(5);
        continue;
      }
      if (code === "EOF") {
        return sawAnyByte ? Buffer.from(chunks).toString("utf8") : null;
      }
      return null;
    }
    if (n === 0) {
      if (!sawAnyByte) return null;
      break;
    }
    sawAnyByte = true;
    const b = oneByte[0]!;
    if (b === 0x0a) {
      break;
    }
    chunks.push(b);
  }
  if (chunks.length > 0 && chunks[chunks.length - 1] === 0x0d) {
    chunks.pop();
  }
  return Buffer.from(chunks).toString("utf8");
}

function checkApplyTerminalEnvAndTty(input: {
  readonly action: ManualDecisionAction;
  readonly realWs: string;
  readonly principal: string;
  readonly mfHome: string;
  readonly namespace: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): { readonly ok: true } | { readonly ok: false; readonly output: CliCommandOutput } {
  for (let i = 0; i < MANUAL_AGENT_ENV_MARKERS.length; i += 1) {
    const marker = MANUAL_AGENT_ENV_MARKERS[i]!;
    const raw = input.env[marker];
    if (typeof raw === "string" && raw.length > 0) {
      appendCliAuditLine({
        mfHome: input.mfHome,
        namespace: input.namespace,
        action: input.action,
        workspace: input.realWs,
        principal: input.principal,
        result: "agent_environment_detected",
      });
      return { ok: false, output: jsonError(input.action, "agent_environment_detected") };
    }
  }

  const stdinIsTty = Boolean(process.stdin && process.stdin.isTTY);
  const stderrIsTty = Boolean(process.stderr && process.stderr.isTTY);
  if (!stdinIsTty || !stderrIsTty) {
    appendCliAuditLine({
      mfHome: input.mfHome,
      namespace: input.namespace,
      action: input.action,
      workspace: input.realWs,
      principal: input.principal,
      result: "interactive_confirmation_required",
    });
    return { ok: false, output: jsonError(input.action, "interactive_confirmation_required") };
  }
  return { ok: true };
}

function promptAndVerifyConfirmation(input: {
  readonly action: ManualDecisionAction;
  readonly realWs: string;
  readonly principal: string;
  readonly mfHome: string;
  readonly namespace: string;
  readonly promptText: string;
  readonly expectedConfirmation: string;
}): { readonly ok: true } | { readonly ok: false; readonly output: CliCommandOutput } {
  try {
    writeSync(2, input.promptText, undefined, "utf8");
  } catch {
    // Continue to read confirmation line even if stderr write returns short.
  }

  const line = readConfirmationLineSync();
  if (line !== input.expectedConfirmation) {
    appendCliAuditLine({
      mfHome: input.mfHome,
      namespace: input.namespace,
      action: input.action,
      workspace: input.realWs,
      principal: input.principal,
      result: "confirmation_declined",
    });
    return { ok: false, output: jsonError(input.action, "confirmation_declined") };
  }

  return { ok: true };
}

function enforceApplyTerminalGate(input: {
  readonly action: ManualDecisionAction;
  readonly realWs: string;
  readonly principal: string;
  readonly mfHome: string;
  readonly namespace: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly promptText: string;
  readonly expectedConfirmation?: string;
}): { readonly ok: true } | { readonly ok: false; readonly output: CliCommandOutput } {
  const pre = checkApplyTerminalEnvAndTty(input);
  if (!pre.ok) return pre;
  return promptAndVerifyConfirmation({
    action: input.action,
    realWs: input.realWs,
    principal: input.principal,
    mfHome: input.mfHome,
    namespace: input.namespace,
    promptText: input.promptText,
    expectedConfirmation: input.expectedConfirmation ?? "yes",
  });
}

function checkManualStoreWritable(
  mfHome: string,
  namespace: string,
  requireExistingStore: boolean,
): boolean {
  const manualBase = join(mfHome, "manual");
  const manualNs = join(manualBase, namespace);
  const manualDb = join(manualNs, "control.sqlite");

  // 1. Check mfHome itself (if existing, must be non-symlink directory).
  try {
    const hSt = lstatSync(mfHome);
    if (hSt.isSymbolicLink() || !hSt.isDirectory()) return false;
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code !== "ENOENT") return false;
    if (requireExistingStore) return false;
    let cursor = dirname(mfHome);
    while (!existsSync(cursor)) {
      const parent = dirname(cursor);
      if (parent === cursor) return false;
      cursor = parent;
    }
    try {
      accessSync(cursor, constants.W_OK | constants.X_OK);
    } catch {
      return false;
    }
    return true;
  }

  // 2. Check <MF_HOME>/manual (MUST be non-symlink & writable if it exists!).
  let manualBaseExists = false;
  try {
    const bSt = lstatSync(manualBase);
    if (bSt.isSymbolicLink() || !bSt.isDirectory()) return false;
    manualBaseExists = true;
    accessSync(manualBase, constants.R_OK | constants.W_OK | constants.X_OK);
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code === "ENOENT") {
      if (requireExistingStore) return false;
      try {
        accessSync(mfHome, constants.R_OK | constants.W_OK | constants.X_OK);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  if (!manualBaseExists) return !requireExistingStore;

  // 3. Check <MF_HOME>/manual/<namespace>.
  let manualNsExists = false;
  try {
    const nSt = lstatSync(manualNs);
    if (nSt.isSymbolicLink() || !nSt.isDirectory()) return false;
    manualNsExists = true;
    accessSync(manualNs, constants.R_OK | constants.W_OK | constants.X_OK);
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code === "ENOENT") {
      return !requireExistingStore;
    }
    return false;
  }

  if (!manualNsExists) return !requireExistingStore;

  // 4. Check control.sqlite inside manual/<namespace>.
  try {
    const dSt = lstatSync(manualDb);
    if (dSt.isSymbolicLink() || !dSt.isFile()) return false;
    accessSync(manualDb, constants.R_OK | constants.W_OK);
    return true;
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code === "ENOENT") {
      return !requireExistingStore;
    }
    return false;
  }
}

function verifyMcpBoundPrincipalForInit(
  mfHome: string,
  realWs: string,
  principal: string,
  forbiddenRoots: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): "absent" | "matched" | "principal_mismatch" | "unverifiable" {
  const cfgPath = join(mfHome, "config", "mcp.json");
  const inspected = inspectMilestoneFlowMcpConfig(cfgPath, forbiddenRoots, env);
  if (inspected.status === "missing") return "absent";
  if (inspected.status === "invalid") return "unverifiable";
  const binding = bindMcpWorkspace(inspected.config, realWs);
  if (binding === null) return "matched";
  return binding.authenticatedPrincipal === principal ? "matched" : "principal_mismatch";
}

function hasAnyLocalMilestoneFlowEntry(realWs: string): boolean {
  const localPath = join(realWs, ".milestone-flow");
  try {
    lstatSync(localPath);
    return true;
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    return code !== "ENOENT";
  }
}

function withManualWriteLockSync<T>(
  manualControlRoot: string,
  realWs: string,
  fn: () => T,
): { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string } {
  try {
    assertNoLiveRestoreMaintenanceLock(manualControlRoot, realWs);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }

  const lockDbPath = join(manualControlRoot, "write.sqlite");
  let lockDb: Database.Database | null = null;
  try {
    ensurePrivateSqliteFile(lockDbPath);
    lockDb = openCompatSqlite(lockDbPath, { readonly: false, busyTimeoutMs: MANUAL_WRITE_LOCK_TIMEOUT_MS });
    lockDb.exec(`PRAGMA busy_timeout = ${MANUAL_WRITE_LOCK_TIMEOUT_MS};`);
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
    const value = atomic(lockDb, () => fn());
    return { ok: true, value };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  } finally {
    if (lockDb !== null) {
      try {
        lockDb.close();
      } catch {
        // Ignore close failure.
      }
    }
  }
}

function openWalSqliteForCreate(dbPath: string): Database.Database {
  ensurePrivateSqliteFile(dbPath);
  const db = openCompatSqlite(dbPath, { readonly: false, busyTimeoutMs: OCCUPANCY_BUSY_TIMEOUT_MS });
  db.exec(`PRAGMA busy_timeout = ${OCCUPANCY_BUSY_TIMEOUT_MS};`);
  const jm = db.prepare("PRAGMA journal_mode = WAL").get() as { readonly journal_mode?: string } | undefined;
  if (jm?.journal_mode?.toLowerCase() !== "wal") {
    db.close();
    throw new Error(`WAL mode required for ${dbPath}`);
  }
  db.exec("PRAGMA synchronous = FULL;");
  db.exec("PRAGMA foreign_keys = ON;");
  return db;
}

/** `milestone-flow init --workspace W --principal P [--apply]` */
export function runManualInitCommand(input: ManualInitCommandInput): CliCommandOutput {
  const effectiveForbidden =
    input.forbiddenRoots !== undefined
      ? normalizeForbiddenRoots(input.forbiddenRoots)
      : defaultForbiddenRoots(input.env);
  const realWs = resolveWorkspaceDir(input.workspace, effectiveForbidden);
  if (realWs === null) {
    return jsonError("init", "workspace_invalid");
  }
  if (!isValidPrincipal(input.principal)) {
    return jsonError("init", "principal_invalid");
  }

  const mfHome = resolveMfHomeTrusted(input.env, realWs, effectiveForbidden);
  if (mfHome === null) {
    return jsonError("init", "manual_store_unwritable");
  }
  const ns = workspaceProjectNamespace(realWs);
  const manualControlDir = join(mfHome, "manual", ns);
  const manualControlDbPath = join(manualControlDir, "control.sqlite");
  const projectDbPath = join(realWs, ".milestone-flow", "state.sqlite");

  const occLoc = resolveOccupancyDbLocation(input.env, realWs, effectiveForbidden);
  if (!occLoc.ok) {
    return jsonError("init", "occupancy_unverifiable");
  }

  // Apply terminal gate BEFORE any persistence (records audit line on refusal, zero store writes).
  if (input.apply) {
    const gate = enforceApplyTerminalGate({
      action: "init",
      realWs,
      principal: input.principal,
      mfHome,
      namespace: ns,
      env: input.env,
      promptText:
        `Initialize manual-mode project at ${realWs} (manual mode cannot be changed after creation / 手动模式，创建后不可更改). Type 'yes' to confirm: `,
    });
    if (!gate.ok) {
      return gate.output;
    }
  }

  // Phase 0: Strictly zero-write read-only prechecks (never creates occupancy.sqlite on refusal!).
  const mcpPrincipalCheck = verifyMcpBoundPrincipalForInit(
    mfHome,
    realWs,
    input.principal,
    effectiveForbidden,
    input.env,
  );
  if (mcpPrincipalCheck === "principal_mismatch") {
    return jsonError("init", "principal_mismatch");
  }
  if (mcpPrincipalCheck === "unverifiable") {
    return jsonError("init", "control_store_unreadable");
  }

  if (!checkManualStoreWritable(mfHome, ns, false)) {
    return jsonError("init", "manual_store_unwritable");
  }

  const formalCheck = discoverFormalWorkspaceRegistration({
    workspaceRealPath: realWs,
    mfHome,
    env: input.env,
    ...(input.platform !== undefined ? { platform: input.platform } : {}),
  });
  if (!formalCheck.ok) {
    return jsonError("init", "control_store_unreadable");
  }
  if (formalCheck.registered) {
    return jsonError("init", "workspace_managed_by_service");
  }

  const modeCheck = inspectWorkspaceModeConsistencyReadOnly({
    workspaceRealPath: realWs,
    mfHome,
    env: input.env,
    forbiddenRoots: effectiveForbidden,
  });
  if (modeCheck.status === "occupancy_unverifiable") {
    return jsonError("init", "occupancy_unverifiable");
  }
  if (modeCheck.status === "service") {
    return jsonError("init", "workspace_managed_by_service");
  }
  if (modeCheck.status === "init_incomplete") {
    return jsonError("init", "init_incomplete");
  }
  if (modeCheck.status === "mode_mismatch") {
    return jsonError("init", "mode_mismatch");
  }
  if (modeCheck.status === "manual_active") {
    return jsonError("init", "project_already_exists");
  }

  // Generic .milestone-flow check runs strictly AFTER occupancy/mode checks so Step 3 crashes are never masked.
  if (hasAnyLocalMilestoneFlowEntry(realWs)) {
    return jsonError("init", "project_already_exists");
  }

  if (!input.apply) {
    return jsonSuccess({
      action: "init",
      applied: false,
      workspace: realWs,
      principal: input.principal,
      project_mode: "manual",
      project_db_path: projectDbPath,
      manual_control_db_path: manualControlDbPath,
      occupancy_db_path: occLoc.dbPath,
    });
  }

  // Step 1: Acquire occupancy.sqlite BEGIN IMMEDIATE, re-verify under lock, reserve `initializing` row, release lock!
  const projectId = randomUUID();
  const manualStoreId = randomUUID();
  const nowIso = new Date().toISOString();

  type Step1Outcome =
    | { readonly ok: true }
    | { readonly ok: false; readonly error: string };

  const step1 = withOccupancyWriteTransaction<Step1Outcome>(
    { env: input.env, workspaceRealPath: realWs, forbiddenRoots: effectiveForbidden },
    (db): Step1Outcome => {
      // Exact Phase 0 / §4.3 precedence under the occupancy write lock (closes Phase 0 -> Step 1 drift):
      // 0) Existing MCP config / principal binding (`principal_mismatch` / `control_store_unreadable`)
      // 1) Formal control stores (`control_store_unreadable` / `workspace_managed_by_service`)
      // 2) Occupancy & 3-side mode consistency (`occupancy_unverifiable` / `service` / `init_incomplete` / `mode_mismatch` / `manual_active`)
      // 3) Generic local `.milestone-flow` presence (`project_already_exists`)
      const recheckMcp = verifyMcpBoundPrincipalForInit(
        mfHome,
        realWs,
        input.principal,
        effectiveForbidden,
        input.env,
      );
      if (recheckMcp === "principal_mismatch") {
        return { ok: false, error: "principal_mismatch" };
      }
      if (recheckMcp === "unverifiable") {
        return { ok: false, error: "control_store_unreadable" };
      }

      const recheckFormal = discoverFormalWorkspaceRegistration({
        workspaceRealPath: realWs,
        mfHome,
        env: input.env,
        ...(input.platform !== undefined ? { platform: input.platform } : {}),
      });
      if (!recheckFormal.ok) {
        return { ok: false, error: "control_store_unreadable" };
      }
      if (recheckFormal.registered) {
        return { ok: false, error: "workspace_managed_by_service" };
      }

      const existing = db
        .prepare("SELECT * FROM workspace_occupancy WHERE workspace_real_path=? LIMIT 1")
        .get(realWs) as WorkspaceOccupancyRow | undefined;

      const recheckMode = evaluateWorkspaceModeWithOccupancyRow(existing ?? null, {
        workspaceRealPath: realWs,
        mfHome,
      });
      if (recheckMode.status === "occupancy_unverifiable") {
        return { ok: false, error: "occupancy_unverifiable" };
      }
      if (recheckMode.status === "service") {
        return { ok: false, error: "workspace_managed_by_service" };
      }
      if (recheckMode.status === "init_incomplete") {
        return { ok: false, error: "init_incomplete" };
      }
      if (recheckMode.status === "mode_mismatch") {
        return { ok: false, error: "mode_mismatch" };
      }
      if (recheckMode.status === "manual_active") {
        return { ok: false, error: "project_already_exists" };
      }

      if (hasAnyLocalMilestoneFlowEntry(realWs)) {
        return { ok: false, error: "project_already_exists" };
      }

      db.prepare(
        `INSERT INTO workspace_occupancy(
           workspace_real_path, owner_mode, project_id, manual_store_id,
           control_root_real_path, state, created_at, updated_at)
         VALUES(?, 'manual', ?, ?, ?, 'initializing', ?, ?)`,
      ).run(realWs, projectId, manualStoreId, manualControlDir, nowIso, nowIso);
      return { ok: true };
    },
  );

  if (!step1.ok) {
    return jsonError("init", "occupancy_unverifiable");
  }
  if (!step1.value.ok) {
    return jsonError("init", step1.value.error);
  }

  // Step 2: Create manual control store (<MF_HOME>/manual/<namespace>/control.sqlite) in one atomic tx.
  let manualDb: Database.Database | null = null;
  try {
    ensurePrivateDirectory(mfHome);
    ensurePrivateDirectory(join(mfHome, "manual"));
    ensurePrivateDirectory(manualControlDir);
    manualDb = openWalSqliteForCreate(manualControlDbPath);
    const controlBase = foundationMigration("control");
    const acctResSql = readSchemaSql("012-account-reservations.sql");
    atomic(manualDb, () => {
      manualDb!.exec(controlBase.sql);
      manualDb!
        .prepare("INSERT INTO schema_journal(version, digest, sql) VALUES(?, ?, ?)")
        .run(controlBase.version, controlBase.digest, controlBase.sql);
      manualDb!
        .prepare("INSERT INTO control_meta VALUES(1, ?, ?, 0)")
        .run(manualStoreId, randomUUID());
      manualDb!
        .prepare("INSERT INTO maintenance VALUES(1, 1, 'idle', NULL, NULL)")
        .run();
      manualDb!.exec(acctResSql);
      manualDb!.exec(MANUAL_PROJECTS_DDL);
      manualDb!
        .prepare(
          `INSERT INTO manual_projects(project_id, manual_store_id, workspace_real_path, principal, created_at)
           VALUES(?, ?, ?, ?, ?)`,
        )
        .run(projectId, manualStoreId, realWs, input.principal, nowIso);
    });
  } catch {
    return jsonError("init", "manual_store_unwritable");
  } finally {
    if (manualDb !== null) {
      try {
        manualDb.close();
      } catch {
        // Ignore close failure.
      }
    }
  }

  // Step 3: Create project store (<workspace>/.milestone-flow/state.sqlite) with immutable project_mode + grant in one atomic tx.
  let projectDb: Database.Database | null = null;
  try {
    const mfDir = join(realWs, ".milestone-flow");
    ensurePrivateDirectory(mfDir);
    ensurePrivateDirectory(join(mfDir, "artifacts"));
    ensurePrivateDirectory(join(mfDir, "artifacts", "sha256"));
    projectDb = openWalSqliteForCreate(projectDbPath);
    const projectBase = foundationMigration("project");
    const manualModeSql = readSchemaSql("019-manual-mode.sql");
    atomic(projectDb, () => {
      projectDb!.exec(projectBase.sql);
      projectDb!
        .prepare("INSERT INTO schema_journal(version, digest, sql) VALUES(?, ?, ?)")
        .run(projectBase.version, projectBase.digest, projectBase.sql);
      projectDb!
        .prepare("INSERT INTO project_meta VALUES(1, ?, ?, ?, 0, '0')")
        .run(projectId, randomUUID(), randomUUID());
      ensureAutonomousDeliverySchema(projectDb!, null);
      projectDb!.exec(manualModeSql);
      projectDb!
        .prepare("INSERT INTO project_mode(singleton, mode, manual_store_id, created_at) VALUES(1, 'manual', ?, ?)")
        .run(manualStoreId, nowIso);
      projectDb!.exec(HOST_WORKSPACE_GRANTS_DDL);
      projectDb!
        .prepare("INSERT INTO host_workspace_grants(singleton, principal, status, updated_at) VALUES(1, ?, 'active', ?)")
        .run(input.principal, nowIso);
    });
  } catch {
    return jsonError("init", "init_incomplete");
  } finally {
    if (projectDb !== null) {
      try {
        projectDb.close();
      } catch {
        // Ignore close failure.
      }
    }
  }

  // Step 4: Activate occupancy under occupancy.sqlite BEGIN IMMEDIATE.
  const step4 = withOccupancyWriteTransaction<boolean>(
    { env: input.env, workspaceRealPath: realWs, forbiddenRoots: effectiveForbidden },
    (db) => {
      const info = db
        .prepare(
          `UPDATE workspace_occupancy
           SET state='active', updated_at=?
           WHERE workspace_real_path=? AND owner_mode='manual' AND project_id=? AND manual_store_id=? AND state='initializing'`,
        )
        .run(new Date().toISOString(), realWs, projectId, manualStoreId);
      return info.changes === 1;
    },
  );
  if (!step4.ok || !step4.value) {
    return jsonError("init", "occupancy_unverifiable");
  }

  return jsonSuccess(
    {
      action: "init",
      applied: true,
      workspace: realWs,
      principal: input.principal,
      project_mode: "manual",
      project_id: projectId,
      manual_store_id: manualStoreId,
      project_db_path: projectDbPath,
      manual_control_db_path: manualControlDbPath,
      occupancy_db_path: occLoc.dbPath,
    },
    "Manual mode initialized (manual mode cannot be changed after creation / 手动模式，创建后不可更改).\n",
  );
}

function flipAsciiCase(value: string): string | null {
  let out = "";
  let changed = false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0x61 && code <= 0x7a) {
      out += String.fromCharCode(code - 32);
      changed = true;
    } else if (code >= 0x41 && code <= 0x5a) {
      out += String.fromCharCode(code + 32);
      changed = true;
    } else {
      out += value[i]!;
    }
  }
  return changed ? out : null;
}

/** Zero-write filesystem case-sensitivity probe for the volume hosting `existingDir`. */
function detectVolumeCaseInsensitive(existingDir: string): boolean {
  const probePaths: string[] = [];
  const mfChild = join(existingDir, ".milestone-flow");
  if (existsSync(mfChild)) {
    probePaths.push(mfChild);
  }
  let cursor = existingDir;
  for (let depth = 0; depth < 16; depth += 1) {
    probePaths.push(cursor);
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  for (let i = 0; i < probePaths.length; i += 1) {
    const candidate = probePaths[i]!;
    const base = basename(candidate);
    const flipped = flipAsciiCase(base);
    if (flipped === null) continue;
    const parent = dirname(candidate);
    if (parent === candidate) continue;
    const flippedPath = join(parent, flipped);
    try {
      const origSt = lstatSync(candidate, { bigint: true });
      const flipSt = lstatSync(flippedPath, { bigint: true, throwIfNoEntry: false });
      if (flipSt === undefined) {
        return false;
      }
      if (origSt.dev === flipSt.dev && origSt.ino === flipSt.ino) {
        return true;
      }
      return false;
    } catch {
      continue;
    }
  }

  return process.platform === "win32" || process.platform === "darwin";
}

function findDeepestExistingAncestor(absPath: string): string | null {
  let cursor = absPath;
  for (let depth = 0; depth < 64; depth += 1) {
    if (existsSync(cursor)) {
      return cursor;
    }
    const parent = dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
  return null;
}

function isPureAscii(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) >= 0x80) return false;
  }
  return true;
}

/** Fallback Unicode full case-folding + NFD normalization when an ephemeral same-volume
 * kernel equivalence probe is unavailable (e.g. tmpdir on a different device).
 * Handles Σ/ς/σ, ß/ss/ẞ, ﬁ/fi, İ/i̇, K/k, Å/Å, and NFD/NFC while keeping U+0131 (ı) distinct. */
function unicodeFullCaseFoldNfd(value: string): string {
  const nfd = value.normalize("NFD");
  let out = "";
  for (const ch of nfd) {
    if (ch === "\u0131") {
      out += ch;
      continue;
    }
    out += ch.toLowerCase().toUpperCase().toLowerCase().normalize("NFD");
  }
  return out;
}

/** Target-filesystem segment equivalence checker.
 * - Pure ASCII: exact match or ASCII lower-case on case-insensitive volumes (zero syscalls).
 * - Non-ASCII on same-device tmpdir(): asks the real OS kernel filesystem driver directly via an
 *   ephemeral 0700 probe subdir inside `tmpdir()` (zero writes to workspace/HOME/MF_HOME).
 * - Cross-device fallback: Unicode full case-folding + NFD (or NFD on case-sensitive Darwin). */
function createVolumeSegmentComparator(
  wsDev: bigint | null,
  caseInsensitive: boolean,
  probeOptions: {
    readonly realWs: string;
    readonly mfHome: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly readonlyStrict?: boolean;
  },
): {
  readonly areSegmentsEquivalent: (segA: string, segB: string) => boolean;
  readonly cleanup: () => void;
} {
  let probeRoot: string | null = null;
  let probeCounter = 0;
  let resolvedProbeBase: string | null | undefined = undefined;
  const pairCache = new Map<string, boolean>();

  const resolveSafeSameDevProbeBase = (): string | null => {
    if (resolvedProbeBase !== undefined) return resolvedProbeBase;
    if (wsDev === null) {
      resolvedProbeBase = null;
      return null;
    }
    const candidates: string[] = [];
    const envTmp = probeOptions.env?.TMPDIR;
    if (typeof envTmp === "string" && envTmp.trim().length > 0) {
      candidates.push(envTmp.trim());
    }
    const osTmp = tmpdir();
    if (!candidates.includes(osTmp)) {
      candidates.push(osTmp);
    }
    let realMfHome = probeOptions.mfHome;
    try {
      if (existsSync(probeOptions.mfHome)) {
        realMfHome = resolveExistingPathPosixOrder(probeOptions.mfHome);
      }
    } catch {
      // Keep raw mfHome for exclusion check.
    }
    for (const cand of candidates) {
      try {
        const realCand = resolveExistingPathPosixOrder(cand);
        if (
          isEqualOrWithin(realCand, probeOptions.realWs) ||
          isEqualOrWithin(realCand, realMfHome)
        ) {
          continue;
        }
        const st = statSync(realCand, { bigint: true });
        if (st.isDirectory() && st.dev === wsDev) {
          resolvedProbeBase = realCand;
          return realCand;
        }
      } catch {
        continue;
      }
    }
    resolvedProbeBase = null;
    return null;
  };

  const probeKernelEquivalence = (segA: string, segB: string): boolean | null => {
    if (probeOptions.readonlyStrict === true) {
      return null;
    }
    if (
      segA === "." ||
      segA === ".." ||
      segB === "." ||
      segB === ".." ||
      segA.includes("/") ||
      segB.includes("/") ||
      segA.includes("\\") ||
      segB.includes("\\") ||
      segA.includes("\0") ||
      segB.includes("\0")
    ) {
      return null;
    }
    const probeBase = resolveSafeSameDevProbeBase();
    if (probeBase === null) return null;
    let fd = -1;
    try {
      if (probeRoot === null) {
        probeRoot = mkdtempSync(join(probeBase, "mf-q1-eq-"));
        chmodSync(probeRoot, 0o700);
      }
      const pairDir = join(probeRoot, `p-${probeCounter}`);
      probeCounter += 1;
      mkdirSync(pairDir, { mode: 0o700 });
      const pathA = join(pairDir, segA);
      const pathB = join(pairDir, segB);
      fd = openSync(pathA, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      closeSync(fd);
      fd = -1;
      const stA = lstatSync(pathA, { bigint: true });
      const stB = lstatSync(pathB, { bigint: true, throwIfNoEntry: false });
      return stB !== undefined && stA.dev === stB.dev && stA.ino === stB.ino;
    } catch {
      return null;
    } finally {
      if (fd >= 0) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close errors.
        }
      }
    }
  };

  const areSegmentsEquivalent = (segA: string, segB: string): boolean => {
    if (segA === segB) return true;
    const bothAscii = isPureAscii(segA) && isPureAscii(segB);
    if (bothAscii) {
      return caseInsensitive && segA.toLowerCase() === segB.toLowerCase();
    }
    if (!caseInsensitive && process.platform !== "darwin") {
      return false;
    }
    const cacheKey = segA < segB ? `${segA}\u0000${segB}` : `${segB}\u0000${segA}`;
    const cached = pairCache.get(cacheKey);
    if (cached !== undefined) return cached;

    const kernelResult = probeKernelEquivalence(segA, segB);
    let equivalent: boolean;
    if (kernelResult !== null) {
      equivalent = kernelResult;
    } else if (caseInsensitive) {
      equivalent = unicodeFullCaseFoldNfd(segA) === unicodeFullCaseFoldNfd(segB);
    } else {
      // Case-sensitive Darwin still applies Unicode canonical equivalence (NFD/NFC).
      equivalent = segA.normalize("NFD") === segB.normalize("NFD");
    }
    pairCache.set(cacheKey, equivalent);
    return equivalent;
  };

  const cleanup = (): void => {
    if (probeRoot !== null) {
      try {
        rmSync(probeRoot, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors.
      }
      probeRoot = null;
    }
  };

  return { areSegmentsEquivalent, cleanup };
}

function scopeSegmentsOverlap(
  segsA: readonly string[],
  segsB: readonly string[],
  areSegmentsEquivalent: (a: string, b: string) => boolean,
): boolean {
  const minLen = Math.min(segsA.length, segsB.length);
  if (minLen === 0) return false;
  for (let i = 0; i < minLen; i += 1) {
    if (!areSegmentsEquivalent(segsA[i]!, segsB[i]!)) {
      return false;
    }
  }
  return true;
}

export function validateManualPlanConstraints(
  realWs: string,
  plan: AutonomousPlanSpec,
  mfHome: string,
  env?: Readonly<Record<string, string | undefined>>,
  options?: { readonly readonlyStrict?: boolean },
): { readonly ok: true } | { readonly ok: false; readonly error: "review_adapter_not_allowed" | "overlapping_write_scopes" | "approval_commit_failed" } {
  const hasInternalReviewer =
    plan.internal_reviewer_adapter_id !== undefined &&
    plan.internal_reviewer_adapter_id !== null &&
    (typeof plan.internal_reviewer_adapter_id !== "string" || plan.internal_reviewer_adapter_id.trim().length > 0);
  const hasExternalReviewer =
    plan.external_reviewer_adapter_id !== undefined &&
    plan.external_reviewer_adapter_id !== null &&
    (typeof plan.external_reviewer_adapter_id !== "string" || plan.external_reviewer_adapter_id.trim().length > 0);
  if (hasInternalReviewer || hasExternalReviewer) {
    return { ok: false, error: "review_adapter_not_allowed" };
  }

  if (!Array.isArray(plan.cards)) {
    return { ok: false, error: "approval_commit_failed" };
  }

  // Probe volume case-sensitivity once per device (zero workspace writes).
  const volumeCaseCache = new Map<bigint, boolean>();
  const getPathVolumeInfo = (absPath: string): { readonly dev: bigint | null; readonly caseInsensitive: boolean } => {
    const existing = findDeepestExistingAncestor(absPath) ?? realWs;
    try {
      const st = lstatSync(existing, { bigint: true });
      const cached = volumeCaseCache.get(st.dev);
      if (cached !== undefined) return { dev: st.dev, caseInsensitive: cached };
      const detected = detectVolumeCaseInsensitive(existing);
      volumeCaseCache.set(st.dev, detected);
      return { dev: st.dev, caseInsensitive: detected };
    } catch {
      return { dev: null, caseInsensitive: process.platform === "win32" || process.platform === "darwin" };
    }
  };
  const wsVol = getPathVolumeInfo(realWs);

  // Q1: Normalize every write-card allowed_paths entry (including symlink parents, target-volume equivalence,
  // AND physical `(dev, ino)` file identities across hardlinks, root/ancestor aliases & internal/external symlinks).
  interface ScopeSegmentEntry {
    readonly segments: readonly string[];
    readonly caseInsensitive: boolean;
    readonly dev: bigint | null;
  }

  const MAX_SCOPE_WALK_DEPTH = 64;
  const MAX_SCOPE_WALK_ENTRIES = 100_000;
  const MAX_SYMLINK_HOPS = 40;
  const MAX_POSIX_RESOLUTION_STEPS = 4096;

  /** POSIX namei-ordered left-to-right path resolution without premature lexical `..` folding.
   * Expands every existing symlink BEFORE evaluating subsequent `..` segments; fails closed (`null`)
   * on `..` after an uncreated component, symlink loops (> 40 hops), non-directory parents (`ENOTDIR`),
   * or unreadable path components. */
  const resolvePathPosixLeftToRight = (baseDir: string, rawPath: string): string | null => {
    if (rawPath.length === 0 || rawPath.includes("\0")) {
      return null;
    }
    const mustEndAsDir = rawPath.endsWith("/") || (sep !== "/" && rawPath.endsWith(sep));
    const splitPath = (p: string): string[] => {
      if (sep === "/") return p.split("/");
      return p.split("/").flatMap((part) => part.split(sep));
    };

    let cur: string;
    let queue: string[];
    if (rawPath.startsWith("/")) {
      cur = "/";
      queue = splitPath(rawPath);
    } else {
      try {
        cur = resolveExistingPathPosixOrder(baseDir);
      } catch {
        return null;
      }
      queue = splitPath(rawPath);
    }

    const missingSuffix: string[] = [];
    let curIsNonDir = false;
    let symlinkHops = 0;
    let steps = 0;

    while (queue.length > 0) {
      steps += 1;
      if (steps > MAX_POSIX_RESOLUTION_STEPS) {
        return null;
      }
      const seg = queue.shift()!;
      if (seg.length === 0 || seg === ".") {
        if (seg === ".") {
          if (curIsNonDir) return null;
          if (missingSuffix.length === 0) {
            try {
              const dotTarget = cur === "/" ? "/." : `${cur}/.`;
              if (!lstatSync(dotTarget).isDirectory()) return null;
            } catch {
              return null;
            }
          }
        }
        continue;
      }
      if (seg === "..") {
        // `..` after an uncreated component cannot be proven (a later symlink there redirects `..`).
        if (missingSuffix.length > 0 || curIsNonDir) {
          return null;
        }
        try {
          const dotTarget = cur === "/" ? "/." : `${cur}/.`;
          if (!lstatSync(dotTarget).isDirectory()) return null;
        } catch {
          return null;
        }
        cur = dirname(cur);
        continue;
      }
      if (curIsNonDir) {
        // Traversing through a regular file / non-directory parent (ENOTDIR).
        return null;
      }
      if (missingSuffix.length > 0) {
        missingSuffix.push(seg);
        continue;
      }

      const nextPath = join(cur, seg);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(nextPath, { bigint: true });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === "ENOENT") {
          missingSuffix.push(seg);
          continue;
        }
        return null;
      }

      if (st.isSymbolicLink()) {
        symlinkHops += 1;
        if (symlinkHops > MAX_SYMLINK_HOPS) {
          return null;
        }
        let linkDest: string;
        try {
          linkDest = readlinkSync(nextPath);
        } catch {
          return null;
        }
        if (linkDest.length === 0 || linkDest.includes("\0")) {
          return null;
        }
        const linkSegs = splitPath(linkDest);
        if (linkDest.endsWith("/") || (sep !== "/" && linkDest.endsWith(sep))) {
          linkSegs.push(".");
        }
        if (linkDest.startsWith("/")) {
          cur = "/";
        }
        queue = [...linkSegs, ...queue];
        continue;
      }

      if (st.isDirectory()) {
        cur = nextPath;
        continue;
      }

      cur = nextPath;
      curIsNonDir = true;
    }

    if (mustEndAsDir && curIsNonDir) {
      return null;
    }

    let curReal: string;
    try {
      curReal = resolveExistingPathPosixOrder(cur);
    } catch {
      return null;
    }
    return missingSuffix.length === 0 ? curReal : join(curReal, ...missingSuffix);
  };

  // Precompute physical (dev, ino) identities for workspace root and every ancestor up to filesystem root
  // so root/ancestor/descendant classification is immune to APFS case-variant or Unicode spelling aliases.
  let wsRootId: string | null = null;
  const wsAndAncestorIds = new Set<string>();
  {
    let cursor = realWs;
    for (let depth = 0; depth < MAX_SCOPE_WALK_DEPTH; depth += 1) {
      try {
        const st = statSync(cursor, { bigint: true });
        const key = `${st.dev}/${st.ino}`;
        if (depth === 0) wsRootId = key;
        wsAndAncestorIds.add(key);
      } catch {
        break;
      }
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  }

  type WorkspacePathRelation =
    | { readonly kind: "root_or_ancestor" }
    | { readonly kind: "inside"; readonly mappedPath: string }
    | { readonly kind: "outside" }
    | { readonly kind: "unverifiable" };

  const classifyPathAgainstWorkspace = (absPath: string): WorkspacePathRelation => {
    if (wsRootId !== null) {
      const trailing: string[] = [];
      let cursor = absPath;
      for (let depth = 0; depth < MAX_SCOPE_WALK_DEPTH; depth += 1) {
        let st: ReturnType<typeof lstatSync> | undefined;
        try {
          st = lstatSync(cursor, { bigint: true });
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null)?.code;
          if (code !== "ENOENT") {
            return { kind: "unverifiable" };
          }
          st = undefined;
        }
        if (st !== undefined) {
          let effectiveSt = st;
          if (st.isSymbolicLink()) {
            try {
              effectiveSt = statSync(cursor, { bigint: true });
            } catch {
              effectiveSt = st;
            }
          }
          const key = `${effectiveSt.dev}/${effectiveSt.ino}`;
          if (key === wsRootId) {
            if (trailing.length === 0) {
              return { kind: "root_or_ancestor" };
            }
            return { kind: "inside", mappedPath: join(realWs, ...trailing) };
          }
          if (wsAndAncestorIds.has(key)) {
            if (trailing.length === 0) {
              return { kind: "root_or_ancestor" };
            }
            return { kind: "outside" };
          }
        }
        const parent = dirname(cursor);
        if (parent === cursor) break;
        trailing.unshift(basename(cursor));
        cursor = parent;
      }
    }
    if (absPath === realWs || isEqualOrWithin(realWs, absPath)) {
      return { kind: "root_or_ancestor" };
    }
    if (isStrictlyWithin(absPath, realWs)) {
      return { kind: "inside", mappedPath: absPath };
    }
    return { kind: "outside" };
  };

  const buildSegmentEntry = (canonicalPath: string): ScopeSegmentEntry | null => {
    const rel = classifyPathAgainstWorkspace(canonicalPath);
    if (rel.kind !== "inside") {
      return null;
    }
    const relFromWs = relative(realWs, rel.mappedPath);
    const rawSegs = relFromWs.split(sep).filter((s) => s.length > 0 && s !== ".");
    if (rawSegs.length === 0 || rawSegs[0] === "..") {
      return null;
    }
    const targetVol = getPathVolumeInfo(rel.mappedPath);
    return {
      segments: rawSegs,
      caseInsensitive: wsVol.caseInsensitive || targetVol.caseInsensitive,
      dev: targetVol.dev ?? wsVol.dev,
    };
  };

  const buildAbsoluteSegmentEntry = (absPath: string): ScopeSegmentEntry | null => {
    const segs = absPath.split(sep).filter((s) => s.length > 0 && s !== ".");
    if (segs.length === 0) {
      return null;
    }
    const targetVol = getPathVolumeInfo(absPath);
    return {
      segments: segs,
      caseInsensitive: targetVol.caseInsensitive,
      dev: targetVol.dev,
    };
  };

  const collectPhysicalScopeEvidence = (
    rootCanonical: string,
    physicalIds: Set<string>,
    extraEntries: ScopeSegmentEntry[],
    externalEntries: ScopeSegmentEntry[],
  ): boolean => {
    const visitedDirs = new Set<string>();
    let visitedCount = 0;

    const visit = (targetPath: string, depth: number): boolean => {
      if (depth > MAX_SCOPE_WALK_DEPTH) return false;
      visitedCount += 1;
      if (visitedCount > MAX_SCOPE_WALK_ENTRIES) return false;

      let lst: ReturnType<typeof lstatSync>;
      try {
        const res = lstatSync(targetPath, { bigint: true, throwIfNoEntry: false });
        if (res === undefined) return true;
        lst = res;
      } catch {
        return false;
      }

      if (lst.isSymbolicLink()) {
        // Resolve EVERY symlink (both existing AND dangling targets) strictly via POSIX left-to-right
        // component resolution (never Node JS realpathSync lexical `..` folding), then classify by
        // physical `(dev, ino)` against workspace root/ancestors and target-volume equivalence.
        let linkRaw: string;
        try {
          linkRaw = readlinkSync(targetPath);
        } catch {
          return false;
        }
        const resolved = resolvePathPosixLeftToRight(dirname(targetPath), linkRaw);
        if (resolved === null) {
          return false;
        }

        let targetSt: ReturnType<typeof lstatSync> | undefined;
        try {
          targetSt = lstatSync(resolved, { bigint: true });
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null)?.code;
          if (code !== "ENOENT") {
            return false;
          }
          targetSt = undefined;
        }

        if (targetSt !== undefined) {
          const targetId = `${targetSt.dev}/${targetSt.ino}`;
          if (wsAndAncestorIds.has(targetId)) {
            return false;
          }
          const rel = classifyPathAgainstWorkspace(resolved);
          if (rel.kind === "root_or_ancestor" || rel.kind === "unverifiable") {
            return false;
          }
          if (rel.kind === "inside") {
            const seg = buildSegmentEntry(rel.mappedPath);
            if (seg === null) return false;
            extraEntries.push(seg);
            if (targetSt.isDirectory()) {
              return visit(rel.mappedPath, depth + 1);
            }
            physicalIds.add(targetId);
            return true;
          }
          physicalIds.add(targetId);
          const extSeg = buildAbsoluteSegmentEntry(resolved);
          if (extSeg === null) return false;
          externalEntries.push(extSeg);
          return true;
        }

        const rel = classifyPathAgainstWorkspace(resolved);
        if (rel.kind === "root_or_ancestor" || rel.kind === "unverifiable") {
          return false;
        }
        if (rel.kind === "inside") {
          const seg = buildSegmentEntry(rel.mappedPath);
          if (seg === null) return false;
          extraEntries.push(seg);
        } else {
          const extSeg = buildAbsoluteSegmentEntry(resolved);
          if (extSeg === null) return false;
          externalEntries.push(extSeg);
        }
        return true;
      }

      if (lst.isDirectory()) {
        const dirKey = `${lst.dev}/${lst.ino}`;
        if (visitedDirs.has(dirKey)) return true;
        visitedDirs.add(dirKey);
        let children: string[];
        try {
          children = readdirSync(targetPath);
        } catch {
          return false;
        }
        for (let idx = 0; idx < children.length; idx += 1) {
          const child = children[idx]!;
          if (child === "." || child === "..") continue;
          if (!visit(join(targetPath, child), depth + 1)) {
            return false;
          }
        }
        return true;
      }

      physicalIds.add(`${lst.dev}/${lst.ino}`);
      return true;
    };

    return visit(rootCanonical, 0);
  };

  const cardScopes: Array<{
    readonly cardId: string;
    readonly entries: readonly ScopeSegmentEntry[];
    readonly physicalIds: ReadonlySet<string>;
    readonly externalEntries: readonly ScopeSegmentEntry[];
  }> = [];
  for (let i = 0; i < plan.cards.length; i += 1) {
    const card = plan.cards[i]!;
    if (!card || typeof card !== "object") {
      return { ok: false, error: "approval_commit_failed" };
    }
    const mode = card.mode ?? "write";
    if (mode !== "write") continue;
    if (!Array.isArray(card.allowed_paths)) {
      return { ok: false, error: "approval_commit_failed" };
    }
    const entries: ScopeSegmentEntry[] = [];
    const physicalIds = new Set<string>();
    const externalEntries: ScopeSegmentEntry[] = [];
    for (let j = 0; j < card.allowed_paths.length; j += 1) {
      const rel = card.allowed_paths[j]!;
      try {
        assertRelPath(rel);
      } catch {
        return { ok: false, error: "overlapping_write_scopes" };
      }
      const canonical = resolvePathPosixLeftToRight(realWs, rel);
      if (canonical === null) {
        return { ok: false, error: "overlapping_write_scopes" };
      }
      const segEntry = buildSegmentEntry(canonical);
      if (segEntry === null) {
        return { ok: false, error: "overlapping_write_scopes" };
      }
      entries.push(segEntry);
      if (!collectPhysicalScopeEvidence(canonical, physicalIds, entries, externalEntries)) {
        return { ok: false, error: "overlapping_write_scopes" };
      }
    }
    cardScopes.push({ cardId: String(card.card_id ?? i), entries, physicalIds, externalEntries });
  }

  const comparators = new Map<string, ReturnType<typeof createVolumeSegmentComparator>>();
  const getComparator = (dev: bigint | null, caseInsensitive: boolean) => {
    const key = `${dev === null ? "null" : dev.toString()}:${caseInsensitive ? "ci" : "cs"}`;
    let comp = comparators.get(key);
    if (!comp) {
      comp = createVolumeSegmentComparator(dev, caseInsensitive, {
        realWs,
        mfHome,
        ...(env !== undefined ? { env } : {}),
        ...(options?.readonlyStrict === true ? { readonlyStrict: true } : {}),
      });
      comparators.set(key, comp);
    }
    return comp;
  };

  try {
    for (let i = 0; i < cardScopes.length; i += 1) {
      const a = cardScopes[i]!;
      for (let j = i + 1; j < cardScopes.length; j += 1) {
        const b = cardScopes[j]!;
        if (a.physicalIds.size > 0 && b.physicalIds.size > 0) {
          const smaller = a.physicalIds.size <= b.physicalIds.size ? a.physicalIds : b.physicalIds;
          const larger = a.physicalIds.size <= b.physicalIds.size ? b.physicalIds : a.physicalIds;
          for (const id of smaller) {
            if (larger.has(id)) {
              return { ok: false, error: "overlapping_write_scopes" };
            }
          }
        }
        for (const extA of a.externalEntries) {
          for (const extB of b.externalEntries) {
            const effectiveCi = extA.caseInsensitive || extB.caseInsensitive;
            const effectiveDev = extA.dev === extB.dev ? extA.dev : extA.dev ?? extB.dev;
            const comp = getComparator(effectiveDev, effectiveCi);
            if (scopeSegmentsOverlap(extA.segments, extB.segments, comp.areSegmentsEquivalent)) {
              return { ok: false, error: "overlapping_write_scopes" };
            }
          }
        }
        for (const entryA of a.entries) {
          for (const entryB of b.entries) {
            const effectiveCi = entryA.caseInsensitive || entryB.caseInsensitive;
            const effectiveDev = entryA.dev === entryB.dev ? entryA.dev : wsVol.dev;
            const comp = getComparator(effectiveDev, effectiveCi);
            if (scopeSegmentsOverlap(entryA.segments, entryB.segments, comp.areSegmentsEquivalent)) {
              return { ok: false, error: "overlapping_write_scopes" };
            }
          }
        }
      }
    }
  } finally {
    for (const comp of comparators.values()) {
      comp.cleanup();
    }
  }

  return { ok: true };
}

function readManualPrincipalAndGrantReadOnly(
  projectDbPath: string,
  manualControlDbPath: string,
  workspaceRealPath: string,
):
  | {
      readonly ok: true;
      readonly grantPrincipal: string;
      readonly grantStatus: "active" | "revoked";
      readonly manualPrincipal: string;
    }
  | { readonly ok: false; readonly reason: string } {
  const projSnap = readSqliteViaConsistentSnapshot(projectDbPath, (db) => {
    if (!tableExists(db, "host_workspace_grants")) return null;
    return (
      (db
        .prepare("SELECT principal, status FROM host_workspace_grants WHERE singleton=1 LIMIT 1")
        .get() as { readonly principal: string; readonly status: "active" | "revoked" } | undefined) ?? null
    );
  });
  if (!projSnap.ok || projSnap.value === null) {
    return { ok: false, reason: projSnap.ok ? "missing_grant" : projSnap.reason };
  }

  const ctrlSnap = readSqliteViaConsistentSnapshot(manualControlDbPath, (db) => {
    if (!tableExists(db, "manual_projects")) return null;
    return (
      (db
        .prepare("SELECT principal FROM manual_projects WHERE workspace_real_path=? LIMIT 1")
        .get(workspaceRealPath) as { readonly principal: string } | undefined) ?? null
    );
  });
  if (!ctrlSnap.ok || ctrlSnap.value === null) {
    return { ok: false, reason: ctrlSnap.ok ? "missing_manual_project" : ctrlSnap.reason };
  }

  return {
    ok: true,
    grantPrincipal: projSnap.value.principal,
    grantStatus: projSnap.value.status,
    manualPrincipal: ctrlSnap.value.principal,
  };
}

/** `milestone-flow approve --workspace W --principal P --plan F [--apply]` */
export function runManualApproveCommand(input: ManualApproveCommandInput): CliCommandOutput {
  const effectiveForbidden =
    input.forbiddenRoots !== undefined
      ? normalizeForbiddenRoots(input.forbiddenRoots)
      : defaultForbiddenRoots(input.env);
  const realWs = resolveWorkspaceDir(input.workspace, effectiveForbidden);
  if (realWs === null) {
    return jsonError("approve", "workspace_invalid");
  }
  if (!isValidPrincipal(input.principal)) {
    return jsonError("approve", "principal_invalid");
  }

  const mfHome = resolveMfHomeTrusted(input.env, realWs, effectiveForbidden);
  if (mfHome === null) {
    return jsonError("approve", "manual_store_unwritable");
  }
  const ns = workspaceProjectNamespace(realWs);

  // Apply terminal gate BEFORE any persistence.
  if (input.apply) {
    const gate = enforceApplyTerminalGate({
      action: "approve",
      realWs,
      principal: input.principal,
      mfHome,
      namespace: ns,
      env: input.env,
      promptText: `Approve manual plan ${input.planPath} for ${realWs}. Type 'yes' to confirm: `,
    });
    if (!gate.ok) {
      return gate.output;
    }
  }

  const modeCheck = inspectWorkspaceModeConsistencyReadOnly({
    workspaceRealPath: realWs,
    mfHome,
    env: input.env,
    forbiddenRoots: effectiveForbidden,
  });
  if (modeCheck.status === "occupancy_unverifiable") {
    return jsonError("approve", "occupancy_unverifiable");
  }
  if (modeCheck.status === "service") {
    return jsonError("approve", "workspace_managed_by_service");
  }
  if (modeCheck.status === "init_incomplete") {
    return jsonError("approve", "init_incomplete");
  }
  if (modeCheck.status !== "manual_active") {
    return jsonError("approve", "mode_mismatch");
  }

  const projectDbPath = join(realWs, ".milestone-flow", "state.sqlite");
  const grantInfo = readManualPrincipalAndGrantReadOnly(
    projectDbPath,
    modeCheck.manualControlDbPath,
    realWs,
  );
  if (!grantInfo.ok) {
    return jsonError("approve", "mode_mismatch");
  }
  if (
    grantInfo.grantPrincipal !== input.principal ||
    grantInfo.manualPrincipal !== input.principal
  ) {
    return jsonError("approve", "principal_mismatch");
  }

  if (input.apply && !checkManualStoreWritable(mfHome, ns, true)) {
    return jsonError("approve", "manual_store_unwritable");
  }

  // Resolve and parse plan file (read-only, non-blocking fd-bound bounded read).
  const MAX_PLAN_FILE_BYTES = 16 * 1024 * 1024;
  let realPlanPath: string;
  let planSpec: AutonomousPlanSpec;
  let planFd = -1;
  try {
    realPlanPath = resolveExistingPathPosixOrder(input.planPath);
    planFd = openSync(realPlanPath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const st = fstatSync(planFd);
    if (!st.isFile() || st.size > MAX_PLAN_FILE_BYTES) {
      return jsonError("approve", "approval_commit_failed");
    }
    const chunks: Buffer[] = [];
    const chunkBuf = Buffer.alloc(65536);
    let total = 0;
    while (true) {
      const n = readSync(planFd, chunkBuf, 0, chunkBuf.length, total);
      if (n <= 0) break;
      total += n;
      if (total > MAX_PLAN_FILE_BYTES) {
        return jsonError("approve", "approval_commit_failed");
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, n)));
    }
    const planText = (chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total)).toString("utf8");
    const raw = JSON.parse(planText) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return jsonError("approve", "approval_commit_failed");
    }
    planSpec = raw as AutonomousPlanSpec;
  } catch {
    return jsonError("approve", "approval_commit_failed");
  } finally {
    if (planFd >= 0) {
      try {
        closeSync(planFd);
      } catch {
        // Ignore close errors.
      }
    }
  }

  const manualConstraints = validateManualPlanConstraints(realWs, planSpec, mfHome, input.env);
  if (!manualConstraints.ok) {
    return jsonError("approve", manualConstraints.error);
  }

  const sessionRef = `manual-cli:${input.principal}`;
  let normalized: ReturnType<typeof normalizeAutonomousPlan>;
  try {
    normalized = normalizeAutonomousPlan(modeCheck.projectId, planSpec, input.principal, sessionRef);
  } catch {
    return jsonError("approve", "approval_commit_failed");
  }

  const cardsPreview = normalized.cards.map((c) => ({
    card_id: c.card_id,
    allowed_paths: [...c.allowed_paths],
    depends_on: [...c.depends_on],
    extra_readonly_paths: Array.isArray(c.extra_readonly_paths) ? [...c.extra_readonly_paths] : [],
    checks: c.checks,
  }));

  if (!input.apply) {
    return jsonSuccess({
      action: "approve",
      applied: false,
      workspace: realWs,
      principal: input.principal,
      plan_path: realPlanPath,
      plan_digest: normalized.plan_digest,
      budget_limit_units: normalized.budget_limit_units,
      cards: cardsPreview,
    });
  }

  const deterministicApprovalId = `manual-${createHash("sha256")
    .update(canonicalStringify({ project_id: modeCheck.projectId, plan_digest: normalized.plan_digest }), "utf8")
    .digest("hex")
    .slice(0, 32)}`;

  type ApproveCommitOutcome =
    | { readonly ok: true; readonly result: ReturnType<typeof approveAndStartPlan> }
    | { readonly ok: false; readonly error: string };

  const locked = withManualWriteLockSync<ApproveCommitOutcome>(
    modeCheck.manualControlRoot,
    realWs,
    () => {
      let projectDb: Database.Database | null = null;
      let manualControlDb: Database.Database | null = null;
      try {
        projectDb = openCompatSqlite(projectDbPath, { readonly: false, busyTimeoutMs: MANUAL_WRITE_LOCK_TIMEOUT_MS });
        projectDb.exec(`PRAGMA busy_timeout = ${MANUAL_WRITE_LOCK_TIMEOUT_MS};`);
        projectDb.exec("PRAGMA foreign_keys = ON;");
        manualControlDb = openCompatSqlite(modeCheck.manualControlDbPath, {
          readonly: false,
          busyTimeoutMs: MANUAL_WRITE_LOCK_TIMEOUT_MS,
        });
        manualControlDb.exec(`PRAGMA busy_timeout = ${MANUAL_WRITE_LOCK_TIMEOUT_MS};`);

        // Re-check manual control maintenance gate.
        if (tableExists(manualControlDb, "maintenance")) {
          const m = manualControlDb
            .prepare("SELECT phase FROM maintenance WHERE singleton=1 LIMIT 1")
            .get() as { readonly phase: string } | undefined;
          if (m && m.phase !== "idle") {
            return { ok: false, error: "manual_store_unwritable" };
          }
        }

        // Reject approving a different plan while another unfinished run is active.
        if (tableExists(projectDb, "runs")) {
          const conflicting = projectDb
            .prepare(
              `SELECT run_id, approval_id FROM runs
               WHERE project_id=? AND intent IN ('running', 'paused') AND approval_id <> ?
               LIMIT 1`,
            )
            .get(modeCheck.projectId, deterministicApprovalId) as
            | { readonly run_id: string; readonly approval_id: string }
            | undefined;
          if (conflicting) {
            return { ok: false, error: "active_run_exists" };
          }
        }

        const approved = approveAndStartPlan({
          project_db: projectDb,
          control_db: manualControlDb,
          project_id: modeCheck.projectId,
          approval_id: deterministicApprovalId,
          actor_ref: input.principal,
          session_ref: sessionRef,
          plan: planSpec,
          require_atomic_approval_event: true,
          readonly_completion_only_dependencies: true,
        });

        return { ok: true, result: approved };
      } catch {
        return { ok: false, error: "approval_commit_failed" };
      } finally {
        if (manualControlDb !== null) {
          try {
            manualControlDb.close();
          } catch {
            // Ignore close failure.
          }
        }
        if (projectDb !== null) {
          try {
            projectDb.close();
          } catch {
            // Ignore close failure.
          }
        }
      }
    },
  );

  if (!locked.ok) {
    return jsonError("approve", "manual_store_unwritable");
  }
  if (!locked.value.ok) {
    return jsonError("approve", locked.value.error);
  }

  const res = locked.value.result;
  return jsonSuccess({
    action: "approve",
    applied: true,
    workspace: realWs,
    principal: input.principal,
    plan_path: realPlanPath,
    plan_digest: res.plan_digest,
    budget_limit_units: normalized.budget_limit_units,
    cards: cardsPreview,
    run_id: res.run_id,
    approval_id: res.approval_id,
    snapshot_id: res.snapshot_id,
    created: res.created,
  });
}

/** `milestone-flow revoke --workspace W --principal P [--apply]` */
export function runManualRevokeCommand(input: ManualRevokeCommandInput): CliCommandOutput {
  const effectiveForbidden =
    input.forbiddenRoots !== undefined
      ? normalizeForbiddenRoots(input.forbiddenRoots)
      : defaultForbiddenRoots(input.env);
  const realWs = resolveWorkspaceDir(input.workspace, effectiveForbidden);
  if (realWs === null) {
    return jsonError("revoke", "workspace_invalid");
  }
  if (!isValidPrincipal(input.principal)) {
    return jsonError("revoke", "principal_invalid");
  }

  const mfHome = resolveMfHomeTrusted(input.env, realWs, effectiveForbidden);
  if (mfHome === null) {
    return jsonError("revoke", "manual_store_unwritable");
  }
  const ns = workspaceProjectNamespace(realWs);

  // Apply terminal gate BEFORE any persistence.
  if (input.apply) {
    const gate = enforceApplyTerminalGate({
      action: "revoke",
      realWs,
      principal: input.principal,
      mfHome,
      namespace: ns,
      env: input.env,
      promptText: `Revoke host workspace grant for ${realWs} (${input.principal}). Type 'yes' to confirm: `,
    });
    if (!gate.ok) {
      return gate.output;
    }
  }

  const modeCheck = inspectWorkspaceModeConsistencyReadOnly({
    workspaceRealPath: realWs,
    mfHome,
    env: input.env,
    forbiddenRoots: effectiveForbidden,
  });
  if (modeCheck.status === "occupancy_unverifiable") {
    return jsonError("revoke", "occupancy_unverifiable");
  }
  if (modeCheck.status === "service") {
    return jsonError("revoke", "workspace_managed_by_service");
  }
  if (modeCheck.status === "init_incomplete") {
    return jsonError("revoke", "init_incomplete");
  }
  if (modeCheck.status !== "manual_active") {
    return jsonError("revoke", "mode_mismatch");
  }

  const projectDbPath = join(realWs, ".milestone-flow", "state.sqlite");
  const grantInfo = readManualPrincipalAndGrantReadOnly(
    projectDbPath,
    modeCheck.manualControlDbPath,
    realWs,
  );
  if (!grantInfo.ok) {
    return jsonError("revoke", "mode_mismatch");
  }
  if (
    grantInfo.grantPrincipal !== input.principal ||
    grantInfo.manualPrincipal !== input.principal
  ) {
    return jsonError("revoke", "principal_mismatch");
  }

  if (!input.apply) {
    return jsonSuccess({
      action: "revoke",
      applied: false,
      workspace: realWs,
      principal: input.principal,
      grant_status: grantInfo.grantStatus,
      next_grant_status: "revoked",
    });
  }

  if (!checkManualStoreWritable(mfHome, ns, true)) {
    return jsonError("revoke", "manual_store_unwritable");
  }

  const locked = withManualWriteLockSync<boolean>(modeCheck.manualControlRoot, realWs, () => {
    let projectDb: Database.Database | null = null;
    try {
      projectDb = openCompatSqlite(projectDbPath, { readonly: false, busyTimeoutMs: MANUAL_WRITE_LOCK_TIMEOUT_MS });
      projectDb.exec(`PRAGMA busy_timeout = ${MANUAL_WRITE_LOCK_TIMEOUT_MS};`);
      const nowIso = new Date().toISOString();
      atomic(projectDb, () => {
        projectDb!
          .prepare("UPDATE host_workspace_grants SET status='revoked', updated_at=? WHERE singleton=1 AND principal=?")
          .run(nowIso, input.principal);
      });
      return true;
    } finally {
      if (projectDb !== null) {
        try {
          projectDb.close();
        } catch {
          // Ignore close failure.
        }
      }
    }
  });

  if (!locked.ok || !locked.value) {
    return jsonError("revoke", "manual_store_unwritable");
  }

  return jsonSuccess({
    action: "revoke",
    applied: true,
    workspace: realWs,
    principal: input.principal,
    grant_status: "revoked",
    next_grant_status: "revoked",
  });
}

interface StoredManualReviewRequestRow {
  readonly request_id: string;
  readonly project_id: string;
  readonly run_id: string;
  readonly card_id: string;
  readonly step_id: string;
  readonly package_id: string;
  readonly attempt_id: string;
  readonly submission_id: string;
  readonly candidate_digest: string;
  readonly verification_input_digest: string;
  readonly scope_paths_json: string;
  readonly extra_readonly_paths_json: string;
  readonly status: "pending" | "superseded" | "passed" | "changes_requested" | "cancelled";
  readonly superseded_by_request_id: string | null;
  readonly requested_at: string;
  readonly decided_at: string | null;
}

function compareTextCodeUnit(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function verifyLockInternalManualGrantAndMaintenance(
  projectDb: Database.Database,
  manualControlDb: Database.Database,
  realWs: string,
  principal: string,
): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  if (!tableExists(projectDb, "host_workspace_grants") || !tableExists(manualControlDb, "manual_projects")) {
    return { ok: false, error: "mode_mismatch" };
  }
  const grant = projectDb
    .prepare("SELECT principal, status FROM host_workspace_grants WHERE singleton=1 LIMIT 1")
    .get() as { readonly principal: string; readonly status: string } | undefined;
  const mp = manualControlDb
    .prepare("SELECT principal FROM manual_projects WHERE workspace_real_path=? LIMIT 1")
    .get(realWs) as { readonly principal: string } | undefined;
  if (!grant || !mp) {
    return { ok: false, error: "mode_mismatch" };
  }
  if (grant.principal !== principal || mp.principal !== principal) {
    return { ok: false, error: "principal_mismatch" };
  }
  if (grant.status !== "active") {
    return { ok: false, error: "grant_revoked" };
  }
  if (tableExists(manualControlDb, "maintenance")) {
    const maint = manualControlDb
      .prepare("SELECT phase FROM maintenance WHERE singleton=1 LIMIT 1")
      .get() as { readonly phase: string } | undefined;
    if (maint && maint.phase !== "idle") {
      return { ok: false, error: "manual_store_unwritable" };
    }
  }
  return { ok: true };
}

type ManualCheckIsolationMode =
  | "not_required"
  | "macos_seatbelt"
  | "container_docker"
  | "container_podman"
  | "wsl2_docker"
  | "wsl2_podman";

function getPackageIntegrationChecks(
  plan: StoredAutonomousPlanBody,
  packageId: string,
):
  | { readonly ok: true; readonly checks: readonly CheckCommandSpec[] }
  | { readonly ok: false; readonly error: "invalid_plan_package_checks" } {
  const pkg = (plan.package_specs ?? []).find((p) => p.package_id === packageId);
  if (pkg === undefined || pkg.integration_checks === undefined || pkg.integration_checks === null) {
    return { ok: true, checks: [] };
  }
  if (!Array.isArray(pkg.integration_checks)) {
    return { ok: false, error: "invalid_plan_package_checks" };
  }
  return { ok: true, checks: pkg.integration_checks };
}

type IsolatedChecksOutcome =
  | { readonly ok: true; readonly results: readonly CheckRunResult[]; readonly isolationMode: ManualCheckIsolationMode }
  | {
      readonly ok: false;
      readonly kind: "preflight";
      readonly error: string;
      readonly extra?: Record<string, unknown>;
    }
  | {
      readonly ok: false;
      readonly kind: "check_failed";
      readonly results: readonly CheckRunResult[];
      readonly failedChecks: readonly CheckRunResult[];
      readonly timedOut: boolean;
      readonly isolationMode: ManualCheckIsolationMode;
    };

export async function runIsolatedManualChecks(args: {
  readonly realWs: string;
  readonly manualControlRoot: string;
  readonly mfHome: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly frozenSnap: ManualFullWorkspaceSnapshot;
  readonly checks: readonly CheckCommandSpec[];
  readonly platform?: string;
  readonly checkImage?: string;
  readonly checkRuntime?: ContainerRuntime;
  readonly wslDistro?: string;
  readonly planCheckRuntime?: ManualCheckRuntimeSpec;
  readonly containerExecutor?: ContainerProcessExecutor;
  readonly wslExecutor?: WslProcessExecutor;
}): Promise<IsolatedChecksOutcome> {
  if (args.checks.length === 0) {
    return { ok: true, results: [], isolationMode: "not_required" };
  }

  // Preflight 1: Strict network_policy === 'none' ONLY (0 child processes).
  for (let i = 0; i < args.checks.length; i += 1) {
    const spec = args.checks[i]!;
    if (spec.network_policy !== undefined && spec.network_policy !== "none") {
      return {
        ok: false,
        kind: "preflight",
        error: "unsupported_network_policy",
        extra: { check_id: spec.id, network_policy: spec.network_policy },
      };
    }
  }

  // Preflight 2: Platform & container isolation routing (0 child processes on invalid/missing config).
  const effectivePlatform = args.platform ?? process.platform;
  if (args.checkImage !== undefined && !isPinnedImageRef(args.checkImage)) {
    return {
      ok: false,
      kind: "preflight",
      error: "check_isolation_unavailable",
      extra: { platform: effectivePlatform, reason: "invalid_container_image" },
    };
  }
  if (args.checkRuntime !== undefined && !isValidContainerRuntime(args.checkRuntime)) {
    return {
      ok: false,
      kind: "preflight",
      error: "check_isolation_unavailable",
      extra: { platform: effectivePlatform, reason: "invalid_container_runtime" },
    };
  }
  if (args.wslDistro !== undefined && !isValidWslDistroName(args.wslDistro)) {
    return {
      ok: false,
      kind: "preflight",
      error: "check_isolation_unavailable",
      extra: { platform: effectivePlatform, reason: "invalid_distro" },
    };
  }

  const useContainer =
    effectivePlatform === "linux" ||
    effectivePlatform === "win32" ||
    args.checkImage !== undefined ||
    args.checkRuntime !== undefined ||
    args.containerExecutor !== undefined;

  if (useContainer) {
    const effectiveImage = args.checkImage ?? args.planCheckRuntime?.container_image;
    if (effectiveImage === undefined || !isPinnedImageRef(effectiveImage)) {
      return {
        ok: false,
        kind: "preflight",
        error: "check_isolation_unavailable",
        extra: {
          platform: effectivePlatform,
          reason: effectiveImage === undefined ? "container_image_required" : "invalid_container_image",
        },
      };
    }
    const effectiveRuntime: ContainerRuntime = args.checkRuntime ?? args.planCheckRuntime?.runtime ?? "docker";
    if (!isValidContainerRuntime(effectiveRuntime)) {
      return {
        ok: false,
        kind: "preflight",
        error: "check_isolation_unavailable",
        extra: { platform: effectivePlatform, reason: "invalid_container_runtime" },
      };
    }

    // Pure in-memory POSIX symlink chain validation BEFORE probing any container runtime (0 child processes).
    const linkValidation = validateFrozenSnapshotSymlinks(args.realWs, args.frozenSnap);
    if (!linkValidation.ok) {
      return {
        ok: false,
        kind: "preflight",
        error: "check_snapshot_unsafe_symlink",
        extra: { path: linkValidation.path, target: linkValidation.target },
      };
    }

    let mountTarget: ContainerMountTarget = "local";
    let execFn: ContainerProcessExecutor | undefined = args.containerExecutor;
    if (effectivePlatform === "win32") {
      const wslReadiness = probeWsl2ContainerReadiness({
        ...(args.wslDistro !== undefined ? { distro: args.wslDistro } : {}),
        runtime: effectiveRuntime,
        ...(args.wslExecutor !== undefined ? { wslExecutor: args.wslExecutor } : {}),
      });
      if (!wslReadiness.available) {
        return {
          ok: false,
          kind: "preflight",
          error: "check_isolation_unavailable",
          extra: {
            platform: effectivePlatform,
            reason: wslReadiness.reason,
            runtime: effectiveRuntime,
          },
        };
      }
      mountTarget = "wsl2";
      execFn =
        args.containerExecutor ??
        createWsl2ContainerExecutor({
          distro: wslReadiness.distro,
          runtime: effectiveRuntime,
          ...(args.wslExecutor !== undefined ? { wslExecutor: args.wslExecutor } : {}),
        });
    }

    const mat = materializeManualVerificationSnapshot(
      args.manualControlRoot,
      args.realWs,
      args.frozenSnap,
      { containerMountMode: true },
    );
    if (!mat.ok) {
      return {
        ok: false,
        kind: "preflight",
        error: "check_snapshot_unsafe_symlink",
        extra: { path: mat.path, target: mat.target },
      };
    }

    const activeIsolationMode: ManualCheckIsolationMode =
      effectivePlatform === "win32"
        ? effectiveRuntime === "podman"
          ? "wsl2_podman"
          : "wsl2_docker"
        : effectiveRuntime === "podman"
          ? "container_podman"
          : "container_docker";

    const results: CheckRunResult[] = [];
    try {
      for (let i = 0; i < args.checks.length; i += 1) {
        const spec = args.checks[i]!;
        const containerExecutable = remapWorkspacePathForContainer(spec.executable, args.realWs, "/workspace");
        const timeoutMs = Math.min(
          Math.max(CONTAINER_TIMEOUT_MIN_MS, Math.floor((spec.timeout_seconds ?? 60) * 1000)),
          CONTAINER_TIMEOUT_MAX_MS,
        );
        const containerName = `mf-chk-${randomUUID().replaceAll("-", "").slice(0, 16)}`;
        const out = runHardenedContainerCheck(
          {
            runtime: effectiveRuntime,
            mountTarget,
            networkPolicy: "none",
            image: effectiveImage,
            workspacePath: mat.snapshotDir,
            argv: [containerExecutable, ...spec.argv],
            timeoutMs,
            containerName,
            env: args.env,
          },
          execFn,
        );
        if (!out.ok) {
          if (out.reason === "timeout") {
            if (!out.cleanupConfirmed) {
              return {
                ok: false,
                kind: "preflight",
                error: "check_isolation_unavailable",
                extra: {
                  platform: effectivePlatform,
                  reason: "container_cleanup_unconfirmed",
                  runtime: effectiveRuntime,
                  check_id: spec.id,
                },
              };
            }
            const timedOutRes: CheckRunResult = {
              check_id: spec.id,
              passed: false,
              sandbox_applied: true,
              exit_code: null,
              signal: "SIGKILL",
              timed_out: true,
              duration_ms: timeoutMs,
              stdout_excerpt: "",
              stderr_excerpt: "check timed out in isolated container (cleanup confirmed)",
            };
            results.push(timedOutRes);
            return {
              ok: false,
              kind: "check_failed",
              results,
              failedChecks: [timedOutRes],
              timedOut: true,
              isolationMode: activeIsolationMode,
            };
          }
          if (out.reason === "unsupported_network_policy") {
            return {
              ok: false,
              kind: "preflight",
              error: "unsupported_network_policy",
              extra: { check_id: spec.id, network_policy: spec.network_policy },
            };
          }
          return {
            ok: false,
            kind: "preflight",
            error: "check_isolation_unavailable",
            extra: {
              platform: effectivePlatform,
              reason: out.reason,
              runtime: effectiveRuntime,
            },
          };
        }
        const checkRes: CheckRunResult = {
          check_id: spec.id,
          passed: out.exitCode === 0,
          sandbox_applied: true,
          exit_code: out.exitCode,
          signal: null,
          timed_out: false,
          duration_ms: out.durationMs,
          stdout_excerpt: out.outputExcerpt,
          stderr_excerpt: "",
        };
        results.push(checkRes);
        if (!checkRes.passed) {
          return {
            ok: false,
            kind: "check_failed",
            results,
            failedChecks: [checkRes],
            timedOut: false,
            isolationMode: activeIsolationMode,
          };
        }
      }
      return { ok: true, results, isolationMode: activeIsolationMode };
    } finally {
      mat.cleanup();
    }
  }

  if (effectivePlatform !== "darwin") {
    return {
      ok: false,
      kind: "preflight",
      error: "check_isolation_unavailable",
      extra: { platform: effectivePlatform, reason: "platform_isolation_not_enabled" },
    };
  }

  // Preflight 3: Seatbelt binary presence (0 child processes).
  if (!existsSync("/usr/bin/sandbox-exec")) {
    return {
      ok: false,
      kind: "preflight",
      error: "check_isolation_unavailable",
      extra: { platform: effectivePlatform, reason: "seatbelt_unavailable" },
    };
  }

  // Preflight 4: Pure in-memory POSIX symlink chain validation (0 child processes).
  const linkValidation = validateFrozenSnapshotSymlinks(args.realWs, args.frozenSnap);
  if (!linkValidation.ok) {
    return {
      ok: false,
      kind: "preflight",
      error: "check_snapshot_unsafe_symlink",
      extra: { path: linkValidation.path, target: linkValidation.target },
    };
  }

  // Preflight 5: Live Seatbelt probe (at most 1 probe child: /usr/bin/sandbox-exec ... /usr/bin/true).
  if (!isMacSeatbeltAvailable(true)) {
    return {
      ok: false,
      kind: "preflight",
      error: "check_isolation_unavailable",
      extra: { platform: effectivePlatform, reason: "seatbelt_unavailable" },
    };
  }

  const mat = materializeManualVerificationSnapshot(
    args.manualControlRoot,
    args.realWs,
    args.frozenSnap,
  );
  if (!mat.ok) {
    return {
      ok: false,
      kind: "preflight",
      error: "check_snapshot_unsafe_symlink",
      extra: { path: mat.path, target: mat.target },
    };
  }

  const deniedReadCandidates: string[] = [
    args.realWs,
    join(args.mfHome, "config"),
    join(args.mfHome, "logs"),
    join(args.manualControlRoot, "write.sqlite"),
    join(args.manualControlRoot, "write.sqlite-wal"),
    join(args.manualControlRoot, "write.sqlite-shm"),
  ];
  const userHome = resolveUserHome(args.env);
  if (userHome !== null) {
    deniedReadCandidates.push(join(userHome, ".milestone-flow", "control-occupancy"));
  }
  const deniedReads = deniedReadCandidates.filter(
    (p) => !isEqualOrWithin(mat.snapshotDir, p),
  );

  const formalPrefix = args.realWs.endsWith("/") ? args.realWs : `${args.realWs}/`;
  const results: CheckRunResult[] = [];

  try {
    for (let i = 0; i < args.checks.length; i += 1) {
      const spec = args.checks[i]!;
      const remappedExecutable = spec.executable.startsWith(formalPrefix)
        ? join(mat.snapshotDir, spec.executable.slice(formalPrefix.length))
        : spec.executable;
      const res = await runDeterministicCheck(
        mat.snapshotDir,
        {
          ...spec,
          executable: remappedExecutable,
          network_policy: "none",
        },
        {
          mode: "readOnly",
          control_root: args.manualControlRoot,
          denied_read_paths: deniedReads,
          denied_write_paths: [args.realWs],
          allow_unsandboxed_when_nested: false,
        },
      );
      results.push(res);
      if (!res.passed) {
        return {
          ok: false,
          kind: "check_failed",
          results,
          failedChecks: [res],
          timedOut: res.timed_out,
          isolationMode: "macos_seatbelt",
        };
      }
    }
    return { ok: true, results, isolationMode: "macos_seatbelt" };
  } catch (err) {
    if (err instanceof ProtocolError && err.code === "UNSUPPORTED_CAPABILITY") {
      return {
        ok: false,
        kind: "preflight",
        error: "check_isolation_unavailable",
        extra: { platform: effectivePlatform, reason: "seatbelt_unavailable" },
      };
    }
    throw err;
  } finally {
    mat.cleanup();
  }
}

/** `milestone-flow review --workspace W --principal P [--card C] [--request-id R] (--pass | --changes <text>) [--apply]` */
export async function runManualReviewCommand(
  input: ManualReviewCommandInput,
): Promise<CliCommandOutput> {
  const effectiveForbidden =
    input.forbiddenRoots !== undefined
      ? normalizeForbiddenRoots(input.forbiddenRoots)
      : defaultForbiddenRoots(input.env);
  const realWs = resolveWorkspaceDir(input.workspace, effectiveForbidden);
  if (realWs === null) {
    return jsonError("review", "workspace_invalid");
  }
  if (!isValidPrincipal(input.principal)) {
    return jsonError("review", "principal_invalid");
  }

  const mfHome = resolveMfHomeTrusted(input.env, realWs, effectiveForbidden);
  if (mfHome === null) {
    return jsonError("review", "manual_store_unwritable");
  }
  const ns = workspaceProjectNamespace(realWs);

  // Check agent environment markers & interactive TTY BEFORE any DB access on --apply (records refusal audit).
  if (input.apply) {
    const preGate = checkApplyTerminalEnvAndTty({
      action: "review",
      realWs,
      principal: input.principal,
      mfHome,
      namespace: ns,
      env: input.env,
    });
    if (!preGate.ok) {
      return preGate.output;
    }
  }

  const modeCheck = inspectWorkspaceModeConsistencyReadOnly({
    workspaceRealPath: realWs,
    mfHome,
    env: input.env,
    forbiddenRoots: effectiveForbidden,
  });
  if (modeCheck.status === "occupancy_unverifiable") {
    return jsonError("review", "occupancy_unverifiable");
  }
  if (modeCheck.status === "service") {
    return jsonError("review", "workspace_managed_by_service");
  }
  if (modeCheck.status === "init_incomplete") {
    return jsonError("review", "init_incomplete");
  }
  if (modeCheck.status !== "manual_active") {
    return jsonError("review", "mode_mismatch");
  }

  const projectDbPath = join(realWs, ".milestone-flow", "state.sqlite");
  const grantInfo = readManualPrincipalAndGrantReadOnly(
    projectDbPath,
    modeCheck.manualControlDbPath,
    realWs,
  );
  if (!grantInfo.ok) {
    return jsonError("review", "mode_mismatch");
  }
  if (
    grantInfo.grantPrincipal !== input.principal ||
    grantInfo.manualPrincipal !== input.principal
  ) {
    return jsonError("review", "principal_mismatch");
  }
  if (grantInfo.grantStatus !== "active") {
    return jsonError("review", "grant_revoked");
  }

  if (input.apply && !checkManualStoreWritable(mfHome, ns, true)) {
    return jsonError("review", "manual_store_unwritable");
  }

  type ReadOnlyReviewInspect =
    | {
        readonly ok: false;
        readonly error: string;
        readonly extra?: Record<string, unknown>;
      }
    | {
        readonly ok: true;
        readonly runId: string;
        readonly plan: StoredAutonomousPlanBody;
        readonly req: StoredManualReviewRequestRow;
        readonly filesJson: unknown[];
      };

  const snapInspect = readSqliteViaConsistentSnapshot<ReadOnlyReviewInspect>(projectDbPath, (db) => {
    if (!tableExists(db, "runs")) {
      return { ok: false, error: "no_pending_review" };
    }
    const run = db
      .prepare(
        `SELECT run_id, intent, frozen_body
         FROM runs
         WHERE project_id=?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(modeCheck.projectId) as
      | { readonly run_id: string; readonly intent: string; readonly frozen_body: string }
      | undefined;
    if (!run || run.intent !== "running") {
      return { ok: false, error: "no_pending_review" };
    }
    if (!tableExists(db, "manual_review_requests")) {
      return { ok: false, error: "no_pending_review" };
    }

    let reqRow: StoredManualReviewRequestRow | undefined;
    if (input.requestId !== undefined) {
      const found = db
        .prepare("SELECT * FROM manual_review_requests WHERE run_id=? AND request_id=? LIMIT 1")
        .get(run.run_id, input.requestId) as StoredManualReviewRequestRow | undefined;
      if (!found || (input.cardId !== undefined && found.card_id !== input.cardId)) {
        return { ok: false, error: "review_request_not_found" };
      }
      if (found.status === "superseded") {
        return {
          ok: false,
          error: "review_request_superseded",
          extra: { superseded_by_request_id: found.superseded_by_request_id },
        };
      }
      if (found.status !== "pending") {
        return { ok: false, error: "review_request_not_pending" };
      }
      reqRow = found;
    } else if (input.cardId !== undefined) {
      const found = db
        .prepare("SELECT * FROM manual_review_requests WHERE run_id=? AND card_id=? AND status='pending' LIMIT 1")
        .get(run.run_id, input.cardId) as StoredManualReviewRequestRow | undefined;
      if (!found) {
        return { ok: false, error: "no_pending_review" };
      }
      reqRow = found;
    } else {
      const pendingRows = db
        .prepare("SELECT * FROM manual_review_requests WHERE run_id=? AND status='pending' ORDER BY card_id ASC")
        .all(run.run_id) as StoredManualReviewRequestRow[];
      if (pendingRows.length === 0) {
        return { ok: false, error: "no_pending_review" };
      }
      if (pendingRows.length > 1) {
        return {
          ok: false,
          error: "ambiguous_pending_review",
          extra: { pending_cards: pendingRows.map((r) => r.card_id) },
        };
      }
      reqRow = pendingRows[0]!;
    }

    const plan = JSON.parse(run.frozen_body) as StoredAutonomousPlanBody;
    const subRow = tableExists(db, "mcp_candidate_submissions")
      ? (db
          .prepare("SELECT files_json FROM mcp_candidate_submissions WHERE submission_id=? LIMIT 1")
          .get(reqRow.submission_id) as { readonly files_json: string } | undefined)
      : undefined;
    const filesJson = subRow ? (JSON.parse(subRow.files_json) as unknown[]) : [];
    return { ok: true, runId: run.run_id, plan, req: reqRow, filesJson };
  });

  if (!snapInspect.ok) {
    return jsonError("review", "mode_mismatch");
  }
  if (!snapInspect.value.ok) {
    return jsonError("review", snapInspect.value.error, snapInspect.value.extra);
  }

  const { runId, plan, req, filesJson } = snapInspect.value;
  const cardSpec = plan.cards.find((c) => c.card_id === req.card_id || c.step_id === req.step_id);
  if (!cardSpec) {
    return jsonError("review", "review_request_not_found");
  }

  const reqScopePaths = JSON.parse(req.scope_paths_json) as string[];
  const extraReadonlyPaths = Array.isArray(cardSpec.extra_readonly_paths)
    ? [...cardSpec.extra_readonly_paths]
    : [];
  const pkgChecksRes = getPackageIntegrationChecks(plan, cardSpec.package_id);
  if (!pkgChecksRes.ok) {
    return jsonError("review", pkgChecksRes.error);
  }
  const pkgIntegrationChecks = pkgChecksRes.checks;

  // Strictly read-only preview (ZERO writes, ZERO audit, ZERO child processes!).
  if (!input.apply) {
    let drifted = false;
    let driftReason: string | null = null;
    try {
      const live = captureLiveSnapshotForManualSubmission(realWs, cardSpec, reqScopePaths);
      if (
        live.candidate_digest !== req.candidate_digest ||
        live.verification_input_digest !== req.verification_input_digest
      ) {
        drifted = true;
        driftReason = "CANDIDATE_DRIFTED";
      }
    } catch {
      drifted = true;
      driftReason = "CANDIDATE_DRIFTED";
    }

    const hasAnyChecks = cardSpec.checks.length > 0 || pkgIntegrationChecks.length > 0;
    const effectivePlatform = input.platform ?? process.platform;
    const effectiveCheckImage = input.checkImage ?? plan.check_runtime?.container_image;
    const effectiveCheckRuntime = input.checkRuntime ?? plan.check_runtime?.runtime ?? "docker";
    const wantsContainer =
      effectivePlatform === "linux" ||
      effectivePlatform === "win32" ||
      input.checkImage !== undefined ||
      input.checkRuntime !== undefined;
    const isolationMode = !hasAnyChecks
      ? "not_required"
      : wantsContainer
        ? effectiveCheckImage !== undefined && isPinnedImageRef(effectiveCheckImage)
          ? effectivePlatform === "win32"
            ? `wsl2_${effectiveCheckRuntime}`
            : `container_${effectiveCheckRuntime}`
          : "unavailable"
        : effectivePlatform === "darwin"
          ? "macos_seatbelt"
          : "unavailable";

    return jsonSuccess({
      action: "review",
      applied: false,
      decision: input.decision,
      workspace: realWs,
      principal: input.principal,
      run_id: runId,
      card_id: req.card_id,
      step_id: req.step_id,
      package_id: req.package_id,
      attempt_id: req.attempt_id,
      submission_id: req.submission_id,
      request_id: req.request_id,
      candidate_digest: req.candidate_digest,
      verification_input_digest: req.verification_input_digest,
      allowed_paths: [...cardSpec.allowed_paths],
      extra_readonly_paths: extraReadonlyPaths,
      files: filesJson,
      checks: cardSpec.checks,
      package_integration_checks: pkgIntegrationChecks,
      isolation_mode: isolationMode,
      drifted,
      drift_reason: driftReason,
      feedback: input.feedback ?? null,
    });
  }

  // Interactive human confirmation prompt on stderr (literal 'yes').
  const promptVerdict = promptAndVerifyConfirmation({
    action: "review",
    realWs,
    principal: input.principal,
    mfHome,
    namespace: ns,
    promptText:
      `Confirm manual review (${input.decision}) for card "${req.card_id}" (request ${req.request_id}, digest ${req.candidate_digest.slice(0, 19)}). Type 'yes' to confirm: `,
    expectedConfirmation: "yes",
  });
  if (!promptVerdict.ok) {
    return promptVerdict.output;
  }

  // Fast post-prompt grant re-check BEFORE spawning any check subprocess (AC-2b-20b).
  const postPromptGrant = readManualPrincipalAndGrantReadOnly(
    projectDbPath,
    modeCheck.manualControlDbPath,
    realWs,
  );
  if (!postPromptGrant.ok) {
    return jsonError("review", "mode_mismatch");
  }
  if (
    postPromptGrant.grantPrincipal !== input.principal ||
    postPromptGrant.manualPrincipal !== input.principal
  ) {
    return jsonError("review", "principal_mismatch");
  }
  if (postPromptGrant.grantStatus !== "active") {
    return jsonError("review", "grant_revoked");
  }

  // Branch 1: `--changes <text> --apply` (no checks run; allowed even when workspace drifted!).
  if (input.decision === "changes_requested") {
    type ChangesOutcome =
      | { readonly ok: false; readonly error: string; readonly extra?: Record<string, unknown> }
      | { readonly ok: true; readonly payload: Record<string, unknown> };

    const locked = withManualWriteLockSync<ChangesOutcome>(
      modeCheck.manualControlRoot,
      realWs,
      () => {
        let projectDb: Database.Database | null = null;
        let manualControlDb: Database.Database | null = null;
        try {
          projectDb = openCompatSqlite(projectDbPath, { readonly: false, busyTimeoutMs: MANUAL_WRITE_LOCK_TIMEOUT_MS });
          projectDb.exec(`PRAGMA busy_timeout = ${MANUAL_WRITE_LOCK_TIMEOUT_MS};`);
          projectDb.exec("PRAGMA foreign_keys = ON;");
          manualControlDb = openCompatSqlite(modeCheck.manualControlDbPath, {
            readonly: false,
            busyTimeoutMs: MANUAL_WRITE_LOCK_TIMEOUT_MS,
          });
          manualControlDb.exec(`PRAGMA busy_timeout = ${MANUAL_WRITE_LOCK_TIMEOUT_MS};`);

          // 1. Re-verify grant/principal/maintenance FIRST (before any cross-store reconciliation!).
          const gCheck = verifyLockInternalManualGrantAndMaintenance(
            projectDb,
            manualControlDb,
            realWs,
            input.principal,
          );
          if (!gCheck.ok) {
            return { ok: false, error: gCheck.error };
          }

          ensureManual2bSchema(projectDb);

          // 2. Reconcile any pending cross-store settlements BEFORE mutating new decisions.
          try {
            reconcileManualSettlementJournal(projectDb, manualControlDb);
          } catch (err) {
            if (err instanceof ProtocolError && err.reason_code === "SETTLEMENT_MISMATCH") {
              return { ok: false, error: "settlement_mismatch" };
            }
            throw err;
          }

          // 3. Apply Stage B drift invalidation for any previously reviewed cards.
          applyManualPostReviewDriftInvalidation(projectDb, manualControlDb, runId, realWs);

          // 4. Re-read target request inside lock.
          const liveReq = projectDb
            .prepare("SELECT * FROM manual_review_requests WHERE request_id=? LIMIT 1")
            .get(req.request_id) as StoredManualReviewRequestRow | undefined;
          if (!liveReq) {
            return { ok: false, error: "review_request_not_found" };
          }
          if (liveReq.status === "superseded") {
            return {
              ok: false,
              error: "review_request_superseded",
              extra: { superseded_by_request_id: liveReq.superseded_by_request_id },
            };
          }
          if (liveReq.status !== "pending") {
            return { ok: false, error: "review_request_not_pending" };
          }

          const attRow = projectDb
            .prepare("SELECT attempt_id, execution_session_ref, status FROM attempts WHERE attempt_id=? LIMIT 1")
            .get(liveReq.attempt_id) as
            | { readonly attempt_id: string; readonly execution_session_ref: string; readonly status: string }
            | undefined;
          if (!attRow || (attRow.status !== "active" && attRow.status !== "prepared")) {
            return { ok: false, error: "review_request_not_pending" };
          }

          // Capture scope/dep metadata defensively (never fail --changes due to workspace drift or special files!).
          const scopeCap = captureManualProtectedScope(realWs, cardSpec.allowed_paths, {
            forbidSymlinks: false,
            allowSpecialAsDrift: true,
          });
          const depCap = captureManualProtectedScope(realWs, extraReadonlyPaths, {
            forbidSymlinks: false,
            allowSpecialAsDrift: true,
          });
          const scopeDigest = scopeCap.ok
            ? scopeCap.scope_digest
            : canonicalDigest({ version: 1, kind: "changes_requested_drift", path: scopeCap.path });
          const scopeEntriesJson = JSON.stringify(scopeCap.ok ? scopeCap.entries : []);
          const depDigest = depCap.ok
            ? depCap.scope_digest
            : canonicalDigest({ version: 1, kind: "changes_requested_drift", path: depCap.path });
          const depEntriesJson = JSON.stringify(depCap.ok ? depCap.entries : []);

          const nowIso = new Date().toISOString();
          const reviewReceiptId = randomUUID();
          const journalId = randomUUID();
          const feedbackText = (input.feedback ?? "").trim();

          let settledResId: string | null = null;
          let settledAcctResId: string | null = null;

          try {
            atomic(projectDb, () => {
              const heldProj = projectDb!
                .prepare("SELECT reservation_id FROM budget_reservations WHERE run_id=? AND attempt_id=? AND status='held' LIMIT 1")
                .get(runId, liveReq.attempt_id) as { readonly reservation_id: string } | undefined;
              const outboxRow = projectDb!
                .prepare("SELECT reservation_id, account_reservation_id FROM outbox WHERE attempt_id=? LIMIT 1")
                .get(liveReq.attempt_id) as
                | { readonly reservation_id: string | null; readonly account_reservation_id: string | null }
                | undefined;

              settledResId = heldProj?.reservation_id ?? outboxRow?.reservation_id ?? null;
              settledAcctResId = outboxRow?.account_reservation_id ?? null;
              if (!settledResId || !settledAcctResId) {
                throw new ProtocolError("CONFLICT", "Missing held budget reservation for review changes_requested.");
              }

              const upReq = projectDb!
                .prepare("UPDATE manual_review_requests SET status='changes_requested', decided_at=? WHERE request_id=? AND status='pending'")
                .run(nowIso, liveReq.request_id);
              if (upReq.changes !== 1) {
                throw new ProtocolError("CONFLICT", "Review request is no longer pending.");
              }

              projectDb!
                .prepare(
                  `INSERT INTO manual_review_receipts(
                     review_receipt_id, project_id, run_id, card_id, step_id, package_id,
                     attempt_id, submission_id, request_id, decision, reviewer_principal,
                     candidate_digest, verification_input_digest, scope_digest, dependency_digest,
                     scope_snapshot_json, dependency_snapshot_json, verification_id, promotion_id,
                     feedback_text, status, invalidated_reason, recorded_at, invalidated_at)
                   VALUES(?,?,?,?,?,?,?,?,?,'changes_requested',?,?,?,?,?,?,?,NULL,NULL,?,'changes_requested',NULL,?,NULL)`,
                )
                .run(
                  reviewReceiptId,
                  modeCheck.projectId,
                  runId,
                  liveReq.card_id,
                  liveReq.step_id,
                  liveReq.package_id,
                  liveReq.attempt_id,
                  liveReq.submission_id,
                  liveReq.request_id,
                  input.principal,
                  liveReq.candidate_digest,
                  liveReq.verification_input_digest,
                  scopeDigest,
                  depDigest,
                  scopeEntriesJson,
                  depEntriesJson,
                  feedbackText,
                  nowIso,
                );

              projectDb!
                .prepare("UPDATE attempts SET status='failed' WHERE attempt_id=? AND status IN ('prepared','active')")
                .run(liveReq.attempt_id);
              projectDb!
                .prepare("UPDATE execution_sessions SET status='closed' WHERE execution_session_ref=?")
                .run(attRow.execution_session_ref);
              projectDb!
                .prepare("UPDATE outbox SET delivery='retired', updated_at=? WHERE attempt_id=?")
                .run(nowIso, liveReq.attempt_id);
              projectDb!
                .prepare(
                  `UPDATE steps
                   SET lifecycle='ready', active_attempt_id=NULL, disposition='human_changes_requested'
                   WHERE run_id=? AND node_id=?`,
                )
                .run(runId, liveReq.step_id);

              const ev = buildManualSettleEvidence({
                journal_id: journalId,
                review_receipt_id: reviewReceiptId,
                project_id: modeCheck.projectId,
                run_id: runId,
                attempt_id: liveReq.attempt_id,
                reservation_id: settledResId,
                account_reservation_id: settledAcctResId,
                reason: "human_review_changes_requested",
                settled_at: nowIso,
              });

              const upBud = projectDb!
                .prepare(
                  `UPDATE budget_reservations
                   SET status='settled', phase='confirmed', settlement_body=?, settlement_result=?, blocked_reason=NULL
                   WHERE reservation_id=? AND status='held'`,
                )
                .run(ev.settlement_body, ev.settlement_result, settledResId);
              if (upBud.changes !== 1) {
                throw new ProtocolError("CONFLICT", "Failed to settle project budget reservation.");
              }

              projectDb!
                .prepare(
                  `INSERT INTO manual_settlement_journal(
                     journal_id, project_id, run_id, attempt_id, reservation_id, account_reservation_id,
                     review_receipt_id, action, units_charged, reason, settlement_body, settlement_result,
                     status, created_at, completed_at)
                   VALUES(?,?,?,?,?,?,?,'settle',1,'human_review_changes_requested',?,?,'pending_control_settlement',?,NULL)`,
                )
                .run(
                  journalId,
                  modeCheck.projectId,
                  runId,
                  liveReq.attempt_id,
                  settledResId,
                  settledAcctResId,
                  reviewReceiptId,
                  ev.settlement_body,
                  ev.settlement_result,
                  nowIso,
                );

              insertProjectDomainEventInTx(projectDb!, modeCheck.projectId, "human_review_changes_requested", {
                run_id: runId,
                card_id: liveReq.card_id,
                step_id: liveReq.step_id,
                attempt_id: liveReq.attempt_id,
                request_id: liveReq.request_id,
                review_receipt_id: reviewReceiptId,
                feedback: feedbackText,
              });
            });
          } catch {
            return { ok: false, error: "review_commit_failed" };
          }

          try {
            reconcileManualSettlementJournal(projectDb, manualControlDb);
          } catch (err) {
            if (err instanceof ProtocolError && err.reason_code === "SETTLEMENT_MISMATCH") {
              return { ok: false, error: "settlement_mismatch" };
            }
            return { ok: false, error: "settlement_commit_failed" };
          }

          return {
            ok: true,
            payload: {
              action: "review",
              applied: true,
              decision: "changes_requested",
              workspace: realWs,
              principal: input.principal,
              run_id: runId,
              card_id: liveReq.card_id,
              step_id: liveReq.step_id,
              package_id: liveReq.package_id,
              attempt_id: liveReq.attempt_id,
              submission_id: liveReq.submission_id,
              request_id: liveReq.request_id,
              review_receipt_id: reviewReceiptId,
              candidate_digest: liveReq.candidate_digest,
              verification_input_digest: liveReq.verification_input_digest,
              feedback: feedbackText,
              step_lifecycle: "ready",
              settlement: {
                journal_id: journalId,
                reservation_id: settledResId,
                account_reservation_id: settledAcctResId,
                units_charged: 1,
                status: "settled",
              },
              replayed: false,
            },
          };
        } finally {
          if (manualControlDb !== null) {
            try { manualControlDb.close(); } catch { /* ignore */ }
          }
          if (projectDb !== null) {
            try { projectDb.close(); } catch { /* ignore */ }
          }
        }
      },
    );

    if (!locked.ok) {
      return jsonError("review", "manual_store_unwritable");
    }
    if (!locked.value.ok) {
      return jsonError("review", locked.value.error, locked.value.extra);
    }
    return jsonSuccess(locked.value.payload);
  }

  // Branch 2: `--pass --apply`
  // Stage A pre-lock live check (ZERO checks spawned on drift; ZERO writes!).
  let initialSnap: ManualFullWorkspaceSnapshot;
  try {
    initialSnap = captureLiveSnapshotForManualSubmission(realWs, cardSpec, reqScopePaths);
  } catch (err) {
    if (err instanceof ProtocolError && err.reason_code === "UNSUPPORTED_FILE_TYPE") {
      return jsonError("review", "unsupported_file_type");
    }
    return jsonError("review", "candidate_drifted");
  }
  if (
    initialSnap.candidate_digest !== req.candidate_digest ||
    initialSnap.verification_input_digest !== req.verification_input_digest
  ) {
    return jsonError("review", "candidate_drifted");
  }

  // Run card-level deterministic checks OUTSIDE manual write lock!
  let cardCheckResults: readonly CheckRunResult[] = [];
  let cardCheckIsolationMode: ManualCheckIsolationMode = "macos_seatbelt";
  if (cardSpec.checks.length > 0) {
    const checkRun = await runIsolatedManualChecks({
      realWs,
      manualControlRoot: modeCheck.manualControlRoot,
      mfHome,
      env: input.env,
      frozenSnap: initialSnap,
      checks: cardSpec.checks,
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
      ...(input.checkImage !== undefined ? { checkImage: input.checkImage } : {}),
      ...(input.checkRuntime !== undefined ? { checkRuntime: input.checkRuntime } : {}),
      ...(input.wslDistro !== undefined ? { wslDistro: input.wslDistro } : {}),
      ...(plan.check_runtime !== undefined ? { planCheckRuntime: plan.check_runtime } : {}),
      ...(input.containerExecutor !== undefined ? { containerExecutor: input.containerExecutor } : {}),
      ...(input.wslExecutor !== undefined ? { wslExecutor: input.wslExecutor } : {}),
    });
    if (!checkRun.ok) {
      if (checkRun.kind === "preflight") {
        return jsonError("review", checkRun.error, checkRun.extra);
      }
      // Record failed verification receipt under short write lock; request stays pending & budget stays held!
      const verificationId = randomUUID();
      const recordedAt = new Date().toISOString();
      const cardMode: "read" | "write" = cardSpec.mode === "read" ? "read" : "write";
      const failLocked = withManualWriteLockSync<
        { readonly ok: true } | { readonly ok: false; readonly error: string }
      >(modeCheck.manualControlRoot, realWs, () => {
        let projectDb: Database.Database | null = null;
        let manualControlDb: Database.Database | null = null;
        try {
          projectDb = openCompatSqlite(projectDbPath, { readonly: false, busyTimeoutMs: MANUAL_WRITE_LOCK_TIMEOUT_MS });
          projectDb.exec(`PRAGMA busy_timeout = ${MANUAL_WRITE_LOCK_TIMEOUT_MS};`);
          projectDb.exec("PRAGMA foreign_keys = ON;");
          manualControlDb = openCompatSqlite(modeCheck.manualControlDbPath, {
            readonly: false,
            busyTimeoutMs: MANUAL_WRITE_LOCK_TIMEOUT_MS,
          });
          manualControlDb.exec(`PRAGMA busy_timeout = ${MANUAL_WRITE_LOCK_TIMEOUT_MS};`);
          const gCheck = verifyLockInternalManualGrantAndMaintenance(
            projectDb,
            manualControlDb,
            realWs,
            input.principal,
          );
          if (!gCheck.ok) return gCheck;
          ensureManual2bSchema(projectDb);
          const curReq = projectDb
            .prepare("SELECT status FROM manual_review_requests WHERE request_id=? LIMIT 1")
            .get(req.request_id) as { readonly status: string } | undefined;
          if (!curReq || curReq.status !== "pending") {
            return { ok: false, error: "review_request_not_pending" };
          }
          atomic(projectDb, () => {
            projectDb!
              .prepare(
                `INSERT INTO verification_receipts(
                   verification_id, run_id, attempt_id, candidate_digest, passed, summary, recorded_at)
                 VALUES(?,?,?,?,0,?,?)`,
              )
              .run(
                verificationId,
                runId,
                req.attempt_id,
                req.candidate_digest,
                JSON.stringify({
                  source: "manual_cli_review",
                  card_mode: cardMode,
                  timed_out: checkRun.timedOut,
                  isolation_mode: checkRun.isolationMode,
                  checks: checkRun.results,
                }),
                recordedAt,
              );
          });
          return { ok: true };
        } finally {
          if (manualControlDb !== null) {
            try { manualControlDb.close(); } catch { /* ignore */ }
          }
          if (projectDb !== null) {
            try { projectDb.close(); } catch { /* ignore */ }
          }
        }
      });
      if (!failLocked.ok) {
        return jsonError("review", "manual_store_unwritable");
      }
      if (!failLocked.value.ok) {
        return jsonError("review", failLocked.value.error);
      }
      return jsonError("review", "card_check_failed", {
        verification_id: verificationId,
        failed_checks: checkRun.failedChecks,
      });
    }
    cardCheckResults = checkRun.results;
    cardCheckIsolationMode = checkRun.isolationMode;
  }

  // Loop: acquire write lock -> verify grant, reconcile settlements, check replay/drift,
  // check if package/cardless integration checks must run outside lock -> if so release lock and run them!
  const pkgCheckCache = new Map<string, { readonly inputDigest: string; readonly results: readonly CheckRunResult[] }>();

  interface PendingPkgCheckTask {
    readonly package_id: string;
    readonly checks: readonly CheckCommandSpec[];
    readonly cardDigests: Record<string, string>;
  }

  type PassLockOutcome =
    | { readonly kind: "error"; readonly error: string; readonly extra?: Record<string, unknown> }
    | { readonly kind: "need_package_checks"; readonly tasks: readonly PendingPkgCheckTask[]; readonly frozenSnap: ManualFullWorkspaceSnapshot }
    | { readonly kind: "done"; readonly payload: Record<string, unknown> };

  for (let loopIter = 0; loopIter < 4; loopIter += 1) {
    const locked = withManualWriteLockSync<PassLockOutcome>(
      modeCheck.manualControlRoot,
      realWs,
      () => {
        let projectDb: Database.Database | null = null;
        let manualControlDb: Database.Database | null = null;
        try {
          projectDb = openCompatSqlite(projectDbPath, { readonly: false, busyTimeoutMs: MANUAL_WRITE_LOCK_TIMEOUT_MS });
          projectDb.exec(`PRAGMA busy_timeout = ${MANUAL_WRITE_LOCK_TIMEOUT_MS};`);
          projectDb.exec("PRAGMA foreign_keys = ON;");
          manualControlDb = openCompatSqlite(modeCheck.manualControlDbPath, {
            readonly: false,
            busyTimeoutMs: MANUAL_WRITE_LOCK_TIMEOUT_MS,
          });
          manualControlDb.exec(`PRAGMA busy_timeout = ${MANUAL_WRITE_LOCK_TIMEOUT_MS};`);

          // 1. Re-verify grant, principal, and maintenance FIRST inside write lock!
          const gCheck = verifyLockInternalManualGrantAndMaintenance(
            projectDb,
            manualControlDb,
            realWs,
            input.principal,
          );
          if (!gCheck.ok) {
            return { kind: "error", error: gCheck.error };
          }

          ensureManual2bSchema(projectDb);

          // 2. Reconcile any pending cross-store settlements BEFORE mutating new decisions!
          try {
            reconcileManualSettlementJournal(projectDb, manualControlDb);
          } catch (err) {
            if (err instanceof ProtocolError && err.reason_code === "SETTLEMENT_MISMATCH") {
              return { kind: "error", error: "settlement_mismatch" };
            }
            throw err;
          }

          // 3. Re-read target review request inside lock.
          const liveReq = projectDb
            .prepare("SELECT * FROM manual_review_requests WHERE request_id=? LIMIT 1")
            .get(req.request_id) as StoredManualReviewRequestRow | undefined;
          if (!liveReq) {
            return { kind: "error", error: "review_request_not_found" };
          }

          // 4. Concurrent identical request_id replay (AC-2b-40)!
          if (
            liveReq.status === "passed" &&
            liveReq.attempt_id === req.attempt_id &&
            liveReq.submission_id === req.submission_id &&
            liveReq.candidate_digest === req.candidate_digest
          ) {
            const driftCheck = detectManualPostReviewDriftReadOnly(projectDb, runId, realWs);
            if (driftCheck.drifted) {
              applyManualPostReviewDriftInvalidation(projectDb, manualControlDb, runId, realWs);
              return { kind: "error", error: "candidate_drifted" };
            }
            const existingReceipt = projectDb
              .prepare("SELECT * FROM manual_review_receipts WHERE request_id=? LIMIT 1")
              .get(liveReq.request_id) as
              | {
                  readonly review_receipt_id: string;
                  readonly verification_id: string;
                  readonly promotion_id: string;
                  readonly scope_digest: string;
                  readonly dependency_digest: string;
                }
              | undefined;
            if (!existingReceipt) {
              return { kind: "error", error: "review_request_not_pending" };
            }
            const verRow = projectDb
              .prepare("SELECT summary FROM verification_receipts WHERE verification_id=? LIMIT 1")
              .get(existingReceipt.verification_id) as { readonly summary: string | null } | undefined;
            const verSummary = verRow?.summary ? (JSON.parse(verRow.summary) as { checks?: unknown[] }) : null;
            const jRow = projectDb
              .prepare("SELECT journal_id, reservation_id, account_reservation_id, units_charged, status FROM manual_settlement_journal WHERE attempt_id=? LIMIT 1")
              .get(liveReq.attempt_id) as
              | {
                  readonly journal_id: string;
                  readonly reservation_id: string;
                  readonly account_reservation_id: string;
                  readonly units_charged: number;
                  readonly status: string;
                }
              | undefined;
            const pkgRow = projectDb
              .prepare(
                `SELECT integration_id, package_id, status, check_results_json
                 FROM package_integrations
                 WHERE run_id=? AND package_id=? AND status='passed'
                 ORDER BY recorded_at DESC, rowid DESC LIMIT 1`,
              )
              .get(runId, liveReq.package_id) as
              | {
                  readonly integration_id: string;
                  readonly package_id: string;
                  readonly status: string;
                  readonly check_results_json: string;
                }
              | undefined;
            const presRow = projectDb
              .prepare(
                `SELECT presentation_id, challenge_id, candidate_digest, expires_at
                 FROM acceptance_presentations
                 WHERE run_id=? AND status='presented'
                 ORDER BY created_at DESC, rowid DESC LIMIT 1`,
              )
              .get(runId) as
              | {
                  readonly presentation_id: string;
                  readonly challenge_id: string;
                  readonly candidate_digest: string;
                  readonly expires_at: string;
                }
              | undefined;

            return {
              kind: "done",
              payload: {
                action: "review",
                applied: true,
                decision: "pass",
                workspace: realWs,
                principal: input.principal,
                run_id: runId,
                card_id: liveReq.card_id,
                step_id: liveReq.step_id,
                package_id: liveReq.package_id,
                attempt_id: liveReq.attempt_id,
                submission_id: liveReq.submission_id,
                request_id: liveReq.request_id,
                review_receipt_id: existingReceipt.review_receipt_id,
                verification_id: existingReceipt.verification_id,
                promotion_id: existingReceipt.promotion_id,
                candidate_digest: liveReq.candidate_digest,
                verification_input_digest: liveReq.verification_input_digest,
                scope_digest: existingReceipt.scope_digest,
                dependency_digest: existingReceipt.dependency_digest,
                checks: verSummary?.checks ?? [],
                package_integration: pkgRow
                  ? {
                      integration_id: pkgRow.integration_id,
                      package_id: pkgRow.package_id,
                      status: pkgRow.status,
                      checks: JSON.parse(pkgRow.check_results_json),
                    }
                  : null,
                presentation: presRow
                  ? {
                      presentation_id: presRow.presentation_id,
                      challenge_id: presRow.challenge_id,
                      candidate_digest: presRow.candidate_digest,
                      confirm_prefix: presRow.candidate_digest.slice(7, 15),
                      expires_at: presRow.expires_at,
                    }
                  : null,
                settlement: jRow
                  ? {
                      journal_id: jRow.journal_id,
                      reservation_id: jRow.reservation_id,
                      account_reservation_id: jRow.account_reservation_id,
                      units_charged: jRow.units_charged,
                      status: jRow.status === "completed" ? "settled" : jRow.status,
                    }
                  : null,
                replayed: true,
              },
            };
          }

          if (liveReq.status === "superseded") {
            return {
              kind: "error",
              error: "review_request_superseded",
              extra: { superseded_by_request_id: liveReq.superseded_by_request_id },
            };
          }
          if (liveReq.status !== "pending") {
            return { kind: "error", error: "review_request_not_pending" };
          }

          // 5. Stage B drift check across ALL previously reviewed active cards!
          const priorDrift = applyManualPostReviewDriftInvalidation(
            projectDb,
            manualControlDb,
            runId,
            realWs,
          );
          if (priorDrift.drifted) {
            return { kind: "error", error: "candidate_drifted" };
          }

          // 6. Stage A re-verification inside write lock against exact live workspace bytes!
          // Pre-resolve every declared card/dependency scope root in `plan` so in-memory
          // `buildManualProtectedScopeFromSnapshot` and v3 presentation match case-variant aliases
          // without a second disk read.
          const allPlanScopeRootsSet = new Set<string>();
          for (const planCard of plan.cards) {
            for (const p of planCard.allowed_paths) allPlanScopeRootsSet.add(stripTrailingSlash(p));
            if (Array.isArray(planCard.extra_readonly_paths)) {
              for (const p of planCard.extra_readonly_paths) allPlanScopeRootsSet.add(stripTrailingSlash(p));
            }
          }
          const allPlanScopeRoots = [...allPlanScopeRootsSet].sort(compareTextCodeUnit);

          let liveSnap: ManualFullWorkspaceSnapshot;
          try {
            liveSnap = captureLiveSnapshotForManualSubmission(realWs, cardSpec, reqScopePaths, allPlanScopeRoots);
          } catch (err) {
            if (err instanceof ProtocolError && err.reason_code === "UNSUPPORTED_FILE_TYPE") {
              return { kind: "error", error: "unsupported_file_type" };
            }
            return { kind: "error", error: "candidate_drifted" };
          }
          if (
            liveSnap.candidate_digest !== liveReq.candidate_digest ||
            liveSnap.verification_input_digest !== liveReq.verification_input_digest
          ) {
            return { kind: "error", error: "candidate_drifted" };
          }

          // 7. Re-check attempt status & package membership inside lock!
          const attRow = projectDb
            .prepare("SELECT attempt_id, execution_session_ref, status FROM attempts WHERE attempt_id=? LIMIT 1")
            .get(liveReq.attempt_id) as
            | { readonly attempt_id: string; readonly execution_session_ref: string; readonly status: string }
            | undefined;
          if (!attRow || (attRow.status !== "active" && attRow.status !== "prepared")) {
            return { kind: "error", error: "review_request_not_pending" };
          }

          const acceptedRows = projectDb
            .prepare("SELECT card_id, package_id, candidate_digest FROM card_acceptances WHERE run_id=? AND status='accepted'")
            .all(runId) as Array<{ readonly card_id: string; readonly package_id: string; readonly candidate_digest: string }>;
          const activeReceipts = projectDb
            .prepare("SELECT card_id FROM manual_review_receipts WHERE run_id=? AND status='active'")
            .all(runId) as Array<{ readonly card_id: string }>;
          const activeReceiptSet = new Set(activeReceipts.map((r) => r.card_id));
          const acceptedDigestByCard = new Map<string, string>();
          for (const row of acceptedRows) {
            if (activeReceiptSet.has(row.card_id)) {
              acceptedDigestByCard.set(row.card_id, row.candidate_digest);
            }
          }
          // Include THIS card as accepted-after-commit!
          acceptedDigestByCard.set(liveReq.card_id, liveReq.candidate_digest);

          const pkgCards = plan.cards.filter((c) => c.package_id === liveReq.package_id);
          const ownPackageComplete = pkgCards.every((c) => acceptedDigestByCard.has(c.card_id));
          const ownPackageCardDigests: Record<string, string> = {};
          if (ownPackageComplete) {
            for (const c of pkgCards) {
              ownPackageCardDigests[c.card_id] = acceptedDigestByCard.get(c.card_id)!;
            }
          }

          const allRunCardsAccepted = plan.cards.every((c) => acceptedDigestByCard.has(c.card_id));
          const cardlessPackageIds = getCardlessPackageIds(plan);
          const cardlessAlreadyPassed = new Set<string>();
          if (allRunCardsAccepted && cardlessPackageIds.length > 0 && tableExists(projectDb, "package_integrations")) {
            for (const pkgId of cardlessPackageIds) {
              const latestPkg = projectDb
                .prepare(
                  `SELECT status FROM package_integrations
                   WHERE run_id=? AND package_id=?
                   ORDER BY recorded_at DESC, rowid DESC LIMIT 1`,
                )
                .get(runId, pkgId) as { readonly status: string } | undefined;
              if (latestPkg?.status === "passed") {
                cardlessAlreadyPassed.add(pkgId);
              }
            }
          }

          // Identify any package integration checks that MUST run outside lock for this exact snapshot!
          const missingTasks: PendingPkgCheckTask[] = [];
          if (ownPackageComplete) {
            const ownChecksRes = getPackageIntegrationChecks(plan, liveReq.package_id);
            if (!ownChecksRes.ok) {
              return { kind: "error", error: ownChecksRes.error };
            }
            const ownChecks = ownChecksRes.checks;
            const cached = pkgCheckCache.get(liveReq.package_id);
            if (
              ownChecks.length > 0 &&
              (!cached || cached.inputDigest !== liveSnap.verification_input_digest)
            ) {
              missingTasks.push({
                package_id: liveReq.package_id,
                checks: ownChecks,
                cardDigests: ownPackageCardDigests,
              });
            }
          }
          if (allRunCardsAccepted) {
            for (const pkgId of cardlessPackageIds) {
              if (cardlessAlreadyPassed.has(pkgId)) continue;
              const checksRes = getPackageIntegrationChecks(plan, pkgId);
              if (!checksRes.ok) {
                return { kind: "error", error: checksRes.error };
              }
              const checks = checksRes.checks;
              const cached = pkgCheckCache.get(pkgId);
              if (
                checks.length > 0 &&
                (!cached || cached.inputDigest !== liveSnap.verification_input_digest)
              ) {
                missingTasks.push({
                  package_id: pkgId,
                  checks,
                  cardDigests: {},
                });
              }
            }
          }

          if (missingTasks.length > 0) {
            return {
              kind: "need_package_checks",
              tasks: missingTasks,
              frozenSnap: liveSnap,
            };
          }

          // 8. Derive protected scope & dependency baselines purely from the ALREADY-VERIFIED in-memory liveSnap (ZERO extra disk reads!).
          let scopeCap;
          let depCap;
          try {
            scopeCap = buildManualProtectedScopeFromSnapshot(liveSnap, cardSpec.allowed_paths, {
              forbidSymlinks: true,
            });
            depCap = buildManualProtectedScopeFromSnapshot(liveSnap, extraReadonlyPaths, {
              forbidSymlinks: false,
            });
          } catch (err) {
            if (err instanceof ProtocolError && err.reason_code === "UNSUPPORTED_FILE_TYPE") {
              return { kind: "error", error: "unsupported_file_type" };
            }
            return { kind: "error", error: "candidate_drifted" };
          }

          const nowIso = new Date().toISOString();
          const cardMode: "read" | "write" = cardSpec.mode === "read" ? "read" : "write";
          const verificationId = randomUUID();
          const promotionId = randomUUID();
          const reviewReceiptId = randomUUID();
          const journalId = randomUUID();

          let settledResId: string | null = null;
          let settledAcctResId: string | null = null;
          let ownPkgIntegrationOut: Record<string, unknown> | null = null;
          let presentationOut: Record<string, unknown> | null = null;

          try {
            atomic(projectDb, () => {
              const heldProj = projectDb!
                .prepare("SELECT reservation_id FROM budget_reservations WHERE run_id=? AND attempt_id=? AND status='held' LIMIT 1")
                .get(runId, liveReq.attempt_id) as { readonly reservation_id: string } | undefined;
              const outboxRow = projectDb!
                .prepare("SELECT reservation_id, account_reservation_id FROM outbox WHERE attempt_id=? LIMIT 1")
                .get(liveReq.attempt_id) as
                | { readonly reservation_id: string | null; readonly account_reservation_id: string | null }
                | undefined;

              settledResId = heldProj?.reservation_id ?? outboxRow?.reservation_id ?? null;
              settledAcctResId = outboxRow?.account_reservation_id ?? null;
              if (!settledResId || !settledAcctResId) {
                throw new ProtocolError("CONFLICT", "Missing held budget reservation for review pass.");
              }

              // 8a. Verification receipt
              projectDb!
                .prepare(
                  `INSERT INTO verification_receipts(
                     verification_id, run_id, attempt_id, candidate_digest, passed, summary, recorded_at)
                   VALUES(?,?,?,?,1,?,?)`,
                )
                .run(
                  verificationId,
                  runId,
                  liveReq.attempt_id,
                  liveReq.candidate_digest,
                  JSON.stringify({
                    source: "manual_cli_review",
                    card_mode: cardMode,
                    timed_out: false,
                    isolation_mode: cardCheckResults.length > 0 ? cardCheckIsolationMode : "not_required",
                    checks: cardCheckResults,
                  }),
                  nowIso,
                );

              // 8b. Promotion row (read cards get explicit empty read manifest; write cards get scope snapshot; applied_paths_json is always [])
              const manifestJson =
                cardMode === "read"
                  ? JSON.stringify({ mode: "read", paths: [] })
                  : JSON.stringify({ mode: "write", paths: scopeCap.roots });
              const payloadJson =
                cardMode === "read" ? "[]" : JSON.stringify(scopeCap.entries);

              projectDb!
                .prepare(
                  `INSERT INTO promotions(
                     promotion_id, run_id, step_id, card_id, package_id, attempt_id, receipt_id,
                     candidate_digest, manifest_json, payload_json, phase, conflict_paths_json,
                     applied_paths_json, updated_at)
                   VALUES(?,?,?,?,?,?,?,?,?,?,'committed','[]','[]',?)`,
                )
                .run(
                  promotionId,
                  runId,
                  liveReq.step_id,
                  liveReq.card_id,
                  liveReq.package_id,
                  liveReq.attempt_id,
                  verificationId,
                  liveReq.candidate_digest,
                  manifestJson,
                  payloadJson,
                  nowIso,
                );

              // 8c. Card acceptance upsert
              projectDb!
                .prepare(
                  `INSERT INTO card_acceptances(
                     run_id, card_id, step_id, package_id, attempt_id, promotion_id,
                     candidate_digest, touched_paths_json, expected_files_json,
                     status, invalidated_reason, accepted_at, invalidated_at)
                   VALUES(?,?,?,?,?,?,?,?,?,'accepted',NULL,?,NULL)
                   ON CONFLICT(run_id, card_id) DO UPDATE SET
                     step_id=excluded.step_id,
                     package_id=excluded.package_id,
                     attempt_id=excluded.attempt_id,
                     promotion_id=excluded.promotion_id,
                     candidate_digest=excluded.candidate_digest,
                     touched_paths_json=excluded.touched_paths_json,
                     expected_files_json=excluded.expected_files_json,
                     status='accepted',
                     invalidated_reason=NULL,
                     accepted_at=excluded.accepted_at,
                     invalidated_at=NULL`,
                )
                .run(
                  runId,
                  liveReq.card_id,
                  liveReq.step_id,
                  liveReq.package_id,
                  liveReq.attempt_id,
                  promotionId,
                  liveReq.candidate_digest,
                  JSON.stringify(scopeCap.roots),
                  JSON.stringify(scopeCap.entries),
                  nowIso,
                );

              // 8d. Step checkpoints (read cards: completion ONLY; write cards: completion + promotion)
              projectDb!
                .prepare(
                  `INSERT OR REPLACE INTO step_checkpoints(run_id, node_id, kind, attempt_id, receipt_id, recorded_at)
                   VALUES(?,?,'completion',?,?,?)`,
                )
                .run(runId, liveReq.step_id, liveReq.attempt_id, verificationId, nowIso);
              if (cardMode === "write") {
                projectDb!
                  .prepare(
                    `INSERT OR REPLACE INTO step_checkpoints(run_id, node_id, kind, attempt_id, receipt_id, recorded_at)
                     VALUES(?,?,'promotion',?,?,?)`,
                  )
                  .run(runId, liveReq.step_id, liveReq.attempt_id, promotionId, nowIso);
              }

              // 8e. Update request + append-only manual_review_receipts
              const upReq = projectDb!
                .prepare("UPDATE manual_review_requests SET status='passed', decided_at=? WHERE request_id=? AND status='pending'")
                .run(nowIso, liveReq.request_id);
              if (upReq.changes !== 1) {
                throw new ProtocolError("CONFLICT", "Review request is no longer pending.");
              }

              projectDb!
                .prepare(
                  `INSERT INTO manual_review_receipts(
                     review_receipt_id, project_id, run_id, card_id, step_id, package_id,
                     attempt_id, submission_id, request_id, decision, reviewer_principal,
                     candidate_digest, verification_input_digest, scope_digest, dependency_digest,
                     scope_snapshot_json, dependency_snapshot_json, verification_id, promotion_id,
                     feedback_text, status, invalidated_reason, recorded_at, invalidated_at)
                   VALUES(?,?,?,?,?,?,?,?,?,'pass',?,?,?,?,?,?,?,?,?,NULL,'active',NULL,?,NULL)`,
                )
                .run(
                  reviewReceiptId,
                  modeCheck.projectId,
                  runId,
                  liveReq.card_id,
                  liveReq.step_id,
                  liveReq.package_id,
                  liveReq.attempt_id,
                  liveReq.submission_id,
                  liveReq.request_id,
                  input.principal,
                  liveReq.candidate_digest,
                  liveReq.verification_input_digest,
                  scopeCap.scope_digest,
                  depCap.scope_digest,
                  JSON.stringify(scopeCap.entries),
                  JSON.stringify(depCap.entries),
                  verificationId,
                  promotionId,
                  nowIso,
                );

              // 8f. Complete attempt, close session, retire outbox, advance step & downstream preconditions
              projectDb!
                .prepare("UPDATE attempts SET status='completed' WHERE attempt_id=? AND status IN ('prepared','active')")
                .run(liveReq.attempt_id);
              projectDb!
                .prepare("UPDATE execution_sessions SET status='closed' WHERE execution_session_ref=?")
                .run(attRow.execution_session_ref);
              projectDb!
                .prepare("UPDATE outbox SET delivery='retired', updated_at=? WHERE attempt_id=?")
                .run(nowIso, liveReq.attempt_id);
              projectDb!
                .prepare(
                  `UPDATE steps
                   SET lifecycle='completed', active_attempt_id=NULL, disposition='human_review_passed'
                   WHERE run_id=? AND node_id=?`,
                )
                .run(runId, liveReq.step_id);

              normalizeManualReadonlyPromotionDepsInTx(projectDb!, runId);
              evaluatePendingStepPreconditionsInTx(projectDb!, runId);

              // 8g. Project budget settlement + durable cross-store settlement journal
              const ev = buildManualSettleEvidence({
                journal_id: journalId,
                review_receipt_id: reviewReceiptId,
                project_id: modeCheck.projectId,
                run_id: runId,
                attempt_id: liveReq.attempt_id,
                reservation_id: settledResId,
                account_reservation_id: settledAcctResId,
                reason: "human_review_passed",
                settled_at: nowIso,
              });

              const upBud = projectDb!
                .prepare(
                  `UPDATE budget_reservations
                   SET status='settled', phase='confirmed', settlement_body=?, settlement_result=?, blocked_reason=NULL
                   WHERE reservation_id=? AND status='held'`,
                )
                .run(ev.settlement_body, ev.settlement_result, settledResId);
              if (upBud.changes !== 1) {
                throw new ProtocolError("CONFLICT", "Failed to settle project budget reservation.");
              }

              projectDb!
                .prepare(
                  `INSERT INTO manual_settlement_journal(
                     journal_id, project_id, run_id, attempt_id, reservation_id, account_reservation_id,
                     review_receipt_id, action, units_charged, reason, settlement_body, settlement_result,
                     status, created_at, completed_at)
                   VALUES(?,?,?,?,?,?,?,'settle',1,'human_review_passed',?,?,'pending_control_settlement',?,NULL)`,
                )
                .run(
                  journalId,
                  modeCheck.projectId,
                  runId,
                  liveReq.attempt_id,
                  settledResId,
                  settledAcctResId,
                  reviewReceiptId,
                  ev.settlement_body,
                  ev.settlement_result,
                  nowIso,
                );

              // 8h. Own package integration (if all cards in card's package are now accepted)
              if (ownPackageComplete) {
                const integrationId = randomUUID();
                const pkgResults = pkgCheckCache.get(liveReq.package_id)?.results ?? [];
                projectDb!
                  .prepare(
                    `INSERT INTO package_integrations(
                       integration_id, run_id, package_id, card_digests_json, check_results_json,
                       status, invalidated_reason, recorded_at)
                     VALUES(?,?,?,?,?,'passed',NULL,?)`,
                  )
                  .run(
                    integrationId,
                    runId,
                    liveReq.package_id,
                    JSON.stringify(ownPackageCardDigests),
                    JSON.stringify(pkgResults),
                    nowIso,
                  );
                ownPkgIntegrationOut = {
                  integration_id: integrationId,
                  package_id: liveReq.package_id,
                  status: "passed",
                  checks: pkgResults,
                };
              }

              // 8i. Cardless packages + v3 milestone presentation (only when ALL cards of run are accepted!)
              if (allRunCardsAccepted) {
                for (const pkgId of cardlessPackageIds) {
                  if (cardlessAlreadyPassed.has(pkgId)) continue;
                  const cIntegrationId = randomUUID();
                  const cResults = pkgCheckCache.get(pkgId)?.results ?? [];
                  projectDb!
                    .prepare(
                      `INSERT INTO package_integrations(
                         integration_id, run_id, package_id, card_digests_json, check_results_json,
                         status, invalidated_reason, recorded_at)
                       VALUES(?,?,?,'{}',?,'passed',NULL,?)`,
                    )
                    .run(cIntegrationId, runId, pkgId, JSON.stringify(cResults), nowIso);
                }

                // Verify every declared package now has latest status === 'passed'.
                const allPackagesPassed = plan.packages.every((pkgId) => {
                  const latest = projectDb!
                    .prepare(
                      `SELECT status FROM package_integrations
                       WHERE run_id=? AND package_id=?
                       ORDER BY recorded_at DESC, rowid DESC LIMIT 1`,
                    )
                    .get(runId, pkgId) as { readonly status: string } | undefined;
                  return latest?.status === "passed";
                });
                if (allPackagesPassed) {
                  const pres = createManualPresentationInTx({
                    projectDb: projectDb!,
                    runId,
                    projectId: modeCheck.projectId,
                    plan,
                    formalRoot: realWs,
                    frozenSnap: liveSnap,
                  });
                  presentationOut = {
                    presentation_id: pres.presentation_id,
                    challenge_id: pres.challenge_id,
                    candidate_digest: pres.candidate_digest,
                    confirm_prefix: pres.confirm_prefix,
                    expires_at: pres.expires_at,
                  };
                }
              }

              insertProjectDomainEventInTx(projectDb!, modeCheck.projectId, "human_review_passed", {
                run_id: runId,
                card_id: liveReq.card_id,
                step_id: liveReq.step_id,
                attempt_id: liveReq.attempt_id,
                request_id: liveReq.request_id,
                review_receipt_id: reviewReceiptId,
                verification_id: verificationId,
                promotion_id: promotionId,
              });
            });
          } catch {
            return { kind: "error", error: "review_commit_failed" };
          }

          // 9. Reconcile control DB settlement after project DB commit succeeded!
          try {
            reconcileManualSettlementJournal(projectDb, manualControlDb);
          } catch (err) {
            if (err instanceof ProtocolError && err.reason_code === "SETTLEMENT_MISMATCH") {
              return { kind: "error", error: "settlement_mismatch" };
            }
            return { kind: "error", error: "settlement_commit_failed" };
          }

          return {
            kind: "done",
            payload: {
              action: "review",
              applied: true,
              decision: "pass",
              workspace: realWs,
              principal: input.principal,
              run_id: runId,
              card_id: liveReq.card_id,
              step_id: liveReq.step_id,
              package_id: liveReq.package_id,
              attempt_id: liveReq.attempt_id,
              submission_id: liveReq.submission_id,
              request_id: liveReq.request_id,
              review_receipt_id: reviewReceiptId,
              verification_id: verificationId,
              promotion_id: promotionId,
              candidate_digest: liveReq.candidate_digest,
              verification_input_digest: liveReq.verification_input_digest,
              scope_digest: scopeCap.scope_digest,
              dependency_digest: depCap.scope_digest,
              checks: cardCheckResults,
              package_integration: ownPkgIntegrationOut,
              presentation: presentationOut,
              settlement: {
                journal_id: journalId,
                reservation_id: settledResId,
                account_reservation_id: settledAcctResId,
                units_charged: 1,
                status: "settled",
              },
              replayed: false,
            },
          };
        } finally {
          if (manualControlDb !== null) {
            try { manualControlDb.close(); } catch { /* ignore */ }
          }
          if (projectDb !== null) {
            try { projectDb.close(); } catch { /* ignore */ }
          }
        }
      },
    );

    if (!locked.ok) {
      return jsonError("review", "manual_store_unwritable");
    }
    const outcome = locked.value;
    if (outcome.kind === "error") {
      return jsonError("review", outcome.error, outcome.extra);
    }
    if (outcome.kind === "done") {
      return jsonSuccess(outcome.payload);
    }

    // Run missing package / cardless-package integration checks OUTSIDE the manual write lock
    // in deterministic lexicographical order (card's own package first, then sorted cardless packages)!
    for (let tIdx = 0; tIdx < outcome.tasks.length; tIdx += 1) {
      const task = outcome.tasks[tIdx]!;
      const pkgRun = await runIsolatedManualChecks({
        realWs,
        manualControlRoot: modeCheck.manualControlRoot,
        mfHome,
        env: input.env,
        frozenSnap: outcome.frozenSnap,
        checks: task.checks,
        ...(input.platform !== undefined ? { platform: input.platform } : {}),
        ...(input.checkImage !== undefined ? { checkImage: input.checkImage } : {}),
        ...(input.checkRuntime !== undefined ? { checkRuntime: input.checkRuntime } : {}),
        ...(input.wslDistro !== undefined ? { wslDistro: input.wslDistro } : {}),
        ...(plan.check_runtime !== undefined ? { planCheckRuntime: plan.check_runtime } : {}),
        ...(input.containerExecutor !== undefined ? { containerExecutor: input.containerExecutor } : {}),
        ...(input.wslExecutor !== undefined ? { wslExecutor: input.wslExecutor } : {}),
      });
      if (!pkgRun.ok) {
        if (pkgRun.kind === "preflight") {
          return jsonError("review", pkgRun.error, pkgRun.extra);
        }
        // Record failed package_integrations row; card stays pending & budget stays held!
        const failedIntegrationId = randomUUID();
        const failedAt = new Date().toISOString();
        const pkgFailLocked = withManualWriteLockSync<
          { readonly ok: true } | { readonly ok: false; readonly error: string }
        >(modeCheck.manualControlRoot, realWs, () => {
          let projectDb: Database.Database | null = null;
          let manualControlDb: Database.Database | null = null;
          try {
            projectDb = openCompatSqlite(projectDbPath, { readonly: false, busyTimeoutMs: MANUAL_WRITE_LOCK_TIMEOUT_MS });
            projectDb.exec(`PRAGMA busy_timeout = ${MANUAL_WRITE_LOCK_TIMEOUT_MS};`);
            projectDb.exec("PRAGMA foreign_keys = ON;");
            manualControlDb = openCompatSqlite(modeCheck.manualControlDbPath, {
              readonly: false,
              busyTimeoutMs: MANUAL_WRITE_LOCK_TIMEOUT_MS,
            });
            manualControlDb.exec(`PRAGMA busy_timeout = ${MANUAL_WRITE_LOCK_TIMEOUT_MS};`);
            const gCheck = verifyLockInternalManualGrantAndMaintenance(
              projectDb,
              manualControlDb,
              realWs,
              input.principal,
            );
            if (!gCheck.ok) return gCheck;
            ensureManual2bSchema(projectDb);
            // Guard against late concurrent failure diagnostics poisoning an already-passed request/package/presentation!
            const curReq = projectDb
              .prepare("SELECT status FROM manual_review_requests WHERE request_id=? LIMIT 1")
              .get(req.request_id) as { readonly status: string } | undefined;
            if (!curReq || curReq.status !== "pending") {
              return { ok: false, error: "review_request_not_pending" };
            }
            const latestPkg = projectDb
              .prepare(
                `SELECT status, card_digests_json FROM package_integrations
                 WHERE run_id=? AND package_id=?
                 ORDER BY recorded_at DESC, rowid DESC LIMIT 1`,
              )
              .get(runId, task.package_id) as { readonly status: string; readonly card_digests_json: string } | undefined;
            const activePres = tableExists(projectDb, "acceptance_presentations")
              ? projectDb
                  .prepare("SELECT 1 FROM acceptance_presentations WHERE run_id=? AND status='presented' LIMIT 1")
                  .get(runId)
              : undefined;
            if (
              activePres ||
              (latestPkg?.status === "passed" &&
                latestPkg.card_digests_json === JSON.stringify(task.cardDigests))
            ) {
              return { ok: false, error: "review_request_not_pending" };
            }
            atomic(projectDb, () => {
              projectDb!
                .prepare(
                  `INSERT INTO package_integrations(
                     integration_id, run_id, package_id, card_digests_json, check_results_json,
                     status, invalidated_reason, recorded_at)
                   VALUES(?,?,?,?,?,'failed',NULL,?)`,
                )
                .run(
                  failedIntegrationId,
                  runId,
                  task.package_id,
                  JSON.stringify(task.cardDigests),
                  JSON.stringify(pkgRun.results),
                  failedAt,
                );
            });
            return { ok: true };
          } finally {
            if (manualControlDb !== null) {
              try { manualControlDb.close(); } catch { /* ignore */ }
            }
            if (projectDb !== null) {
              try { projectDb.close(); } catch { /* ignore */ }
            }
          }
        });
        if (!pkgFailLocked.ok) {
          return jsonError("review", "manual_store_unwritable");
        }
        if (!pkgFailLocked.value.ok) {
          return jsonError("review", pkgFailLocked.value.error);
        }
        return jsonError("review", "package_check_failed", {
          package_id: task.package_id,
          integration_id: failedIntegrationId,
          failed_checks: pkgRun.failedChecks,
        });
      }
      pkgCheckCache.set(task.package_id, {
        inputDigest: outcome.frozenSnap.verification_input_digest,
        results: pkgRun.results,
      });
    }
  }

  return jsonError("review", "review_commit_failed");
}

/** `milestone-flow accept --workspace W --principal P [--challenge-id ID] (--accept | --changes <text> --reopen <c1,c2>) [--apply]` */
export function runManualAcceptCommand(input: ManualAcceptCommandInput): CliCommandOutput {
  const effectiveForbidden =
    input.forbiddenRoots !== undefined
      ? normalizeForbiddenRoots(input.forbiddenRoots)
      : defaultForbiddenRoots(input.env);
  const realWs = resolveWorkspaceDir(input.workspace, effectiveForbidden);
  if (realWs === null) {
    return jsonError("accept", "workspace_invalid");
  }
  if (!isValidPrincipal(input.principal)) {
    return jsonError("accept", "principal_invalid");
  }

  const mfHome = resolveMfHomeTrusted(input.env, realWs, effectiveForbidden);
  if (mfHome === null) {
    return jsonError("accept", "manual_store_unwritable");
  }
  const ns = workspaceProjectNamespace(realWs);

  // Check agent environment markers & interactive TTY BEFORE any DB access on --apply (records refusal audit).
  if (input.apply) {
    const preGate = checkApplyTerminalEnvAndTty({
      action: "accept",
      realWs,
      principal: input.principal,
      mfHome,
      namespace: ns,
      env: input.env,
    });
    if (!preGate.ok) {
      return preGate.output;
    }
  }

  const modeCheck = inspectWorkspaceModeConsistencyReadOnly({
    workspaceRealPath: realWs,
    mfHome,
    env: input.env,
    forbiddenRoots: effectiveForbidden,
  });
  if (modeCheck.status === "occupancy_unverifiable") {
    return jsonError("accept", "occupancy_unverifiable");
  }
  if (modeCheck.status === "service") {
    return jsonError("accept", "workspace_managed_by_service");
  }
  if (modeCheck.status === "init_incomplete") {
    return jsonError("accept", "init_incomplete");
  }
  if (modeCheck.status !== "manual_active") {
    return jsonError("accept", "mode_mismatch");
  }

  const projectDbPath = join(realWs, ".milestone-flow", "state.sqlite");
  const grantInfo = readManualPrincipalAndGrantReadOnly(
    projectDbPath,
    modeCheck.manualControlDbPath,
    realWs,
  );
  if (!grantInfo.ok) {
    return jsonError("accept", "mode_mismatch");
  }
  if (
    grantInfo.grantPrincipal !== input.principal ||
    grantInfo.manualPrincipal !== input.principal
  ) {
    return jsonError("accept", "principal_mismatch");
  }
  if (grantInfo.grantStatus !== "active") {
    return jsonError("accept", "grant_revoked");
  }

  if (input.apply && !checkManualStoreWritable(mfHome, ns, true)) {
    return jsonError("accept", "manual_store_unwritable");
  }

  if (input.apply && (!input.challengeId || input.challengeId.trim().length === 0)) {
    return jsonError("accept", "challenge_id_required");
  }

  interface AcceptPreviewCardRow {
    readonly card_id: string;
    readonly step_id: string;
    readonly package_id: string;
    readonly review_receipt_id: string | null;
    readonly promotion_id: string | null;
    readonly candidate_digest: string | null;
    readonly status: string;
  }

  type ReadOnlyAcceptInspect =
    | { readonly ok: false; readonly error: string }
    | {
        readonly ok: true;
        readonly runId: string;
        readonly plan: StoredAutonomousPlanBody;
        readonly pres: ManualPresentationRow;
        readonly expired: boolean;
        readonly drifted: boolean;
        readonly driftReason: string | null;
        readonly normalizedReopenCards: readonly string[];
        readonly previewCards: readonly AcceptPreviewCardRow[];
      };

  const snapInspect = readSqliteViaConsistentSnapshot<ReadOnlyAcceptInspect>(projectDbPath, (db) => {
    if (!tableExists(db, "runs")) {
      return { ok: false, error: "no_active_run" };
    }
    const run = db
      .prepare(
        `SELECT run_id, intent, frozen_body
         FROM runs
         WHERE project_id=?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(modeCheck.projectId) as
      | { readonly run_id: string; readonly intent: string; readonly frozen_body: string }
      | undefined;
    if (!run) {
      return { ok: false, error: "no_active_run" };
    }
    if (run.intent === "completed") {
      return { ok: false, error: "run_already_completed" };
    }
    if (run.intent !== "running") {
      return { ok: false, error: "no_active_run" };
    }
    if (!tableExists(db, "acceptance_presentations")) {
      return { ok: false, error: "no_active_presentation" };
    }

    const plan = JSON.parse(run.frozen_body) as StoredAutonomousPlanBody;
    let pres: ManualPresentationRow | undefined;

    if (input.challengeId !== undefined && input.challengeId.trim().length > 0) {
      const cid = input.challengeId.trim();
      const byCid = db
        .prepare(
          `SELECT presentation_id, run_id, project_id, milestone_id, challenge_id, candidate_digest,
                  scope_paths_json, expected_packages_json, expected_files_json, expires_at, status, created_at
           FROM acceptance_presentations
           WHERE run_id=? AND challenge_id=?
           LIMIT 1`,
        )
        .get(run.run_id, cid) as ManualPresentationRow | undefined;
      if (byCid) {
        if (byCid.status !== "presented") {
          return { ok: false, error: "decision_replayed" };
        }
        if (tableExists(db, "acceptance_decision_receipts")) {
          const consumed = db
            .prepare("SELECT 1 FROM acceptance_decision_receipts WHERE challenge_id=? AND consumed_at IS NOT NULL LIMIT 1")
            .get(cid);
          if (consumed) {
            return { ok: false, error: "decision_replayed" };
          }
        }
        pres = byCid;
      } else {
        const anyActive = db
          .prepare("SELECT 1 FROM acceptance_presentations WHERE run_id=? AND status='presented' LIMIT 1")
          .get(run.run_id);
        return { ok: false, error: anyActive ? "challenge_mismatch" : "no_active_presentation" };
      }
    } else {
      pres = db
        .prepare(
          `SELECT presentation_id, run_id, project_id, milestone_id, challenge_id, candidate_digest,
                  scope_paths_json, expected_packages_json, expected_files_json, expires_at, status, created_at
           FROM acceptance_presentations
           WHERE run_id=? AND status='presented'
           ORDER BY created_at DESC, rowid DESC
           LIMIT 1`,
        )
        .get(run.run_id) as ManualPresentationRow | undefined;
      if (!pres) {
        return { ok: false, error: "no_active_presentation" };
      }
    }

    let normalizedReopenCards: string[] = [];
    if (input.decision === "changes_requested") {
      const knownCardIds = new Set(plan.cards.map((c) => c.card_id));
      const rawReopen = input.reopenCards ?? [];
      if (rawReopen.length === 0) {
        return { ok: false, error: "invalid_reopen_targets" };
      }
      const unique = new Set<string>();
      for (let i = 0; i < rawReopen.length; i += 1) {
        const cid = rawReopen[i]!.trim();
        if (!cid || !knownCardIds.has(cid)) {
          return { ok: false, error: "invalid_reopen_targets" };
        }
        unique.add(cid);
      }
      normalizedReopenCards = [...unique].sort(compareTextCodeUnit);
    }

    const previewCards: AcceptPreviewCardRow[] = plan.cards.map((c) => {
      const receipt = tableExists(db, "manual_review_receipts")
        ? (db
            .prepare(
              `SELECT review_receipt_id, promotion_id, candidate_digest, status
               FROM manual_review_receipts
               WHERE run_id=? AND card_id=?
               ORDER BY CASE WHEN status='active' THEN 0 ELSE 1 END, recorded_at DESC, rowid DESC
               LIMIT 1`,
            )
            .get(run.run_id, c.card_id) as
            | {
                readonly review_receipt_id: string;
                readonly promotion_id: string | null;
                readonly candidate_digest: string;
                readonly status: string;
              }
            | undefined)
        : undefined;
      return {
        card_id: c.card_id,
        step_id: c.step_id,
        package_id: c.package_id,
        review_receipt_id: receipt?.review_receipt_id ?? null,
        promotion_id: receipt?.promotion_id ?? null,
        candidate_digest: receipt?.candidate_digest ?? null,
        status: receipt?.status ?? "missing",
      };
    });

    const expired = !Number.isFinite(Date.parse(pres.expires_at)) || Date.parse(pres.expires_at) <= Date.now();
    const live = verifyManualPresentationLiveReadOnly(db, pres, realWs);
    return {
      ok: true,
      runId: run.run_id,
      plan,
      pres,
      expired,
      drifted: !live.ok,
      driftReason: live.ok ? null : "CANDIDATE_DRIFTED",
      normalizedReopenCards,
      previewCards,
    };
  });

  if (!snapInspect.ok) {
    return jsonError("accept", "mode_mismatch");
  }
  if (!snapInspect.value.ok) {
    return jsonError("accept", snapInspect.value.error);
  }

  const { runId, plan, pres, expired, drifted, driftReason, normalizedReopenCards, previewCards } = snapInspect.value;
  const confirmPrefix = pres.candidate_digest.slice(7, 15);

  // Strictly read-only preview (ZERO writes, ZERO audit, ZERO child processes!).
  if (!input.apply) {
    return jsonSuccess({
      action: "accept",
      applied: false,
      decision: input.decision,
      workspace: realWs,
      principal: input.principal,
      run_id: runId,
      milestone_id: pres.milestone_id,
      presentation_id: pres.presentation_id,
      challenge_id: pres.challenge_id,
      expires_at: pres.expires_at,
      expired,
      candidate_digest: pres.candidate_digest,
      confirm_prefix: confirmPrefix,
      scope_paths: JSON.parse(pres.scope_paths_json),
      expected_packages: JSON.parse(pres.expected_packages_json),
      cards: previewCards,
      drifted,
      drift_reason: driftReason,
      reopen_cards: normalizedReopenCards,
      feedback: input.feedback ?? null,
    });
  }

  // Interactive human confirmation prompt requiring exact 8-character lowercase hex confirm_prefix!
  const promptVerdict = promptAndVerifyConfirmation({
    action: "accept",
    realWs,
    principal: input.principal,
    mfHome,
    namespace: ns,
    promptText:
      `Confirm final milestone decision (${input.decision}) for "${pres.milestone_id}" (challenge ${pres.challenge_id}, candidate ${pres.candidate_digest}). Type exact prefix '${confirmPrefix}' to confirm: `,
    expectedConfirmation: confirmPrefix,
  });
  if (!promptVerdict.ok) {
    return promptVerdict.output;
  }

  // Fast post-prompt grant re-check BEFORE opening write.sqlite lock (AC-2b-20b).
  const postPromptGrant = readManualPrincipalAndGrantReadOnly(
    projectDbPath,
    modeCheck.manualControlDbPath,
    realWs,
  );
  if (!postPromptGrant.ok) {
    return jsonError("accept", "mode_mismatch");
  }
  if (
    postPromptGrant.grantPrincipal !== input.principal ||
    postPromptGrant.manualPrincipal !== input.principal
  ) {
    return jsonError("accept", "principal_mismatch");
  }
  if (postPromptGrant.grantStatus !== "active") {
    return jsonError("accept", "grant_revoked");
  }

  const targetChallengeId = input.challengeId!.trim();
  const feedbackText = input.decision === "changes_requested" ? (input.feedback ?? "").trim() : null;

  type AcceptLockOutcome =
    | { readonly ok: false; readonly error: string }
    | { readonly ok: true; readonly payload: Record<string, unknown> };

  const locked = withManualWriteLockSync<AcceptLockOutcome>(
    modeCheck.manualControlRoot,
    realWs,
    () => {
      let projectDb: Database.Database | null = null;
      let manualControlDb: Database.Database | null = null;
      try {
        projectDb = openCompatSqlite(projectDbPath, { readonly: false, busyTimeoutMs: MANUAL_WRITE_LOCK_TIMEOUT_MS });
        projectDb.exec(`PRAGMA busy_timeout = ${MANUAL_WRITE_LOCK_TIMEOUT_MS};`);
        projectDb.exec("PRAGMA foreign_keys = ON;");
        manualControlDb = openCompatSqlite(modeCheck.manualControlDbPath, {
          readonly: false,
          busyTimeoutMs: MANUAL_WRITE_LOCK_TIMEOUT_MS,
        });
        manualControlDb.exec(`PRAGMA busy_timeout = ${MANUAL_WRITE_LOCK_TIMEOUT_MS};`);

        // 1. Re-verify grant/principal/maintenance FIRST inside lock (BEFORE any cross-store reconciliation!).
        const gCheck = verifyLockInternalManualGrantAndMaintenance(
          projectDb,
          manualControlDb,
          realWs,
          input.principal,
        );
        if (!gCheck.ok) {
          return { ok: false, error: gCheck.error };
        }

        ensureManual2bSchema(projectDb);

        // 2. Reconcile any pending cross-store settlements BEFORE entering decision transaction!
        try {
          reconcileManualSettlementJournal(projectDb, manualControlDb);
        } catch (err) {
          if (err instanceof ProtocolError && err.reason_code === "SETTLEMENT_MISMATCH") {
            return { ok: false, error: "settlement_mismatch" };
          }
          throw err;
        }

        type TxOutcome =
          | { readonly kind: "error"; readonly error: string }
          | { readonly kind: "drifted"; readonly discardedAttempts: readonly string[] }
          | { readonly kind: "expired" }
          | {
              readonly kind: "ok";
              readonly decisionReceiptId: string;
              readonly runIntent: "completed" | "running";
              readonly reopenedSteps: readonly string[];
              readonly invalidatedCards: readonly string[];
              readonly invalidatedPackages: readonly string[];
            };

        // 3. Single atomic project transaction containing LIVE disk check at transaction entry (AC-2b-37)!
        let txOut: TxOutcome;
        try {
          txOut = atomic(projectDb, (): TxOutcome => {
          const runRow = projectDb!
            .prepare("SELECT run_id, intent, frozen_body FROM runs WHERE run_id=? LIMIT 1")
            .get(runId) as { readonly run_id: string; readonly intent: string; readonly frozen_body: string } | undefined;
          if (!runRow) {
            return { kind: "error", error: "no_active_presentation" };
          }
          if (runRow.intent === "completed") {
            return { kind: "error", error: "run_already_completed" };
          }
          if (runRow.intent !== "running") {
            return { kind: "error", error: "no_active_presentation" };
          }

          const livePres = projectDb!
            .prepare(
              `SELECT presentation_id, run_id, project_id, milestone_id, challenge_id, candidate_digest,
                      scope_paths_json, expected_packages_json, expected_files_json, expires_at, status, created_at
               FROM acceptance_presentations
               WHERE run_id=? AND challenge_id=?
               LIMIT 1`,
            )
            .get(runId, targetChallengeId) as ManualPresentationRow | undefined;
          if (!livePres) {
            const anyActive = projectDb!
              .prepare("SELECT 1 FROM acceptance_presentations WHERE run_id=? AND status='presented' LIMIT 1")
              .get(runId);
            return { kind: "error", error: anyActive ? "challenge_mismatch" : "no_active_presentation" };
          }
          if (livePres.status !== "presented") {
            return { kind: "error", error: "decision_replayed" };
          }
          const consumed = projectDb!
            .prepare("SELECT 1 FROM acceptance_decision_receipts WHERE challenge_id=? AND consumed_at IS NOT NULL LIMIT 1")
            .get(targetChallengeId);
          if (consumed) {
            return { kind: "error", error: "decision_replayed" };
          }

          // Live disk check INSIDE project transaction (wins over expiry when both drifted & expired)!
          const liveVerify = verifyManualPresentationLiveReadOnly(projectDb!, livePres, realWs);
          if (!liveVerify.ok) {
            const driftSummary = applyManualPostReviewDriftInvalidation(
              projectDb!,
              manualControlDb,
              runId,
              realWs,
              { alreadyInTx: true },
            );
            return { kind: "drifted", discardedAttempts: driftSummary.discarded_attempts };
          }

          // Pure expiry check (preserves all review receipts, acceptances, package integrations & checkpoints)!
          const nowMs = Date.now();
          const nowIso = new Date(nowMs).toISOString();
          if (!Number.isFinite(Date.parse(livePres.expires_at)) || Date.parse(livePres.expires_at) <= nowMs) {
            projectDb!
              .prepare(
                "UPDATE acceptance_presentations SET status='stale', decided_at=? WHERE presentation_id=? AND status='presented'",
              )
              .run(nowIso, livePres.presentation_id);
            projectDb!
              .prepare("UPDATE runs SET wait_reason='presentation_expired' WHERE run_id=? AND intent='running'")
              .run(runId);
            return { kind: "expired" };
          }

          // Verify ALL steps completed, ALL active review receipts, ALL matching card_acceptances,
          // and ALL declared packages (including cardless packages) have latest status === 'passed'!
          const livePlan = JSON.parse(runRow.frozen_body) as StoredAutonomousPlanBody;
          const completeness = verifyManualMilestoneCompletenessInTx(projectDb!, runId, livePlan);
          if (!completeness.ok) {
            return { kind: "error", error: "candidate_drifted" };
          }

          const decisionReceiptId = randomUUID();
          const sessionRef = `manual-cli:${input.principal}`;

          projectDb!
            .prepare(
              `INSERT INTO acceptance_decision_receipts(
                 receipt_id, challenge_id, candidate_digest, decision, verified_actor_ref,
                 verified_session_ref, reopen_card_ids_json, feedback_text, issued_at, expires_at, consumed_at)
               VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
            )
            .run(
              decisionReceiptId,
              livePres.challenge_id,
              livePres.candidate_digest,
              input.decision,
              input.principal,
              sessionRef,
              JSON.stringify(normalizedReopenCards),
              feedbackText,
              nowIso,
              livePres.expires_at,
              nowIso,
            );

          if (input.decision === "accept") {
            projectDb!
              .prepare(
                `UPDATE acceptance_presentations
                 SET status='accepted', decision_receipt_id=?, feedback_text=NULL, decided_at=?
                 WHERE presentation_id=? AND status='presented'`,
              )
              .run(decisionReceiptId, nowIso, livePres.presentation_id);
            projectDb!
              .prepare("UPDATE runs SET intent='completed', wait_reason=NULL WHERE run_id=? AND intent='running'")
              .run(runId);
            insertProjectDomainEventInTx(projectDb!, modeCheck.projectId, "milestone_accepted_manual", {
              run_id: runId,
              presentation_id: livePres.presentation_id,
              challenge_id: livePres.challenge_id,
              candidate_digest: livePres.candidate_digest,
              decision_receipt_id: decisionReceiptId,
              principal: input.principal,
            });
            return {
              kind: "ok",
              decisionReceiptId,
              runIntent: "completed",
              reopenedSteps: [],
              invalidatedCards: [],
              invalidatedPackages: [],
            };
          }

          // decision === 'changes_requested': transitive downstream reopen + cardless package invalidation!
          const allSteps = projectDb!
            .prepare("SELECT node_id, dependencies, lifecycle FROM steps WHERE run_id=?")
            .all(runId) as Array<{ readonly node_id: string; readonly dependencies: string; readonly lifecycle: string }>;
          const stepByCard = new Map(livePlan.cards.map((c) => [c.card_id, c.step_id]));
          const cardByStep = new Map(livePlan.cards.map((c) => [c.step_id, c]));

          const affectedSteps = new Set<string>();
          const affectedCards = new Set<string>();
          const affectedPackages = new Set<string>(getCardlessPackageIds(livePlan));

          for (const cid of normalizedReopenCards) {
            const sid = stepByCard.get(cid);
            const spec = sid ? cardByStep.get(sid) : undefined;
            if (sid) affectedSteps.add(sid);
            affectedCards.add(cid);
            if (spec) affectedPackages.add(spec.package_id);
          }

          let grew = true;
          while (grew) {
            grew = false;
            for (const s of allSteps) {
              let deps: string[] = [];
              try {
                deps = JSON.parse(s.dependencies) as string[];
              } catch {
                deps = [];
              }
              if (deps.some((d) => affectedSteps.has(d)) && !affectedSteps.has(s.node_id)) {
                affectedSteps.add(s.node_id);
                const mapped = cardByStep.get(s.node_id);
                if (mapped) {
                  affectedCards.add(mapped.card_id);
                  affectedPackages.add(mapped.package_id);
                }
                grew = true;
              }
            }
          }

          const completedUnaffected = new Set<string>();
          for (const s of allSteps) {
            if (!affectedSteps.has(s.node_id) && s.lifecycle === "completed") {
              completedUnaffected.add(s.node_id);
            }
          }

          for (const s of allSteps) {
            if (!affectedSteps.has(s.node_id)) continue;
            projectDb!
              .prepare("DELETE FROM step_checkpoints WHERE run_id=? AND node_id=?")
              .run(runId, s.node_id);
            let deps: string[] = [];
            try {
              deps = JSON.parse(s.dependencies) as string[];
            } catch {
              deps = [];
            }
            const nextLifecycle = deps.every((d) => !affectedSteps.has(d) && completedUnaffected.has(d))
              ? "ready"
              : "pending";
            projectDb!
              .prepare(
                `UPDATE steps
                 SET lifecycle=?, active_attempt_id=NULL, disposition='user_changes_requested'
                 WHERE run_id=? AND node_id=?`,
              )
              .run(nextLifecycle, runId, s.node_id);
          }

          for (const cid of affectedCards) {
            projectDb!
              .prepare(
                `UPDATE manual_review_receipts
                 SET status='invalidated', invalidated_reason='user_changes_requested', invalidated_at=?
                 WHERE run_id=? AND card_id=? AND status='active'`,
              )
              .run(nowIso, runId, cid);
            projectDb!
              .prepare(
                `UPDATE card_acceptances
                 SET status='invalidated', invalidated_reason='user_changes_requested', invalidated_at=?
                 WHERE run_id=? AND card_id=? AND status='accepted'`,
              )
              .run(nowIso, runId, cid);
          }

          for (const pkgId of affectedPackages) {
            projectDb!
              .prepare(
                `UPDATE package_integrations
                 SET status='invalidated', invalidated_reason='user_changes_requested'
                 WHERE run_id=? AND package_id=? AND status='passed'`,
              )
              .run(runId, pkgId);
          }

          projectDb!
            .prepare(
              `UPDATE acceptance_presentations
               SET status='changes_requested', decision_receipt_id=?, feedback_text=?, decided_at=?
               WHERE presentation_id=? AND status='presented'`,
            )
            .run(decisionReceiptId, feedbackText, nowIso, livePres.presentation_id);
          projectDb!
            .prepare("UPDATE runs SET wait_reason=NULL WHERE run_id=? AND intent='running'")
            .run(runId);

          const sortedReopenedSteps = [...affectedSteps].sort(compareTextCodeUnit);
          const sortedInvalidatedCards = [...affectedCards].sort(compareTextCodeUnit);
          const sortedInvalidatedPackages = [...affectedPackages].sort(compareTextCodeUnit);
          insertProjectDomainEventInTx(projectDb!, modeCheck.projectId, "milestone_changes_requested_manual", {
            run_id: runId,
            presentation_id: livePres.presentation_id,
            challenge_id: livePres.challenge_id,
            candidate_digest: livePres.candidate_digest,
            decision_receipt_id: decisionReceiptId,
            reopen_cards: normalizedReopenCards,
            reopened_steps: sortedReopenedSteps,
            invalidated_cards: sortedInvalidatedCards,
            invalidated_packages: sortedInvalidatedPackages,
            feedback: feedbackText,
            principal: input.principal,
          });
          return {
            kind: "ok",
            decisionReceiptId,
            runIntent: "running",
            reopenedSteps: sortedReopenedSteps,
            invalidatedCards: sortedInvalidatedCards,
            invalidatedPackages: sortedInvalidatedPackages,
          };
          });
        } catch {
          return { ok: false, error: "accept_commit_failed" };
        }

        if (txOut.kind === "drifted") {
          if (txOut.discardedAttempts.length > 0) {
            try {
              reconcileManualSettlementJournal(projectDb, manualControlDb);
            } catch (err) {
              if (err instanceof ProtocolError && err.reason_code === "SETTLEMENT_MISMATCH") {
                return { ok: false, error: "settlement_mismatch" };
              }
              return { ok: false, error: "accept_commit_failed" };
            }
          }
          return { ok: false, error: "candidate_drifted" };
        }
        if (txOut.kind === "expired") {
          return { ok: false, error: "presentation_expired" };
        }
        if (txOut.kind === "error") {
          return { ok: false, error: txOut.error };
        }

        if (input.decision === "accept") {
          return {
            ok: true,
            payload: {
              action: "accept",
              applied: true,
              decision: "accept",
              workspace: realWs,
              principal: input.principal,
              run_id: runId,
              milestone_id: pres.milestone_id,
              presentation_id: pres.presentation_id,
              challenge_id: pres.challenge_id,
              decision_receipt_id: txOut.decisionReceiptId,
              candidate_digest: pres.candidate_digest,
              run_intent: txOut.runIntent,
            },
          };
        }

        return {
          ok: true,
          payload: {
            action: "accept",
            applied: true,
            decision: "changes_requested",
            workspace: realWs,
            principal: input.principal,
            run_id: runId,
            milestone_id: pres.milestone_id,
            presentation_id: pres.presentation_id,
            challenge_id: pres.challenge_id,
            decision_receipt_id: txOut.decisionReceiptId,
            candidate_digest: pres.candidate_digest,
            run_intent: txOut.runIntent,
            reopened_steps: txOut.reopenedSteps,
            invalidated_cards: txOut.invalidatedCards,
            invalidated_packages: txOut.invalidatedPackages,
            feedback: feedbackText,
          },
        };
      } finally {
        if (manualControlDb !== null) {
          try { manualControlDb.close(); } catch { /* ignore */ }
        }
        if (projectDb !== null) {
          try { projectDb.close(); } catch { /* ignore */ }
        }
      }
    },
  );

  if (!locked.ok) {
    return jsonError("accept", "manual_store_unwritable");
  }
  if (!locked.value.ok) {
    return jsonError("accept", locked.value.error);
  }
  return jsonSuccess(locked.value.payload);
}
