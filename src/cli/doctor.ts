// Strictly read-only health check command: `milestone-flow doctor`.
// Zero writes, zero auto-provisioning. Validates configs, version matrix, host registrations,
// binary executability, and workspace authorization status.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { accessSync, constants, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { loadAgyHookConfig } from "../host/agy/hook-entry.ts";
import { assessAgyVersion } from "../host/agy/version-matrix.ts";
import { loadClaudeHookConfig } from "../host/claude-code/hook-entry.ts";
import { assessClaudeCodeVersion } from "../host/claude-code/version-matrix.ts";
import { loadCodexHookConfig } from "../host/codex/hook-entry.ts";
import { assessCodexVersion } from "../host/codex/version-matrix.ts";
import { withMilestoneFlowStorage } from "../host/shared/storage-locator.ts";
import {
  canonicalizeExistingOrParent,
  defaultForbiddenRoots,
  isNonEmptyAbsolutePath,
  normalizeForbiddenRoots,
  resolveExistingPathPosixOrder,
  resolveParentAnchoredPath,
} from "../host/shared/trusted-paths.ts";
import {
  inspectWorkspaceRuntimeReadOnly,
  type WorkspaceAuthorizationStatus,
} from "../host/shared/workspace-runtime.ts";
import { findRegisteredHostCommand } from "./host-config.ts";
import {
  extractBinaryPathFromCommand,
  hookConfigFilePath,
  resolveHostConfigPath,
  resolveMilestoneFlowHome,
  resolveUserHome,
  shellQuotePath,
  workspaceProjectNamespace,
  type SupportedHost,
} from "./paths.ts";
import type { CliCommandOutput } from "./trim.ts";

export interface DoctorCommandInput {
  readonly host?: SupportedHost;
  readonly workspace?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots?: readonly string[];
}

export type DoctorBinaryStatus = "ok" | "missing" | "not_executable" | "unknown";
export type DoctorAuthorizationStatus = WorkspaceAuthorizationStatus | "unknown";

export interface DoctorEntry {
  readonly host: SupportedHost;
  readonly workspace: string | null;
  readonly hookConfigPath: string;
  readonly configValid: boolean;
  readonly hostVersion: string | null;
  readonly versionSupported: boolean;
  readonly registered: boolean;
  readonly binary: DoctorBinaryStatus;
  readonly authorization: DoctorAuthorizationStatus;
}

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseHostFromConfigFilename(fileName: string): SupportedHost | null {
  if (!fileName.endsWith(".json") || fileName === "mcp.json") return null;
  if (fileName.startsWith("claude-code-mf-")) return "claude-code";
  if (fileName.startsWith("codex-mf-")) return "codex";
  if (fileName.startsWith("agy-mf-")) return "agy";
  return null;
}

function checkBinaryStatus(command: string | null): DoctorBinaryStatus {
  if (command === null) return "unknown";
  const binPath = extractBinaryPathFromCommand(command);
  if (binPath === null || !isNonEmptyAbsolutePath(binPath)) return "unknown";
  try {
    const st = statSync(binPath);
    if (!st.isFile()) return "missing";
  } catch {
    return "missing";
  }
  if (process.platform !== "win32") {
    try {
      accessSync(binPath, constants.X_OK);
    } catch {
      return "not_executable";
    }
  }
  return "ok";
}

function assessVersion(host: SupportedHost, version: unknown): boolean {
  if (host === "claude-code") return assessClaudeCodeVersion(version).status === "supported";
  if (host === "codex") return assessCodexVersion(version).status === "supported";
  return assessAgyVersion(version).status === "supported";
}

function inspectSingleConfig(input: {
  readonly host: SupportedHost;
  readonly hookConfigPath: string;
  readonly explicitWorkspace: string | null;
  readonly mfHome: string;
  readonly userHome: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots: readonly string[];
}): DoctorEntry {
  let configValid = false;
  let workspace: string | null = input.explicitWorkspace;
  let principal: string | null = null;
  let hostVersion: string | null = null;

  // Attempt strict loader first.
  if (input.host === "claude-code") {
    const res = loadClaudeHookConfig(input.hookConfigPath, input.forbiddenRoots, input.env);
    if (res.ok) {
      configValid = true;
      workspace = res.config.workspace;
      principal = res.config.authenticatedPrincipal;
      hostVersion = res.config.claudeCodeVersion;
    }
  } else if (input.host === "codex") {
    const res = loadCodexHookConfig(input.hookConfigPath, input.forbiddenRoots, input.env);
    if (res.ok) {
      configValid = true;
      workspace = res.config.workspace;
      principal = res.config.authenticatedPrincipal;
      hostVersion = res.config.codexVersion;
    }
  } else {
    const res = loadAgyHookConfig(input.hookConfigPath, input.forbiddenRoots, input.env);
    if (res.ok) {
      configValid = true;
      workspace = res.config.workspace;
      principal = res.config.authenticatedPrincipal;
      hostVersion = res.config.agyVersion;
    }
  }

  // Best-effort read of raw JSON fields for diagnostics when configValid is false.
  if (!configValid) {
    try {
      const anchoredCfg = resolveParentAnchoredPath(input.hookConfigPath);
      if (anchoredCfg !== null) {
        const lst = lstatSync(anchoredCfg);
        if (!lst.isSymbolicLink() && lst.isFile() && lst.size <= 64 * 1024) {
          const parsed: unknown = JSON.parse(readFileSync(anchoredCfg, "utf8"));
          if (isPlainObject(parsed)) {
            if (workspace === null && isNonEmptyAbsolutePath(parsed.workspace)) {
              try {
                workspace = resolveExistingPathPosixOrder(parsed.workspace);
              } catch {
                workspace = null;
              }
            }
            const rawVer =
              input.host === "claude-code"
                ? parsed.claudeCodeVersion
                : input.host === "codex"
                  ? parsed.codexVersion
                  : parsed.agyVersion;
            if (typeof rawVer === "string") {
              hostVersion = rawVer;
            }
          }
        }
      }
    } catch {
      // Unreadable or missing config file.
    }
  }

  const versionSupported = hostVersion !== null && assessVersion(input.host, hostVersion);

  // Check host config registration & binary status
  let registered = false;
  let binary: DoctorBinaryStatus = "unknown";
  const qCfg = shellQuotePath(input.hookConfigPath);
  if (workspace !== null && qCfg !== null) {
    const marker = ` hook ${input.host} --config ${qCfg}`;
    const hostCfgPath = resolveHostConfigPath(input.host, workspace, input.env, input.userHome);
    if (hostCfgPath !== null) {
      try {
        const lst = lstatSync(hostCfgPath);
        if (!lst.isSymbolicLink() && lst.isFile()) {
          const rawHost = readFileSync(hostCfgPath, "utf8");
          const cmd = findRegisteredHostCommand(input.host, rawHost, marker);
          if (cmd !== null) {
            registered = true;
            binary = checkBinaryStatus(cmd);
          }
        }
      } catch {
        // Missing or unreadable host config.
      }
    }
  }

  // Strictly read-only authorization check (zero file creation / zero auto-grant!)
  let authorization: DoctorAuthorizationStatus = "unknown";
  if (configValid && workspace !== null && principal !== null) {
    authorization = withMilestoneFlowStorage(
      { root: input.mfHome, forbiddenRoots: input.forbiddenRoots },
      () => inspectWorkspaceRuntimeReadOnly(workspace!, principal!).authorization,
    );
  }

  return {
    host: input.host,
    workspace,
    hookConfigPath: input.hookConfigPath,
    configValid,
    hostVersion,
    versionSupported,
    registered,
    binary,
    authorization,
  };
}

export function runDoctorCommand(input: DoctorCommandInput): CliCommandOutput {
  const userHome = resolveUserHome(input.env);
  const rawMfHome = resolveMilestoneFlowHome(input.env, userHome);
  const mfHome = canonicalizeExistingOrParent(rawMfHome);
  if (mfHome === null) {
    return {
      exitCode: 2,
      stdout: `${JSON.stringify({ action: "doctor", ok: false, error: "storage_root_invalid", entries: [] }, null, 2)}\n`,
      stderr: "milestone-flow doctor: storage_root_invalid\n",
    };
  }
  const effectiveForbidden = normalizeForbiddenRoots(
    input.forbiddenRoots !== undefined ? input.forbiddenRoots : defaultForbiddenRoots(input.env),
  );

  const entries: DoctorEntry[] = [];

  if (input.host !== undefined && input.workspace !== undefined) {
    let realWs: string | null = null;
    if (isNonEmptyAbsolutePath(input.workspace)) {
      try {
        const resolved = resolveExistingPathPosixOrder(input.workspace);
        if (statSync(resolved).isDirectory()) {
          realWs = resolved;
        }
      } catch {
        realWs = null;
      }
    }
    if (realWs === null) {
      return {
        exitCode: 2,
        stdout: `${JSON.stringify({ action: "doctor", ok: false, error: "workspace_invalid", entries: [] }, null, 2)}\n`,
        stderr: "milestone-flow doctor: workspace_invalid\n",
      };
    }
    const ns = workspaceProjectNamespace(realWs);
    const cfgPath = hookConfigFilePath(mfHome, input.host, ns);
    entries.push(
      inspectSingleConfig({
        host: input.host,
        hookConfigPath: cfgPath,
        explicitWorkspace: realWs,
        mfHome,
        userHome,
        env: input.env,
        forbiddenRoots: effectiveForbidden,
      }),
    );
  } else {
    const cfgDir = join(mfHome, "config");
    try {
      const st = lstatSync(cfgDir);
      if (!st.isSymbolicLink() && st.isDirectory()) {
        const names = readdirSync(cfgDir).sort(compareCodeUnit);
        for (let i = 0; i < names.length; i += 1) {
          const name = names[i]!;
          const host = parseHostFromConfigFilename(name);
          if (host === null) continue;
          entries.push(
            inspectSingleConfig({
              host,
              hookConfigPath: join(cfgDir, name),
              explicitWorkspace: null,
              mfHome,
              userHome,
              env: input.env,
              forbiddenRoots: effectiveForbidden,
            }),
          );
        }
      }
    } catch {
      // Missing config directory => entries stays empty => ok = false.
    }
  }

  const ok =
    entries.length > 0 &&
    entries.every(
      (e) =>
        e.configValid &&
        e.versionSupported &&
        e.registered &&
        e.binary === "ok" &&
        (e.authorization === "ok" || e.authorization === "blank"),
    );

  return {
    exitCode: ok ? 0 : 1,
    stdout: `${JSON.stringify({ action: "doctor", ok, entries }, null, 2)}\n`,
    stderr: "",
  };
}
