// Safe install and uninstall commands for the milestone-flow unified CLI.
// Dry-run by default (outputs formatted JSON plan, zero writes); --apply acquires shared
// <MILESTONE_FLOW_HOME>/config/install.lock, re-plans mcp.json under lock, creates 0600 backups,
// and uses O_EXCL | O_NOFOLLOW atomic writes with post-write hook-config validation & rollback.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { loadAgyHookConfig } from "../host/agy/hook-entry.ts";
import { assessAgyVersion } from "../host/agy/version-matrix.ts";
import { loadClaudeHookConfig } from "../host/claude-code/hook-entry.ts";
import { assessClaudeCodeVersion } from "../host/claude-code/version-matrix.ts";
import { loadCodexHookConfig } from "../host/codex/hook-entry.ts";
import { assessCodexVersion } from "../host/codex/version-matrix.ts";
import { loadGrokBuildHookConfig } from "../host/grokbuild/hook-entry.ts";
import { assessGrokBuildVersion } from "../host/grokbuild/version-matrix.ts";
import { loadOpenCodeHookConfig } from "../host/opencode/hook-entry.ts";
import { assessOpenCodeVersion, isOpenCodeV2Version } from "../host/opencode/version-matrix.ts";
import { MILESTONE_FLOW_HOME_ENV, trustedStorageRoot } from "../host/shared/storage-locator.ts";
import {
  canonicalizeExistingOrParent,
  defaultForbiddenRoots,
  isEqualOrWithin,
  isEqualOrWithinPhysical,
  isNonEmptyAbsolutePath,
  isPathInAnyRoot,
  isValidPrincipal,
  normalizeForbiddenRoots,
  resolveExistingPathPosixOrder,
  resolveNonSymlinkDirPath,
  resolveParentAnchoredPath,
} from "../host/shared/trusted-paths.ts";
import {
  loadMilestoneFlowMcpConfig,
  MAX_MCP_CONFIG_BYTES,
  MAX_MCP_WORKSPACES,
  readBoundedRegularConfigFile,
  validateMilestoneFlowMcpConfigObject,
} from "../mcp/config.ts";
import { atomicWriteFile, writeBackupFile } from "./fs-write.ts";
import { isOwnedOpenCodePlugin, mergeHostConfig, removeHostConfig } from "./host-config.ts";
import { detectCliRuntimeInfo, type CliRuntimeInfo } from "./install-channel.ts";
import {
  agyStateDirPath,
  auditLogFilePath,
  buildHookCommands,
  defaultAgyDataDir,
  defaultBinaryFilePath,
  hookConfigFilePath,
  isHomeEnvExplicitlySet,
  isWindowsSupportedHookHost,
  legacyOpenCodePluginPath,
  mcpConfigFilePath,
  resolveCodexHomeDir,
  resolveHostConfigPath,
  resolveMilestoneFlowHome,
  resolveUserHome,
  workspaceProjectNamespace,
  type SupportedHost,
} from "./paths.ts";
import type { CliCommandOutput } from "./trim.ts";

export interface InstallCommandInput {
  readonly host: SupportedHost;
  readonly workspace: string;
  readonly principal: string | undefined;
  readonly hostVersion: string | undefined;
  readonly agyDataDir?: string;
  readonly legacyCursor?: boolean;
  readonly bin?: string;
  readonly apply: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots?: readonly string[];
  readonly now?: () => number;
  readonly platform?: string;
  readonly runtimeInfo?: CliRuntimeInfo;
}

export interface InstallMcpCommandInput {
  readonly workspace: string;
  readonly principal: string | undefined;
  readonly bin?: string;
  readonly apply: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots?: readonly string[];
  readonly now?: () => number;
  readonly platform?: string;
  readonly runtimeInfo?: CliRuntimeInfo;
}

export interface UninstallCommandInput {
  readonly host: SupportedHost;
  readonly workspace: string;
  readonly legacyCursor?: boolean;
  readonly apply: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots?: readonly string[];
  readonly now?: () => number;
  readonly platform?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonOut(obj: unknown, exitCode = 0, stderr = ""): CliCommandOutput {
  return {
    exitCode,
    stdout: `${JSON.stringify(obj, null, 2)}\n`,
    stderr,
  };
}

function failAction(action: "install" | "uninstall", error: string): CliCommandOutput {
  return jsonOut({ action, error }, 2, `milestone-flow ${action}: ${error}\n`);
}

function lockConflictError(action: "install" | "uninstall", lockPath: string): CliCommandOutput {
  return jsonOut(
    { action, error: "install_in_progress", lockPath },
    2,
    `milestone-flow ${action}: install_in_progress (${lockPath}; delete this file if no install or uninstall is running)\n`,
  );
}

function staleWorkspaceError(
  action: "install" | "uninstall",
  mcpConfigPath: string,
  staleWorkspaces: readonly string[],
): CliCommandOutput {
  const recovery = `Remove missing workspace entries from ${mcpConfigPath} (or recreate the deleted directories), then re-run milestone-flow install.`;
  return jsonOut(
    {
      action,
      error: "mcp_config_stale_workspace",
      mcpConfigPath,
      staleWorkspaces: [...staleWorkspaces],
      recovery,
    },
    2,
    `milestone-flow ${action}: mcp_config_stale_workspace (${staleWorkspaces.join(", ")}); ${recovery}\n`,
  );
}

function isSupportedHostVersion(host: SupportedHost, version: unknown): version is string {
  if (host === "claude-code") return assessClaudeCodeVersion(version).status === "supported";
  if (host === "codex") return assessCodexVersion(version).status === "supported";
  if (host === "opencode") return assessOpenCodeVersion(version).status === "supported";
  if (host === "grokbuild") return assessGrokBuildVersion(version).status === "supported";
  return assessAgyVersion(version).status === "supported";
}

function isWorkspaceScopedHost(host: SupportedHost): boolean {
  return host === "agy" || host === "opencode" || host === "grokbuild";
}

/** Verify every directory ancestor between realWorkspace and dirname(hostCfgPath) is a real non-symlink dir (or missing). */
export function isWorkspaceHostSubdirSafe(realWorkspace: string, hostCfgPath: string): boolean {
  const targetDir = dirname(hostCfgPath);
  const rel = relative(realWorkspace, targetDir);
  if (rel.length === 0 || isAbsolute(rel)) {
    return false;
  }
  const parts = rel.split(sep);
  let cur = realWorkspace;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (part.length === 0 || part === "." || part === "..") {
      return false;
    }
    cur = join(cur, part);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return false;
      }
    } catch (err) {
      const code = (err as { readonly code?: unknown } | null)?.code;
      if (code === "ENOENT") {
        return true;
      }
      return false;
    }
  }
  return true;
}

function resolveValidWorkspace(rawWorkspace: string): string | null {
  if (!isNonEmptyAbsolutePath(rawWorkspace)) {
    return null;
  }
  try {
    const real = resolveExistingPathPosixOrder(rawWorkspace);
    if (!statSync(real).isDirectory()) {
      return null;
    }
    return real;
  } catch {
    return null;
  }
}

function detectPersistedLegacyCursor(hookCfgPath: string): boolean {
  try {
    const st = lstatSync(hookCfgPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > 64 * 1024) {
      return false;
    }
    const parsed: unknown = JSON.parse(readFileSync(hookCfgPath, "utf8"));
    return isPlainObject(parsed) && parsed.legacyCursor === true;
  } catch {
    return false;
  }
}

function inspectOwnedLegacyOpenCodePlugin(
  realWorkspace: string,
  marker: string,
): { readonly owned: true; readonly path: string; readonly content: string } | { readonly owned: false; readonly path: string } {
  const legacyPath = legacyOpenCodePluginPath(realWorkspace);
  if (!isWorkspaceHostSubdirSafe(realWorkspace, legacyPath)) {
    return { owned: false, path: legacyPath };
  }
  const readRes = readExistingRegularFile(legacyPath);
  if (readRes.status !== "ok" || !isOwnedOpenCodePlugin(readRes.content, marker)) {
    return { owned: false, path: legacyPath };
  }
  return { owned: true, path: legacyPath, content: readRes.content };
}

function removeOwnedLegacyOpenCodePlugin(legacyPath: string): void {
  unlinkSync(legacyPath);
  try {
    rmdirSync(dirname(legacyPath));
  } catch {
    // Only remove legacy .opencode/plugins/milestone-flow directory if empty.
  }
}

function readExistingRegularFile(
  filePath: string,
):
  | { readonly status: "missing" }
  | { readonly status: "ok"; readonly content: string }
  | { readonly status: "not_regular" } {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { status: "not_regular" };
    }
    return { status: "ok", content: readFileSync(filePath, "utf8") };
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code === "ENOENT") {
      return { status: "missing" };
    }
    return { status: "not_regular" };
  }
}

function hostConfigUnchangedSince(filePath: string, plannedContent: string | null): boolean {
  const current = readExistingRegularFile(filePath);
  if (current.status === "not_regular") {
    return false;
  }
  const currentContent = current.status === "ok" ? current.content : null;
  return currentContent === plannedContent;
}

type FileSnapshot =
  | { readonly ok: true; readonly exists: true; readonly content: string; readonly mode: number }
  | { readonly ok: true; readonly exists: false }
  | { readonly ok: false };

function snapshotRegularFile(filePath: string): FileSnapshot {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { ok: false };
    }
    return {
      ok: true,
      exists: true,
      content: readFileSync(filePath, "utf8"),
      mode: st.mode & 0o777,
    };
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code === "ENOENT") {
      return { ok: true, exists: false };
    }
    return { ok: false };
  }
}

function restoreFileSnapshot(filePath: string, snap: FileSnapshot): void {
  if (!snap.ok) {
    return;
  }
  try {
    if (snap.exists) {
      atomicWriteFile(filePath, snap.content, snap.mode);
      if (process.platform !== "win32") {
        chmodSync(filePath, snap.mode);
      }
    } else {
      unlinkSync(filePath);
    }
  } catch {
    // Best-effort rollback cleanup.
  }
}

function restoreFileSnapshotIfUnchanged(
  filePath: string,
  expectedWrittenContent: string,
  snap: FileSnapshot,
): void {
  if (!snap.ok) {
    return;
  }
  const current = readExistingRegularFile(filePath);
  if (current.status !== "ok" || current.content !== expectedWrittenContent) {
    return;
  }
  restoreFileSnapshot(filePath, snap);
}

function ensurePrivateDirTracked(dirPath: string): boolean {
  try {
    const st = statSync(dirPath);
    if (!st.isDirectory()) {
      throw new Error("dir_not_directory");
    }
    return false;
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code !== "ENOENT") {
      throw err;
    }
  }
  try {
    lstatSync(dirPath);
    throw new Error("dir_not_directory");
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code !== "ENOENT") {
      throw err;
    }
  }
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    chmodSync(dirPath, 0o700);
  }
  return true;
}

interface InstallLockHandle {
  readonly lockPath: string;
  readonly token: string;
}

type AcquireLockResult =
  | { readonly ok: true; readonly handle: InstallLockHandle }
  | { readonly ok: false; readonly reason: "in_progress" | "write_failed" };

function acquireInstallLock(lockPath: string): AcquireLockResult {
  try {
    const dirStat = statSync(dirname(lockPath));
    if (!dirStat.isDirectory()) {
      return { ok: false, reason: "write_failed" };
    }
  } catch {
    return { ok: false, reason: "write_failed" };
  }

  try {
    lstatSync(lockPath);
    return { ok: false, reason: "in_progress" };
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code !== "ENOENT") {
      return { ok: false, reason: "write_failed" };
    }
  }

  const token = randomBytes(16).toString("hex");
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (constants.O_NOFOLLOW ?? 0);

  let fd: number | null = null;
  let created = false;
  try {
    fd = openSync(lockPath, flags, 0o600);
    created = true;
    const payload = `${JSON.stringify({ schemaVersion: 1, pid: process.pid, token })}\n`;
    writeSync(fd, payload, undefined, "utf8");
    closeSync(fd);
    fd = null;
    if (process.platform !== "win32") {
      chmodSync(lockPath, 0o600);
    }
    return { ok: true, handle: { lockPath, token } };
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
    if (created) {
      try {
        unlinkSync(lockPath);
      } catch {
        // Ignore cleanup errors.
      }
    }
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code === "EEXIST") {
      return { ok: false, reason: "in_progress" };
    }
    return { ok: false, reason: "write_failed" };
  }
}

function releaseInstallLock(handle: InstallLockHandle): void {
  try {
    const st = lstatSync(handle.lockPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return;
    }
    const parsed: unknown = JSON.parse(readFileSync(handle.lockPath, "utf8"));
    if (!isPlainObject(parsed) || parsed.token !== handle.token) {
      return;
    }
    unlinkSync(handle.lockPath);
  } catch {
    // Never throw on release; preserve foreign or non-regular lock files.
  }
}

type McpPlanError =
  | {
      readonly ok: false;
      readonly error:
        | "mcp_config_not_regular"
        | "mcp_config_unparseable"
        | "mcp_config_invalid"
        | "principal_conflict"
        | "mcp_config_full"
        | "storage_root_invalid";
    }
  | {
      readonly ok: false;
      readonly error: "mcp_config_stale_workspace";
      readonly staleWorkspaces: readonly string[];
    };

type McpPlanResult =
  | {
      readonly ok: true;
      readonly changed: boolean;
      readonly change: "added" | "updated" | "unchanged";
      readonly nextText: string | null;
    }
  | McpPlanError;

function mcpPlanErrorOutput(mcpPath: string, err: McpPlanError): CliCommandOutput {
  if (err.error === "mcp_config_stale_workspace") {
    return staleWorkspaceError("install", mcpPath, err.staleWorkspaces);
  }
  return failAction("install", err.error);
}

function validateCandidateMcpDoc(
  candidateDoc: Record<string, unknown>,
  mcpPath: string,
  forbiddenRoots: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): { readonly ok: true } | McpPlanError {
  const canonicalMcp = canonicalizeExistingOrParent(mcpPath);
  if (canonicalMcp === null) {
    return { ok: false, error: "mcp_config_invalid" };
  }
  const anchoredMcp = resolveParentAnchoredPath(mcpPath) ?? canonicalMcp;
  const validation = validateMilestoneFlowMcpConfigObject(candidateDoc, {
    realConfigPath: canonicalMcp,
    anchoredConfigPath: anchoredMcp,
    forbiddenRoots,
    env,
  });
  if (!validation.ok) {
    if (validation.reason === "stale_workspace") {
      return {
        ok: false,
        error: "mcp_config_stale_workspace",
        staleWorkspaces: validation.staleWorkspaces,
      };
    }
    return { ok: false, error: "mcp_config_invalid" };
  }
  return { ok: true };
}

function readExistingMcpConfigFile(
  filePath: string,
):
  | { readonly status: "missing" }
  | { readonly status: "too_large" }
  | { readonly status: "ok"; readonly content: string }
  | { readonly status: "not_regular" } {
  return readBoundedRegularConfigFile(filePath, MAX_MCP_CONFIG_BYTES);
}

function prepareMcpConfigMerge(
  mcpPath: string,
  realWorkspace: string,
  principal: string,
  forbiddenRoots: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): McpPlanResult {
  const existing = readExistingMcpConfigFile(mcpPath);
  if (existing.status === "not_regular") {
    return { ok: false, error: "mcp_config_not_regular" };
  }
  if (existing.status === "too_large") {
    return { ok: false, error: "mcp_config_full" };
  }

  if (existing.status === "missing") {
    const nextDoc: Record<string, unknown> = {
      schemaVersion: 1,
      workspaces: [{ path: realWorkspace, authenticatedPrincipal: principal }],
    };
    const nextText = `${JSON.stringify(nextDoc, null, 2)}\n`;
    if (Buffer.byteLength(nextText, "utf8") > MAX_MCP_CONFIG_BYTES) {
      return { ok: false, error: "mcp_config_full" };
    }
    const validNew = validateCandidateMcpDoc(nextDoc, mcpPath, forbiddenRoots, env);
    if (!validNew.ok) {
      return validNew;
    }
    return {
      ok: true,
      changed: true,
      change: "added",
      nextText,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(existing.content);
  } catch {
    return { ok: false, error: "mcp_config_unparseable" };
  }
  if (!isPlainObject(parsed) || parsed.schemaVersion !== 1 || !Array.isArray(parsed.workspaces)) {
    return { ok: false, error: "mcp_config_unparseable" };
  }

  const existingWorkspaces: unknown[] = [];
  let matched = false;
  for (let i = 0; i < parsed.workspaces.length; i += 1) {
    const entry = parsed.workspaces[i];
    if (
      !isPlainObject(entry) ||
      typeof entry.path !== "string" ||
      typeof entry.authenticatedPrincipal !== "string"
    ) {
      return { ok: false, error: "mcp_config_unparseable" };
    }
    const entryCanon = canonicalizeExistingOrParent(entry.path);
    if (entryCanon !== null && entryCanon === realWorkspace) {
      if (entry.authenticatedPrincipal !== principal) {
        return { ok: false, error: "principal_conflict" };
      }
      matched = true;
    }
    existingWorkspaces.push(entry);
  }

  let candidateDoc: Record<string, unknown> = parsed;
  let nextText: string | null = null;

  if (!matched) {
    if (existingWorkspaces.length >= MAX_MCP_WORKSPACES) {
      return { ok: false, error: "mcp_config_full" };
    }

    const nextObj: Record<string, unknown> = {
      ...parsed,
      schemaVersion: 1,
      workspaces: [
        ...existingWorkspaces,
        {
          path: realWorkspace,
          authenticatedPrincipal: principal,
        },
      ],
    };
    const formatted = `${JSON.stringify(nextObj, null, 2)}\n`;
    if (Buffer.byteLength(formatted, "utf8") > MAX_MCP_CONFIG_BYTES) {
      return { ok: false, error: "mcp_config_full" };
    }
    candidateDoc = nextObj;
    nextText = formatted;
  }

  if (Object.prototype.hasOwnProperty.call(parsed, "storageRoot")) {
    if (
      typeof parsed.storageRoot !== "string" ||
      trustedStorageRoot({ root: parsed.storageRoot, forbiddenRoots }, realWorkspace) === null
    ) {
      return { ok: false, error: "storage_root_invalid" };
    }
  }
  if (Object.prototype.hasOwnProperty.call(parsed, "controlRoot")) {
    if (
      typeof parsed.controlRoot !== "string" ||
      trustedStorageRoot({ root: parsed.controlRoot, forbiddenRoots }, realWorkspace) === null
    ) {
      return { ok: false, error: "storage_root_invalid" };
    }
  }

  // Validate the resulting config against the exact runtime MCP loader rules (including stale/deleted
  // workspaces, key whitelists, duplicate canonical paths, and containment) BEFORE any write!
  const validCandidate = validateCandidateMcpDoc(candidateDoc, mcpPath, forbiddenRoots, env);
  if (!validCandidate.ok) {
    return validCandidate;
  }

  if (matched) {
    return {
      ok: true,
      changed: false,
      change: "unchanged",
      nextText: null,
    };
  }

  return {
    ok: true,
    changed: true,
    change: "updated",
    nextText,
  };
}

function diagnoseWrittenMcpFailure(
  mcpPath: string,
  forbiddenRoots: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): CliCommandOutput {
  try {
    const readRes = readExistingMcpConfigFile(mcpPath);
    if (readRes.status === "too_large") {
      return failAction("install", "mcp_config_full");
    }
    if (readRes.status === "ok") {
      const parsed: unknown = JSON.parse(readRes.content);
      if (isPlainObject(parsed)) {
        const res = validateCandidateMcpDoc(parsed, mcpPath, forbiddenRoots, env);
        if (!res.ok) {
          return mcpPlanErrorOutput(mcpPath, res);
        }
      }
    }
  } catch {
    // Fall back to generic mcp_config_invalid.
  }
  return failAction("install", "mcp_config_invalid");
}

function validateStorageRootDir(
  rawMfHome: string,
  realWorkspace: string,
  effectiveForbidden: readonly string[],
): string | null {
  if (!isNonEmptyAbsolutePath(rawMfHome)) {
    return null;
  }
  const canonicalRoot = trustedStorageRoot(
    { root: rawMfHome, forbiddenRoots: effectiveForbidden },
    realWorkspace,
  );
  if (canonicalRoot === null) {
    return null;
  }
  try {
    const st = statSync(canonicalRoot);
    return st.isDirectory() ? canonicalRoot : null;
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    return code === "ENOENT" ? canonicalRoot : null;
  }
}

function validateWrittenHookConfig(
  host: SupportedHost,
  hookCfgPath: string,
  forbiddenRoots: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  if (host === "claude-code") {
    return loadClaudeHookConfig(hookCfgPath, forbiddenRoots, env).ok;
  }
  if (host === "codex") {
    return loadCodexHookConfig(hookCfgPath, forbiddenRoots, env).ok;
  }
  if (host === "opencode") {
    return loadOpenCodeHookConfig(hookCfgPath, forbiddenRoots, env).ok;
  }
  if (host === "grokbuild") {
    return loadGrokBuildHookConfig(hookCfgPath, forbiddenRoots, env).ok;
  }
  return loadAgyHookConfig(hookCfgPath, forbiddenRoots, env).ok;
}

export function runInstallMcpCommand(input: InstallMcpCommandInput): CliCommandOutput {
  const effectivePlatform = input.platform !== undefined ? input.platform : process.platform;
  const userHome = resolveUserHome(input.env);
  const rawMfHome = resolveMilestoneFlowHome(input.env, userHome);
  const effectiveForbidden = normalizeForbiddenRoots(
    input.forbiddenRoots !== undefined ? input.forbiddenRoots : defaultForbiddenRoots(input.env),
  );

  // 1. workspace_invalid
  const realWorkspace = resolveValidWorkspace(input.workspace);
  if (realWorkspace === null) {
    return failAction("install", "workspace_invalid");
  }

  // 2. principal_invalid
  if (!isValidPrincipal(input.principal)) {
    return failAction("install", "principal_invalid");
  }
  const principal = input.principal;

  // 3. storage_root_invalid
  const mfHome = validateStorageRootDir(rawMfHome, realWorkspace, effectiveForbidden);
  if (mfHome === null) {
    return failAction("install", "storage_root_invalid");
  }

  // 4. bin_invalid (no shell quotability check because MCP config does not pass through a shell)
  let binPath: string;
  if (input.bin !== undefined) {
    binPath = input.bin;
  } else {
    const runtimeInfo = input.runtimeInfo ?? detectCliRuntimeInfo({ platform: effectivePlatform });
    if (runtimeInfo.is_ephemeral_npx) {
      return jsonOut(
        {
          action: "install",
          error: "ephemeral_npx_bin",
          hint: "Install globally with 'npm install -g milestone-flow' or pass --bin <stable-path>.",
        },
        2,
        "milestone-flow install: ephemeral_npx_bin (refusing to persist temporary npx cache path; run 'npm install -g milestone-flow' or pass --bin <path>)\n",
      );
    }
    const autoBin =
      effectivePlatform === process.platform &&
      (runtimeInfo.channel === "npm" || runtimeInfo.channel === "binary") &&
      runtimeInfo.stable_cli_bin !== null
        ? runtimeInfo.stable_cli_bin
        : null;
    binPath = autoBin ?? defaultBinaryFilePath(mfHome, effectivePlatform);
  }
  if (!isNonEmptyAbsolutePath(binPath)) {
    return failAction("install", "bin_invalid");
  }
  const allForbidden = normalizeForbiddenRoots([realWorkspace, ...effectiveForbidden]);
  const canonBin = canonicalizeExistingOrParent(binPath);
  const anchoredBin = resolveParentAnchoredPath(binPath);
  if (
    canonBin === null ||
    isPathInAnyRoot(canonBin, allForbidden) ||
    (anchoredBin !== null && isPathInAnyRoot(anchoredBin, allForbidden))
  ) {
    return failAction("install", "bin_invalid");
  }
  let binExistsAsFile = false;
  try {
    binExistsAsFile = statSync(canonBin).isFile();
  } catch {
    binExistsAsFile = false;
  }
  if (input.apply && !binExistsAsFile) {
    return failAction("install", "bin_invalid");
  }

  // 5. Dry-run plan for mcp.json
  const mcpPath = mcpConfigFilePath(mfHome);
  const mcpPlan = prepareMcpConfigMerge(mcpPath, realWorkspace, principal, effectiveForbidden, input.env);
  if (!mcpPlan.ok) {
    return mcpPlanErrorOutput(mcpPath, mcpPlan);
  }

  const mcpArgs = ["mcp", "--config", mcpPath, "--workspace", realWorkspace];
  const mcpServerCommand = [binPath, ...mcpArgs];
  const includeEnv = isHomeEnvExplicitlySet(input.env);
  const envBlock = { [MILESTONE_FLOW_HOME_ENV]: mfHome };
  const clientConfigs = {
    mcpServers: {
      mcpServers: {
        "milestone-flow": {
          command: binPath,
          args: mcpArgs,
          ...(includeEnv ? { env: envBlock } : {}),
        },
      },
    },
    vscode: {
      servers: {
        "milestone-flow": {
          type: "stdio",
          command: binPath,
          args: mcpArgs,
          ...(includeEnv ? { env: envBlock } : {}),
        },
      },
    },
    opencode: {
      mcp: {
        "milestone-flow": {
          type: "local",
          command: mcpServerCommand,
          enabled: true,
          ...(includeEnv ? { environment: envBlock } : {}),
        },
      },
    },
    opencodeV2: {
      $schema: "https://opencode.ai/config.json",
      mcp: {
        servers: {
          "milestone-flow": {
            type: "local",
            command: mcpServerCommand,
            ...(includeEnv ? { environment: envBlock } : {}),
          },
        },
      },
    },
  };
  const opencodeMcpAddCommand = [
    "opencode",
    "mcp",
    "add",
    ...(includeEnv ? ["--env", `${MILESTONE_FLOW_HOME_ENV}=${mfHome}`] : []),
    "milestone-flow",
    "--",
    ...mcpServerCommand,
  ];
  const notes: string[] = [];
  if (!binExistsAsFile) {
    notes.push("binary_missing");
  }

  if (!input.apply) {
    return jsonOut({
      action: "install",
      host: "mcp",
      applied: false,
      workspace: realWorkspace,
      mcpConfigPath: mcpPath,
      mcpConfigChange: mcpPlan.change,
      mcpServerCommand,
      opencodeMcpAddCommand,
      clientConfigs,
      notes,
    });
  }

  const configDir = join(mfHome, "config");
  const lockPath = join(configDir, "install.lock");
  let mfHomeCreated = false;
  let configDirCreated = false;
  let mcpWritten = false;
  let appliedChange = mcpPlan.change;
  let lock: InstallLockHandle | null = null;

  try {
    mfHomeCreated = ensurePrivateDirTracked(mfHome);
    configDirCreated = ensurePrivateDirTracked(configDir);
    const lockRes = acquireInstallLock(lockPath);
    if (!lockRes.ok) {
      if (lockRes.reason === "in_progress") {
        return lockConflictError("install", lockPath);
      }
      return failAction("install", "write_failed");
    }
    lock = lockRes.handle;

    // Re-read and re-plan mcp.json inside the shared install lock.
    const liveMcpPlan = prepareMcpConfigMerge(
      mcpPath,
      realWorkspace,
      principal,
      effectiveForbidden,
      input.env,
    );
    if (!liveMcpPlan.ok) {
      return mcpPlanErrorOutput(mcpPath, liveMcpPlan);
    }
    appliedChange = liveMcpPlan.change;
    let mcpSnap: FileSnapshot | null = null;
    let writtenText: string | null = null;
    if (liveMcpPlan.changed && liveMcpPlan.nextText !== null) {
      mcpSnap = snapshotRegularFile(mcpPath);
      if (!mcpSnap.ok) {
        return failAction("install", "write_failed");
      }
      atomicWriteFile(mcpPath, liveMcpPlan.nextText, 0o600);
      writtenText = liveMcpPlan.nextText;
      mcpWritten = true;
    }

    // Post-write runtime loader verification: never report applied=true if runtime MCP cannot load mcp.json!
    const runtimeLoaded = loadMilestoneFlowMcpConfig(mcpPath, effectiveForbidden, input.env);
    if (!runtimeLoaded.ok) {
      const errOut = diagnoseWrittenMcpFailure(mcpPath, effectiveForbidden, input.env);
      if (writtenText !== null && mcpSnap !== null) {
        restoreFileSnapshotIfUnchanged(mcpPath, writtenText, mcpSnap);
        mcpWritten = false;
      }
      return errOut;
    }
  } catch {
    return failAction("install", "write_failed");
  } finally {
    if (lock !== null) {
      releaseInstallLock(lock);
    }
    if (!mcpWritten) {
      if (configDirCreated) {
        try {
          rmdirSync(configDir);
        } catch {
          // Only remove if empty.
        }
      }
      if (mfHomeCreated) {
        try {
          rmdirSync(mfHome);
        } catch {
          // Only remove if empty.
        }
      }
    }
  }

  return jsonOut({
    action: "install",
    host: "mcp",
    applied: true,
    workspace: realWorkspace,
    mcpConfigPath: mcpPath,
    mcpConfigChange: appliedChange,
    mcpServerCommand,
    opencodeMcpAddCommand,
    clientConfigs,
    notes,
  });
}

export function runInstallCommand(input: InstallCommandInput): CliCommandOutput {
  // Refuse legacy POSIX-only hook installation on Windows before any other validation or writes.
  // OpenCode and Grok Build / Cursor hooks run natively across macOS, Linux, and Windows.
  const effectivePlatform = input.platform !== undefined ? input.platform : process.platform;
  if (effectivePlatform === "win32" && !isWindowsSupportedHookHost(input.host)) {
    return jsonOut(
      { action: "install", error: "hooks_unsupported_on_windows" },
      2,
      "milestone-flow install: hooks_unsupported_on_windows (use milestone-flow install --host mcp on Windows)\n",
    );
  }

  const nowMs = input.now !== undefined ? input.now() : Date.now();
  const userHome = resolveUserHome(input.env);
  const rawMfHome = resolveMilestoneFlowHome(input.env, userHome);
  const effectiveForbidden = normalizeForbiddenRoots(
    input.forbiddenRoots !== undefined ? input.forbiddenRoots : defaultForbiddenRoots(input.env),
  );

  // 1. workspace_invalid
  const realWorkspace = resolveValidWorkspace(input.workspace);
  if (realWorkspace === null) {
    return failAction("install", "workspace_invalid");
  }

  // 2. principal_invalid
  if (!isValidPrincipal(input.principal)) {
    return failAction("install", "principal_invalid");
  }
  const principal = input.principal;

  // 3. host_version_unsupported
  if (!isSupportedHostVersion(input.host, input.hostVersion)) {
    return failAction("install", "host_version_unsupported");
  }
  const hostVersion = input.hostVersion;

  // 4. storage_root_invalid
  const mfHome = validateStorageRootDir(rawMfHome, realWorkspace, effectiveForbidden);
  if (mfHome === null) {
    return failAction("install", "storage_root_invalid");
  }

  // 5. bin_invalid
  let binPath: string;
  if (input.bin !== undefined) {
    binPath = input.bin;
  } else {
    const runtimeInfo = input.runtimeInfo ?? detectCliRuntimeInfo({ platform: effectivePlatform });
    if (runtimeInfo.is_ephemeral_npx) {
      return jsonOut(
        {
          action: "install",
          error: "ephemeral_npx_bin",
          hint: "Install globally with 'npm install -g milestone-flow' or pass --bin <stable-path>.",
        },
        2,
        "milestone-flow install: ephemeral_npx_bin (refusing to persist temporary npx cache path; run 'npm install -g milestone-flow' or pass --bin <path>)\n",
      );
    }
    const autoBin =
      effectivePlatform === process.platform &&
      (runtimeInfo.channel === "npm" || runtimeInfo.channel === "binary") &&
      runtimeInfo.stable_cli_bin !== null
        ? runtimeInfo.stable_cli_bin
        : null;
    binPath = autoBin ?? defaultBinaryFilePath(mfHome, effectivePlatform);
  }
  if (!isNonEmptyAbsolutePath(binPath)) {
    return failAction("install", "bin_invalid");
  }
  const canonBin = canonicalizeExistingOrParent(binPath);
  const anchoredBin = resolveParentAnchoredPath(binPath);
  if (
    canonBin === null ||
    isEqualOrWithin(canonBin, realWorkspace) ||
    isEqualOrWithinPhysical(canonBin, realWorkspace) ||
    isPathInAnyRoot(canonBin, effectiveForbidden) ||
    (anchoredBin !== null &&
      (isEqualOrWithin(anchoredBin, realWorkspace) ||
        isEqualOrWithinPhysical(anchoredBin, realWorkspace) ||
        isPathInAnyRoot(anchoredBin, effectiveForbidden)))
  ) {
    return failAction("install", "bin_invalid");
  }
  let binExistsAsFile = false;
  try {
    const bStat = statSync(canonBin);
    binExistsAsFile = bStat.isFile();
  } catch {
    binExistsAsFile = false;
  }
  if (input.apply && !binExistsAsFile) {
    return failAction("install", "bin_invalid");
  }

  // 6. agy_data_dir_invalid (agy only)
  let agyDataDir: string | undefined;
  if (input.host === "agy") {
    const rawCandidate =
      input.agyDataDir !== undefined
        ? input.agyDataDir
        : defaultAgyDataDir(userHome, hostVersion);
    const candidate =
      rawCandidate !== null ? resolveNonSymlinkDirPath(rawCandidate) : null;
    if (candidate === null || !isNonEmptyAbsolutePath(candidate)) {
      return failAction("install", "agy_data_dir_invalid");
    }
    agyDataDir = candidate;
  }

  // 7. Build paths & check shell quotability
  const legacyCursor = input.host === "grokbuild" && input.legacyCursor === true;
  const ns = workspaceProjectNamespace(realWorkspace);
  const hookCfgPath = hookConfigFilePath(mfHome, input.host, ns);
  const auditPath = auditLogFilePath(mfHome, input.host, ns);
  const mcpPath = mcpConfigFilePath(mfHome);
  const hostCfgPath = resolveHostConfigPath(input.host, realWorkspace, input.env, userHome, {
    legacyCursor,
  });
  if (hostCfgPath === null) {
    return failAction("install", "host_config_not_regular");
  }
  const stateDir = input.host === "agy" ? agyStateDirPath(mfHome, ns) : undefined;
  let codexHome: string | undefined;
  if (input.host === "codex") {
    const resolvedCodexHome = resolveCodexHomeDir(input.env, userHome);
    if (resolvedCodexHome === null) {
      return failAction("install", "host_config_not_regular");
    }
    codexHome = resolvedCodexHome;
  }

  const includeHomeEnv = isHomeEnvExplicitlySet(input.env);
  const built = buildHookCommands({
    host: input.host,
    binPath,
    hookConfigPath: hookCfgPath,
    mfHome,
    includeHomeEnv,
    platform: effectivePlatform,
  });
  if (built === null) {
    return failAction("install", "path_unquotable");
  }

  const openCodePlugin =
    input.host === "opencode"
      ? {
          binPath,
          hookConfigPath: hookCfgPath,
          mfHome: includeHomeEnv ? mfHome : null,
          apiVersion: (isOpenCodeV2Version(hostVersion) ? 2 : 1) as 1 | 2,
        }
      : undefined;

  // Build exact hook config payload. On Windows with custom MILESTONE_FLOW_HOME, persist storageRoot
  // in hook config for cross-OS hosts since Windows hook runners do not accept POSIX VAR=val prefixes.
  const persistWindowsStorageRoot =
    effectivePlatform === "win32" && includeHomeEnv && isWindowsSupportedHookHost(input.host);
  const hookConfig: Record<string, unknown> =
    input.host === "claude-code"
      ? {
          schemaVersion: 1,
          workspace: realWorkspace,
          authenticatedPrincipal: principal,
          auditLog: auditPath,
          claudeCodeVersion: hostVersion,
        }
      : input.host === "codex"
        ? {
            schemaVersion: 1,
            workspace: realWorkspace,
            authenticatedPrincipal: principal,
            auditLog: auditPath,
            codexHome: codexHome!,
            codexVersion: hostVersion,
          }
        : input.host === "opencode"
          ? {
              schemaVersion: 1,
              workspace: realWorkspace,
              authenticatedPrincipal: principal,
              auditLog: auditPath,
              opencodeVersion: hostVersion,
              ...(persistWindowsStorageRoot ? { storageRoot: mfHome } : {}),
            }
          : input.host === "grokbuild"
            ? {
                schemaVersion: 1,
                workspace: realWorkspace,
                authenticatedPrincipal: principal,
                auditLog: auditPath,
                grokBuildVersion: hostVersion,
                ...(legacyCursor ? { legacyCursor: true } : {}),
                ...(persistWindowsStorageRoot ? { storageRoot: mfHome } : {}),
              }
            : {
                schemaVersion: 1,
                workspace: realWorkspace,
                authenticatedPrincipal: principal,
                auditLog: auditPath,
                agyVersion: hostVersion,
                agyDataDir: agyDataDir!,
                stateDir: stateDir!,
              };

  // 8 & 9. Read & validate host config merge
  const wsScoped = isWorkspaceScopedHost(input.host);
  if (wsScoped && !isWorkspaceHostSubdirSafe(realWorkspace, hostCfgPath)) {
    return failAction("install", "host_config_not_regular");
  }
  const existingHost = readExistingRegularFile(hostCfgPath);
  if (existingHost.status === "not_regular") {
    return failAction("install", "host_config_not_regular");
  }
  const existingHostContent = existingHost.status === "ok" ? existingHost.content : null;
  const hostMerge = mergeHostConfig({
    host: input.host,
    rawText: existingHostContent,
    ns,
    commands: built.commands,
    marker: built.marker,
    ...(legacyCursor ? { legacyCursor: true } : {}),
    ...(openCodePlugin !== undefined ? { openCodePlugin } : {}),
  });
  if (!hostMerge.ok) {
    return failAction("install", hostMerge.error);
  }

  // 10. Read & validate mcp.json merge (including 64 workspaces / 65536 bytes limit and runtime loader rules BEFORE any write)
  const mcpMerge = prepareMcpConfigMerge(mcpPath, realWorkspace, principal, effectiveForbidden, input.env);
  if (!mcpMerge.ok) {
    return mcpPlanErrorOutput(mcpPath, mcpMerge);
  }

  const legacyOpenCode =
    input.host === "opencode" ? inspectOwnedLegacyOpenCodePlugin(realWorkspace, built.marker) : null;

  const notes: string[] = [];
  if (!binExistsAsFile) notes.push("binary_missing");
  if (input.host === "codex") notes.push("codex_trust_required");
  if (input.host === "opencode" && legacyOpenCode !== null && legacyOpenCode.owned) {
    notes.push("opencode_legacy_plugin_migrated");
  }
  if (input.host === "grokbuild" && !legacyCursor) {
    notes.push("grokbuild_trust_required");
    notes.push("grokbuild_context_via_mcp");
  }
  if (input.host === "grokbuild" && legacyCursor) {
    notes.push("legacy_cursor_exit_code_caveat");
  }

  if (!input.apply) {
    return jsonOut({
      action: "install",
      host: input.host,
      applied: false,
      workspace: realWorkspace,
      hookConfigPath: hookCfgPath,
      hookConfig,
      hostConfigPath: hostCfgPath,
      hostConfigChange: hostMerge.change,
      backupPath: null,
      hookCommands: [...built.commands],
      mcpConfigPath: mcpPath,
      mcpServerCommand: [binPath, "mcp", "--config", mcpPath],
      notes,
    });
  }

  // 11. --apply write sequence under shared <mfHome>/config/install.lock with in-lock re-plan & rollback
  let backupPath: string | null = null;
  let appliedHostConfigChange = hostMerge.change;
  let mfHomeCreated = false;
  let configDirCreated = false;
  let hookSnap: FileSnapshot | null = null;
  let hookWrittenContent: string | null = null;
  let mcpSnap: FileSnapshot | null = null;
  let mcpWrittenContent: string | null = null;
  let anyPersistentWrite = false;
  let lock: InstallLockHandle | null = null;

  const rollbackApplied = (): void => {
    if (mcpWrittenContent !== null && mcpSnap !== null) {
      restoreFileSnapshotIfUnchanged(mcpPath, mcpWrittenContent, mcpSnap);
    }
    if (hookWrittenContent !== null && hookSnap !== null) {
      restoreFileSnapshotIfUnchanged(hookCfgPath, hookWrittenContent, hookSnap);
    }
  };

  const configDir = join(mfHome, "config");
  const lockPath = join(configDir, "install.lock");

  try {
    // Re-check host config before creating directories or acquiring lock.
    if (
      (wsScoped && !isWorkspaceHostSubdirSafe(realWorkspace, hostCfgPath)) ||
      !hostConfigUnchangedSince(hostCfgPath, existingHostContent)
    ) {
      return failAction("install", "host_config_changed");
    }

    mfHomeCreated = ensurePrivateDirTracked(mfHome);
    configDirCreated = ensurePrivateDirTracked(configDir);
    const lockRes = acquireInstallLock(lockPath);
    if (!lockRes.ok) {
      if (lockRes.reason === "in_progress") {
        return lockConflictError("install", lockPath);
      }
      return failAction("install", "write_failed");
    }
    lock = lockRes.handle;

    // Under lock: re-check host config and re-read/re-plan mcp.json before writing anything.
    if (
      (wsScoped && !isWorkspaceHostSubdirSafe(realWorkspace, hostCfgPath)) ||
      !hostConfigUnchangedSince(hostCfgPath, existingHostContent)
    ) {
      return failAction("install", "host_config_changed");
    }
    const liveHostMerge = mergeHostConfig({
      host: input.host,
      rawText: existingHostContent,
      ns,
      commands: built.commands,
      marker: built.marker,
      ...(legacyCursor ? { legacyCursor: true } : {}),
      ...(openCodePlugin !== undefined ? { openCodePlugin } : {}),
    });
    if (!liveHostMerge.ok) {
      return failAction("install", liveHostMerge.error);
    }
    appliedHostConfigChange = liveHostMerge.change;

    const liveMcpMerge = prepareMcpConfigMerge(
      mcpPath,
      realWorkspace,
      principal,
      effectiveForbidden,
      input.env,
    );
    if (!liveMcpMerge.ok) {
      return mcpPlanErrorOutput(mcpPath, liveMcpMerge);
    }

    mkdirSync(dirname(hookCfgPath), { recursive: true, mode: 0o700 });
    mkdirSync(dirname(auditPath), { recursive: true, mode: 0o700 });
    if (stateDir !== undefined) {
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    }
    if (codexHome !== undefined) {
      mkdirSync(codexHome, { recursive: true, mode: 0o700 });
    }

    hookSnap = snapshotRegularFile(hookCfgPath);
    if (!hookSnap.ok) {
      return failAction("install", "write_failed");
    }
    const nextHookContent = `${JSON.stringify(hookConfig, null, 2)}\n`;
    atomicWriteFile(hookCfgPath, nextHookContent, 0o600);
    hookWrittenContent = nextHookContent;

    // Validate written hook config using real host loader; rollback immediately if rejected!
    const accepted = validateWrittenHookConfig(
      input.host,
      hookCfgPath,
      effectiveForbidden,
      input.env,
    );
    if (!accepted) {
      rollbackApplied();
      return failAction("install", "hook_config_rejected");
    }

    mcpSnap = snapshotRegularFile(mcpPath);
    if (!mcpSnap.ok) {
      rollbackApplied();
      return failAction("install", "write_failed");
    }
    if (liveMcpMerge.changed && liveMcpMerge.nextText !== null) {
      atomicWriteFile(mcpPath, liveMcpMerge.nextText, 0o600);
      mcpWrittenContent = liveMcpMerge.nextText;
    }

    // Post-write runtime loader verification BEFORE modifying any host config; roll back hook+mcp on failure!
    const runtimeLoaded = loadMilestoneFlowMcpConfig(mcpPath, effectiveForbidden, input.env);
    if (!runtimeLoaded.ok) {
      const errOut = diagnoseWrittenMcpFailure(mcpPath, effectiveForbidden, input.env);
      rollbackApplied();
      return errOut;
    }

    if (liveHostMerge.change !== "unchanged" && liveHostMerge.nextText !== null) {
      if (
        (wsScoped && !isWorkspaceHostSubdirSafe(realWorkspace, hostCfgPath)) ||
        !hostConfigUnchangedSince(hostCfgPath, existingHostContent)
      ) {
        rollbackApplied();
        return failAction("install", "host_config_changed");
      }
      mkdirSync(dirname(hostCfgPath), { recursive: true });
      if (existingHostContent !== null) {
        backupPath = writeBackupFile(hostCfgPath, existingHostContent, nowMs);
      }
      atomicWriteFile(hostCfgPath, liveHostMerge.nextText, 0o600);
    }
    if (input.host === "opencode") {
      const liveLegacy = inspectOwnedLegacyOpenCodePlugin(realWorkspace, built.marker);
      if (liveLegacy.owned) {
        removeOwnedLegacyOpenCodePlugin(liveLegacy.path);
      }
    }
    anyPersistentWrite = true;
  } catch {
    rollbackApplied();
    return failAction("install", "write_failed");
  } finally {
    if (lock !== null) {
      releaseInstallLock(lock);
    }
    if (!anyPersistentWrite) {
      if (configDirCreated) {
        try {
          rmdirSync(configDir);
        } catch {
          // Only remove if empty.
        }
      }
      if (mfHomeCreated) {
        try {
          rmdirSync(mfHome);
        } catch {
          // Only remove if empty.
        }
      }
    }
  }

  return jsonOut({
    action: "install",
    host: input.host,
    applied: true,
    workspace: realWorkspace,
    hookConfigPath: hookCfgPath,
    hookConfig,
    hostConfigPath: hostCfgPath,
    hostConfigChange: appliedHostConfigChange,
    backupPath,
    hookCommands: [...built.commands],
    mcpConfigPath: mcpPath,
    mcpServerCommand: [binPath, "mcp", "--config", mcpPath],
    notes,
  });
}

export function runUninstallCommand(input: UninstallCommandInput): CliCommandOutput {
  const effectivePlatform = input.platform !== undefined ? input.platform : process.platform;
  const nowMs = input.now !== undefined ? input.now() : Date.now();
  const userHome = resolveUserHome(input.env);
  const rawMfHome = resolveMilestoneFlowHome(input.env, userHome);
  const effectiveForbidden = normalizeForbiddenRoots(
    input.forbiddenRoots !== undefined ? input.forbiddenRoots : defaultForbiddenRoots(input.env),
  );

  const realWorkspace = resolveValidWorkspace(input.workspace);
  if (realWorkspace === null) {
    return failAction("uninstall", "workspace_invalid");
  }

  const mfHome = validateStorageRootDir(rawMfHome, realWorkspace, effectiveForbidden);
  if (mfHome === null) {
    return failAction("uninstall", "storage_root_invalid");
  }

  const ns = workspaceProjectNamespace(realWorkspace);
  const hookCfgPath = hookConfigFilePath(mfHome, input.host, ns);
  const legacyCursor =
    input.host === "grokbuild"
      ? input.legacyCursor !== undefined
        ? input.legacyCursor
        : detectPersistedLegacyCursor(hookCfgPath)
      : false;
  const hostCfgPath = resolveHostConfigPath(input.host, realWorkspace, input.env, userHome, {
    legacyCursor,
  });
  if (hostCfgPath === null) {
    return failAction("uninstall", "host_config_not_regular");
  }

  const built = buildHookCommands({
    host: input.host,
    binPath: defaultBinaryFilePath(mfHome, effectivePlatform),
    hookConfigPath: hookCfgPath,
    mfHome,
    includeHomeEnv: isHomeEnvExplicitlySet(input.env),
    platform: effectivePlatform,
  });
  if (built === null) {
    return failAction("uninstall", "path_unquotable");
  }

  const wsScoped = isWorkspaceScopedHost(input.host);
  if (wsScoped && !isWorkspaceHostSubdirSafe(realWorkspace, hostCfgPath)) {
    return failAction("uninstall", "host_config_not_regular");
  }
  const existingHost = readExistingRegularFile(hostCfgPath);
  if (existingHost.status === "not_regular") {
    return failAction("uninstall", "host_config_not_regular");
  }
  const existingHostContent = existingHost.status === "ok" ? existingHost.content : null;

  const removal = removeHostConfig({
    host: input.host,
    rawText: existingHostContent,
    ns,
    marker: built.marker,
    ...(legacyCursor ? { legacyCursor: true } : {}),
  });
  if (!removal.ok) {
    return failAction("uninstall", removal.error);
  }

  const hookCfgRead = readExistingRegularFile(hookCfgPath);
  if (hookCfgRead.status === "not_regular") {
    return failAction("uninstall", "write_failed");
  }
  const hookCfgExists = hookCfgRead.status === "ok";
  const deletesHostFile = removal.change === "removed" && removal.nextText === null && existingHostContent !== null;
  const legacyOpenCode =
    input.host === "opencode" ? inspectOwnedLegacyOpenCodePlugin(realWorkspace, built.marker) : null;
  const removesLegacyOpenCode = legacyOpenCode !== null && legacyOpenCode.owned;
  const plannedHostConfigChange =
    removal.change === "unchanged" && removesLegacyOpenCode ? "removed" : removal.change;
  const removedFiles: string[] = [
    ...(hookCfgExists ? [hookCfgPath] : []),
    ...(deletesHostFile ? [hostCfgPath] : []),
    ...(removesLegacyOpenCode ? [legacyOpenCode.path] : []),
  ];

  if (!input.apply) {
    return jsonOut({
      action: "uninstall",
      host: input.host,
      applied: false,
      workspace: realWorkspace,
      hostConfigPath: hostCfgPath,
      hostConfigChange: plannedHostConfigChange,
      backupPath: null,
      removedFiles,
    });
  }

  let backupPath: string | null = null;
  let appliedHostConfigChange = plannedHostConfigChange;
  let appliedRemovedFiles = removedFiles;
  let mfHomeCreated = false;
  let configDirCreated = false;
  let lock: InstallLockHandle | null = null;
  const configDir = join(mfHome, "config");
  const lockPath = join(configDir, "install.lock");

  try {
    mfHomeCreated = ensurePrivateDirTracked(mfHome);
    configDirCreated = ensurePrivateDirTracked(configDir);
    const lockRes = acquireInstallLock(lockPath);
    if (!lockRes.ok) {
      if (lockRes.reason === "in_progress") {
        return lockConflictError("uninstall", lockPath);
      }
      return failAction("uninstall", "write_failed");
    }
    lock = lockRes.handle;

    if (
      (wsScoped && !isWorkspaceHostSubdirSafe(realWorkspace, hostCfgPath)) ||
      !hostConfigUnchangedSince(hostCfgPath, existingHostContent)
    ) {
      return failAction("uninstall", "host_config_changed");
    }

    const liveRemoval = removeHostConfig({
      host: input.host,
      rawText: existingHostContent,
      ns,
      marker: built.marker,
      ...(legacyCursor ? { legacyCursor: true } : {}),
    });
    if (!liveRemoval.ok) {
      return failAction("uninstall", liveRemoval.error);
    }

    const liveHookRead = readExistingRegularFile(hookCfgPath);
    if (liveHookRead.status === "not_regular") {
      return failAction("uninstall", "write_failed");
    }
    const liveHookExists = liveHookRead.status === "ok";
    const liveDeletesHostFile =
      liveRemoval.change === "removed" && liveRemoval.nextText === null && existingHostContent !== null;
    const liveLegacyOpenCode =
      input.host === "opencode" ? inspectOwnedLegacyOpenCodePlugin(realWorkspace, built.marker) : null;
    const liveRemovesLegacyOpenCode = liveLegacyOpenCode !== null && liveLegacyOpenCode.owned;
    appliedHostConfigChange =
      liveRemoval.change === "unchanged" && liveRemovesLegacyOpenCode ? "removed" : liveRemoval.change;
    appliedRemovedFiles = [
      ...(liveHookExists ? [hookCfgPath] : []),
      ...(liveDeletesHostFile ? [hostCfgPath] : []),
      ...(liveRemovesLegacyOpenCode ? [liveLegacyOpenCode.path] : []),
    ];

    if (liveRemoval.change !== "unchanged" && existingHostContent !== null) {
      backupPath = writeBackupFile(hostCfgPath, existingHostContent, nowMs);
      if (liveRemoval.nextText !== null) {
        atomicWriteFile(hostCfgPath, liveRemoval.nextText, 0o600);
      } else {
        unlinkSync(hostCfgPath);
      }
    }
    if (liveRemovesLegacyOpenCode) {
      if (backupPath === null) {
        backupPath = writeBackupFile(hostCfgPath, liveLegacyOpenCode.content, nowMs);
      }
      removeOwnedLegacyOpenCodePlugin(liveLegacyOpenCode.path);
    }
    if (liveHookExists) {
      unlinkSync(hookCfgPath);
    }
  } catch {
    return failAction("uninstall", "write_failed");
  } finally {
    if (lock !== null) {
      releaseInstallLock(lock);
    }
    if (configDirCreated) {
      try {
        rmdirSync(configDir);
      } catch {
        // Only remove if empty.
      }
    }
    if (mfHomeCreated) {
      try {
        rmdirSync(mfHome);
      } catch {
        // Only remove if empty.
      }
    }
  }

  return jsonOut({
    action: "uninstall",
    host: input.host,
    applied: true,
    workspace: realWorkspace,
    hostConfigPath: hostCfgPath,
    hostConfigChange: appliedHostConfigChange,
    backupPath,
    removedFiles: appliedRemovedFiles,
  });
}
