// Trusted local MCP configuration loader and workspace binder for Milestone Flow.
// Strict key whitelist, symlink rejection, outside workspace and forbidden roots. Read-only.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  statSync,
} from "node:fs";
import { dirname, sep } from "node:path";
import { trustedStorageRoot } from "../host/shared/storage-locator.ts";
import {
  defaultForbiddenRoots,
  inspectNonSymlinkDirPath,
  isEqualOrWithin,
  isEqualOrWithinPhysical,
  isNonEmptyAbsolutePath,
  isPathInAnyRoot,
  isValidPrincipal,
  normalizeForbiddenRoots,
  resolveExistingPathPosixOrder,
  resolveParentAnchoredPath,
} from "../host/shared/trusted-paths.ts";
import type { IsolationModeStatus } from "./core-tools.ts";

export interface MilestoneFlowMcpWorkspaceBinding {
  readonly path: string;
  readonly realPath: string;
  readonly authenticatedPrincipal: string;
  readonly projectId?: string;
  readonly isolationMode?: IsolationModeStatus;
}

export interface MilestoneFlowMcpConfig {
  readonly schemaVersion: 1;
  readonly storageRoot?: string;
  readonly controlRoot?: string;
  readonly workspaces: readonly MilestoneFlowMcpWorkspaceBinding[];
}

export type LoadMilestoneFlowMcpConfigResult =
  | { readonly ok: true; readonly config: MilestoneFlowMcpConfig }
  | { readonly ok: false; readonly reason: "config_invalid" };

export type InspectMilestoneFlowMcpConfigResult =
  | { readonly status: "missing" }
  | { readonly status: "ok"; readonly config: MilestoneFlowMcpConfig }
  | { readonly status: "invalid"; readonly reason: "config_invalid" };

export type ValidateMilestoneFlowMcpConfigResult =
  | { readonly ok: true; readonly config: MilestoneFlowMcpConfig }
  | {
      readonly ok: false;
      readonly reason: "stale_workspace";
      readonly staleWorkspaces: readonly string[];
    }
  | { readonly ok: false; readonly reason: "config_invalid" };

export const MAX_MCP_CONFIG_BYTES = 64 * 1024;
export const MAX_MCP_WORKSPACES = 64;
const ALLOWED_TOP_KEYS = new Set<string>(["schemaVersion", "storageRoot", "controlRoot", "workspaces"]);
const ALLOWED_WS_KEYS = new Set<string>([
  "path",
  "authenticatedPrincipal",
  "projectId",
  "isolationMode",
]);
const ALLOWED_ISOLATION_MODES = new Set<string>([
  "docker",
  "wsl2",
  "local_verified",
  "unconfigured",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateMilestoneFlowMcpConfigObject(
  parsed: unknown,
  options: {
    readonly realConfigPath: string;
    readonly anchoredConfigPath: string;
    readonly forbiddenRoots?: readonly string[];
    readonly env?: Readonly<Record<string, string | undefined>>;
  },
): ValidateMilestoneFlowMcpConfigResult {
  try {
    if (!isPlainObject(parsed)) {
      return { ok: false, reason: "config_invalid" };
    }
    for (const k of Object.keys(parsed)) {
      if (!ALLOWED_TOP_KEYS.has(k)) {
        return { ok: false, reason: "config_invalid" };
      }
    }
    if (parsed.schemaVersion !== 1) {
      return { ok: false, reason: "config_invalid" };
    }
    if (
      !Array.isArray(parsed.workspaces) ||
      parsed.workspaces.length < 1 ||
      parsed.workspaces.length > MAX_MCP_WORKSPACES
    ) {
      return { ok: false, reason: "config_invalid" };
    }

    const effectiveForbidden = normalizeForbiddenRoots(
      options.forbiddenRoots !== undefined ? options.forbiddenRoots : defaultForbiddenRoots(options.env),
    );
    if (
      isPathInAnyRoot(options.realConfigPath, effectiveForbidden) ||
      isPathInAnyRoot(options.anchoredConfigPath, effectiveForbidden)
    ) {
      return { ok: false, reason: "config_invalid" };
    }

    let rawStorageRoot: string | undefined;
    if (Object.prototype.hasOwnProperty.call(parsed, "storageRoot")) {
      if (!isNonEmptyAbsolutePath(parsed.storageRoot)) {
        return { ok: false, reason: "config_invalid" };
      }
      rawStorageRoot = parsed.storageRoot;
    }

    let rawControlRoot: string | undefined;
    if (Object.prototype.hasOwnProperty.call(parsed, "controlRoot")) {
      if (!isNonEmptyAbsolutePath(parsed.controlRoot)) {
        return { ok: false, reason: "config_invalid" };
      }
      rawControlRoot = parsed.controlRoot;
    }

    const seenReal = new Set<string>();
    const staleWorkspaces: string[] = [];
    const workspaces: MilestoneFlowMcpWorkspaceBinding[] = [];

    let canonicalStorageRoot: string | undefined;
    let canonicalControlRoot: string | undefined;

    for (let i = 0; i < parsed.workspaces.length; i += 1) {
      const item = parsed.workspaces[i];
      if (!isPlainObject(item)) {
        return { ok: false, reason: "config_invalid" };
      }
      for (const k of Object.keys(item)) {
        if (!ALLOWED_WS_KEYS.has(k)) {
          return { ok: false, reason: "config_invalid" };
        }
      }
      if (!isNonEmptyAbsolutePath(item.path)) {
        return { ok: false, reason: "config_invalid" };
      }
      if (!isValidPrincipal(item.authenticatedPrincipal)) {
        return { ok: false, reason: "config_invalid" };
      }

      let projectId: string | undefined;
      if (Object.prototype.hasOwnProperty.call(item, "projectId")) {
        if (typeof item.projectId !== "string" || item.projectId.trim().length === 0) {
          return { ok: false, reason: "config_invalid" };
        }
        projectId = item.projectId.trim();
      }

      let isolationMode: IsolationModeStatus | undefined;
      if (Object.prototype.hasOwnProperty.call(item, "isolationMode")) {
        if (typeof item.isolationMode !== "string" || !ALLOWED_ISOLATION_MODES.has(item.isolationMode)) {
          return { ok: false, reason: "config_invalid" };
        }
        isolationMode = item.isolationMode as IsolationModeStatus;
      }

      let realPath: string;
      try {
        realPath = resolveExistingPathPosixOrder(item.path);
        if (!statSync(realPath).isDirectory()) {
          staleWorkspaces.push(item.path);
          continue;
        }
      } catch (err) {
        const code = (err as { readonly code?: unknown } | null)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          staleWorkspaces.push(item.path);
          continue;
        }
        return { ok: false, reason: "config_invalid" };
      }

      if (seenReal.has(realPath)) {
        return { ok: false, reason: "config_invalid" };
      }
      seenReal.add(realPath);

      if (
        isEqualOrWithin(options.realConfigPath, realPath) ||
        isEqualOrWithin(options.anchoredConfigPath, realPath)
      ) {
        return { ok: false, reason: "config_invalid" };
      }

      if (rawStorageRoot !== undefined) {
        const checkedStorage = trustedStorageRoot(
          { root: rawStorageRoot, forbiddenRoots: effectiveForbidden },
          realPath,
        );
        if (checkedStorage === null) {
          return { ok: false, reason: "config_invalid" };
        }
        canonicalStorageRoot = checkedStorage;
      }
      if (rawControlRoot !== undefined) {
        const checkedControl = trustedStorageRoot(
          { root: rawControlRoot, forbiddenRoots: effectiveForbidden },
          realPath,
        );
        if (checkedControl === null) {
          return { ok: false, reason: "config_invalid" };
        }
        const inspectedControl = inspectNonSymlinkDirPath(rawControlRoot);
        if (inspectedControl.status === "symlink") {
          const anchoredControl = inspectedControl.anchoredPath;
          if (
            isEqualOrWithin(anchoredControl, realPath) ||
            isEqualOrWithin(realPath, anchoredControl) ||
            isEqualOrWithinPhysical(anchoredControl, realPath) ||
            isEqualOrWithinPhysical(realPath, anchoredControl) ||
            isPathInAnyRoot(anchoredControl, effectiveForbidden)
          ) {
            return { ok: false, reason: "config_invalid" };
          }
          // Preserve un-dereferenced leaf symlink so formal control-store resolution
          // refuses it with CONTROL_DB_REQUIRED instead of silently following the symlink.
          canonicalControlRoot = anchoredControl;
        } else if (inspectedControl.status === "directory") {
          canonicalControlRoot = inspectedControl.realPath;
        } else if (inspectedControl.status === "missing") {
          canonicalControlRoot = inspectedControl.canonicalPath;
        } else {
          canonicalControlRoot = rawControlRoot;
        }
      }

      workspaces.push({
        path: item.path,
        realPath,
        authenticatedPrincipal: item.authenticatedPrincipal,
        ...(projectId !== undefined ? { projectId } : {}),
        ...(isolationMode !== undefined ? { isolationMode } : {}),
      });
    }

    if (staleWorkspaces.length > 0) {
      return { ok: false, reason: "stale_workspace", staleWorkspaces };
    }

    return {
      ok: true,
      config: {
        schemaVersion: 1,
        ...(canonicalStorageRoot !== undefined ? { storageRoot: canonicalStorageRoot } : {}),
        ...(canonicalControlRoot !== undefined ? { controlRoot: canonicalControlRoot } : {}),
        workspaces,
      },
    };
  } catch {
    return { ok: false, reason: "config_invalid" };
  }
}

export type ReadBoundedRegularConfigResult =
  | { readonly status: "missing" }
  | { readonly status: "too_large" }
  | { readonly status: "not_regular"; readonly unreadable?: boolean }
  | { readonly status: "ok"; readonly content: string };

/** Non-blocking, symlink-refusing, fd-bound, size-bounded regular file reader.
 * Eliminates lstat/realpath -> path-read TOCTOU and prevents FIFO blocking. */
export function readBoundedRegularConfigFile(
  filePath: string,
  maxBytes: number = MAX_MCP_CONFIG_BYTES,
): ReadBoundedRegularConfigResult {
  if (constants.O_NOFOLLOW === undefined) {
    try {
      const pre = lstatSync(filePath);
      if (pre.isSymbolicLink()) {
        return { status: "not_regular" };
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") {
        return { status: "missing" };
      }
      return { status: "not_regular" };
    }
  }

  let fd = -1;
  try {
    fd = openSync(
      filePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return { status: "not_regular" };
    }
    if (st.size > maxBytes) {
      return { status: "too_large" };
    }
    const buf = Buffer.alloc(maxBytes + 1);
    let total = 0;
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, total);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        return { status: "too_large" };
      }
    }
    return { status: "ok", content: buf.subarray(0, total).toString("utf8") };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      return { status: "missing" };
    }
    if (code === "EACCES" || code === "EPERM") {
      try {
        const pre = lstatSync(filePath);
        if (!pre.isSymbolicLink() && pre.isFile()) {
          return { status: "not_regular", unreadable: true };
        }
      } catch {
        // Fall through to generic not_regular.
      }
    }
    return { status: "not_regular" };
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

function isConfigParentTrulyAbsent(configPath: string): boolean {
  let cursor = dirname(configPath);
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const st = lstatSync(cursor);
      if (st.isSymbolicLink()) {
        try {
          return statSync(cursor).isDirectory();
        } catch {
          return false;
        }
      }
      return st.isDirectory();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") {
        return false;
      }
      const next = dirname(cursor);
      if (next === cursor) return false;
      cursor = next;
    }
  }
  return false;
}

/** Inspect local MCP configuration via non-blocking O_NOFOLLOW bounded fd reads,
 * distinguishing true absence (`missing`) from any existing unverifiable configuration (`invalid`). */
export function inspectMilestoneFlowMcpConfig(
  configPath: unknown,
  forbiddenRoots?: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
): InspectMilestoneFlowMcpConfigResult {
  try {
    if (!isNonEmptyAbsolutePath(configPath)) {
      return { status: "invalid", reason: "config_invalid" };
    }
    if (configPath.endsWith("/") || configPath.endsWith(sep)) {
      return { status: "invalid", reason: "config_invalid" };
    }
    const anchored = resolveParentAnchoredPath(configPath);
    if (anchored === null) {
      if (isConfigParentTrulyAbsent(configPath)) {
        return { status: "missing" };
      }
      return { status: "invalid", reason: "config_invalid" };
    }

    const readRes = readBoundedRegularConfigFile(anchored, MAX_MCP_CONFIG_BYTES);
    if (readRes.status === "missing") {
      return { status: "missing" };
    }
    if (readRes.status !== "ok") {
      return { status: "invalid", reason: "config_invalid" };
    }

    const parsed: unknown = JSON.parse(readRes.content);
    const validated = validateMilestoneFlowMcpConfigObject(parsed, {
      realConfigPath: anchored,
      anchoredConfigPath: anchored,
      ...(forbiddenRoots !== undefined ? { forbiddenRoots } : {}),
      ...(env !== undefined ? { env } : {}),
    });
    if (!validated.ok) {
      return { status: "invalid", reason: "config_invalid" };
    }
    return { status: "ok", config: validated.config };
  } catch {
    return { status: "invalid", reason: "config_invalid" };
  }
}

export function loadMilestoneFlowMcpConfig(
  configPath: unknown,
  forbiddenRoots?: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
): LoadMilestoneFlowMcpConfigResult {
  const inspected = inspectMilestoneFlowMcpConfig(configPath, forbiddenRoots, env);
  if (inspected.status === "ok") {
    return { ok: true, config: inspected.config };
  }
  return { ok: false, reason: "config_invalid" };
}

export function bindMcpWorkspace(
  config: MilestoneFlowMcpConfig,
  targetWorkspace: string,
): MilestoneFlowMcpWorkspaceBinding | null {
  if (!isNonEmptyAbsolutePath(targetWorkspace)) {
    return null;
  }
  let realTarget: string;
  try {
    realTarget = resolveExistingPathPosixOrder(targetWorkspace);
    if (!statSync(realTarget).isDirectory()) {
      return null;
    }
  } catch {
    return null;
  }

  let best: MilestoneFlowMcpWorkspaceBinding | null = null;
  for (let i = 0; i < config.workspaces.length; i += 1) {
    const candidate = config.workspaces[i]!;
    if (isEqualOrWithin(realTarget, candidate.realPath)) {
      if (best === null || candidate.realPath.length > best.realPath.length) {
        best = candidate;
      }
    }
  }
  return best;
}
