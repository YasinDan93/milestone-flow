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
import { loadGrokBuildHookConfig } from "../host/grokbuild/hook-entry.ts";
import { assessGrokBuildVersion } from "../host/grokbuild/version-matrix.ts";
import { loadOpenCodeHookConfig } from "../host/opencode/hook-entry.ts";
import { assessOpenCodeVersion, isOpenCodeV2Version } from "../host/opencode/version-matrix.ts";
import { withMilestoneFlowStorage } from "../host/shared/storage-locator.ts";
import {
  isEqualOrWithinPhysical,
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
import { inspectMilestoneFlowMcpConfig } from "../mcp/config.ts";
import { findRegisteredHostCommand, hasValidOpenCodePluginStructure } from "./host-config.ts";
import { isWorkspaceHostSubdirSafe } from "./install.ts";
import {
  buildHookCommands,
  defaultBinaryFilePath,
  extractBinaryPathFromCommand,
  hookConfigFilePath,
  mcpConfigFilePath,
  resolveHostConfigPath,
  resolveMilestoneFlowHome,
  resolveUserHome,
  workspaceProjectNamespace,
  type SupportedHost,
} from "./paths.ts";
import type { CliCommandOutput } from "./trim.ts";

export type DoctorHost = SupportedHost | "mcp";

export interface DoctorCommandInput {
  readonly host?: DoctorHost;
  readonly workspace?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots?: readonly string[];
  readonly platform?: string;
}

export type DoctorBinaryStatus = "ok" | "missing" | "not_executable" | "unknown";
export type DoctorAuthorizationStatus = WorkspaceAuthorizationStatus | "unknown";

export interface DoctorEntry {
  readonly host: DoctorHost;
  readonly workspace: string | null;
  readonly hookConfigPath: string;
  readonly configValid: boolean;
  readonly hostVersion: string | null;
  readonly versionSupported: boolean;
  readonly registered: boolean;
  readonly binary: DoctorBinaryStatus;
  readonly authorization: DoctorAuthorizationStatus;
  readonly hint?: string;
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
  if (fileName.startsWith("opencode-mf-")) return "opencode";
  if (fileName.startsWith("grokbuild-mf-")) return "grokbuild";
  return null;
}

function checkBinaryFilePath(binPath: string, platform: string): DoctorBinaryStatus {
  if (!isNonEmptyAbsolutePath(binPath)) return "unknown";
  try {
    const st = statSync(binPath);
    if (!st.isFile()) return "missing";
  } catch {
    return "missing";
  }
  if (platform !== "win32") {
    try {
      accessSync(binPath, constants.X_OK);
    } catch {
      return "not_executable";
    }
  }
  return "ok";
}

function checkBinaryStatus(command: string | null, platform: string): DoctorBinaryStatus {
  if (command === null) return "unknown";
  const binPath = extractBinaryPathFromCommand(command);
  if (binPath === null) return "unknown";
  return checkBinaryFilePath(binPath, platform);
}

function assessVersion(host: SupportedHost, version: unknown): boolean {
  if (host === "claude-code") return assessClaudeCodeVersion(version).status === "supported";
  if (host === "codex") return assessCodexVersion(version).status === "supported";
  if (host === "opencode") return assessOpenCodeVersion(version).status === "supported";
  if (host === "grokbuild") return assessGrokBuildVersion(version).status === "supported";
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
  readonly platform: string;
}): DoctorEntry {
  let configValid = false;
  let workspace: string | null = input.explicitWorkspace;
  let principal: string | null = null;
  let hostVersion: string | null = null;
  let legacyCursor = false;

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
  } else if (input.host === "opencode") {
    const res = loadOpenCodeHookConfig(input.hookConfigPath, input.forbiddenRoots, input.env);
    if (res.ok) {
      configValid = true;
      workspace = res.config.workspace;
      principal = res.config.authenticatedPrincipal;
      hostVersion = res.config.opencodeVersion;
    }
  } else if (input.host === "grokbuild") {
    const res = loadGrokBuildHookConfig(input.hookConfigPath, input.forbiddenRoots, input.env);
    if (res.ok) {
      configValid = true;
      workspace = res.config.workspace;
      principal = res.config.authenticatedPrincipal;
      hostVersion = res.config.grokBuildVersion;
      legacyCursor = res.config.legacyCursor === true;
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
                  : input.host === "opencode"
                    ? parsed.opencodeVersion
                    : input.host === "grokbuild"
                      ? parsed.grokBuildVersion
                      : parsed.agyVersion;
            if (typeof rawVer === "string") {
              hostVersion = rawVer;
            }
            if (input.host === "grokbuild" && parsed.legacyCursor === true) {
              legacyCursor = true;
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
  let hint: string | undefined;
  const builtMarker = buildHookCommands({
    host: input.host,
    binPath: defaultBinaryFilePath(input.mfHome, input.platform),
    hookConfigPath: input.hookConfigPath,
    mfHome: input.mfHome,
    includeHomeEnv: false,
    platform: input.platform,
  });
  if (workspace !== null && builtMarker !== null) {
    const hostCfgPath = resolveHostConfigPath(input.host, workspace, input.env, input.userHome, {
      legacyCursor,
    });
    const wsScoped =
      input.host === "agy" || input.host === "opencode" || input.host === "grokbuild";
    const subdirSafe = !wsScoped || (hostCfgPath !== null && isWorkspaceHostSubdirSafe(workspace, hostCfgPath));
    if (hostCfgPath !== null && subdirSafe) {
      try {
        const lst = lstatSync(hostCfgPath);
        if (!lst.isSymbolicLink() && lst.isFile()) {
          const rawHost = readFileSync(hostCfgPath, "utf8");
          const matched = findRegisteredHostCommand(input.host, rawHost, builtMarker.marker, {
            legacyCursor,
          });
          if (matched !== null) {
            const openCodeApiMatches =
              input.host !== "opencode" ||
              hostVersion === null ||
              hasValidOpenCodePluginStructure(rawHost, isOpenCodeV2Version(hostVersion));
            if (openCodeApiMatches) {
              registered = true;
              binary =
                input.host === "opencode"
                  ? checkBinaryFilePath(matched, input.platform)
                  : checkBinaryStatus(matched, input.platform);
              if (
                input.host === "opencode" &&
                hostVersion !== null &&
                !isOpenCodeV2Version(hostVersion)
              ) {
                hint =
                  "OpenCode 1.x plugin registered; if you upgraded OpenCode to 2.x, re-run: milestone-flow setup --host opencode --apply";
              }
            } else {
              hint =
                "OpenCode plugin API does not match configured opencodeVersion; re-run: milestone-flow setup --host opencode --apply";
            }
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
      () => inspectWorkspaceRuntimeReadOnly(workspace!, principal!, { zeroSideEffects: true }).authorization,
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
    ...(hint !== undefined ? { hint } : {}),
  };
}

function inspectMcpEntries(input: {
  readonly explicitWorkspace: string | null;
  readonly mfHome: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots: readonly string[];
  readonly platform: string;
}): DoctorEntry[] {
  const mcpPath = mcpConfigFilePath(input.mfHome);
  const inspected = inspectMilestoneFlowMcpConfig(mcpPath, input.forbiddenRoots, input.env);
  const defaultBinStatus = checkBinaryFilePath(defaultBinaryFilePath(input.mfHome, input.platform), input.platform);
  const binary: DoctorBinaryStatus = defaultBinStatus === "missing" ? "unknown" : defaultBinStatus;

  if (input.explicitWorkspace !== null) {
    if (inspected.status !== "ok") {
      return [
        {
          host: "mcp",
          workspace: input.explicitWorkspace,
          hookConfigPath: mcpPath,
          configValid: false,
          hostVersion: null,
          versionSupported: true,
          registered: false,
          binary,
          authorization: "unknown",
        },
      ];
    }
    const effectiveRoot = inspected.config.storageRoot ?? input.mfHome;
    const binding = inspected.config.workspaces.find(
      (w) =>
        w.realPath === input.explicitWorkspace ||
        (isEqualOrWithinPhysical(w.realPath, input.explicitWorkspace!) &&
          isEqualOrWithinPhysical(input.explicitWorkspace!, w.realPath)),
    );
    if (binding === undefined) {
      return [
        {
          host: "mcp",
          workspace: input.explicitWorkspace,
          hookConfigPath: mcpPath,
          configValid: true,
          hostVersion: null,
          versionSupported: true,
          registered: false,
          binary,
          authorization: "unknown",
        },
      ];
    }
    const authorization = withMilestoneFlowStorage(
      { root: effectiveRoot, forbiddenRoots: input.forbiddenRoots },
      () =>
        inspectWorkspaceRuntimeReadOnly(binding.realPath, binding.authenticatedPrincipal, { zeroSideEffects: true })
          .authorization,
    );
    return [
      {
        host: "mcp",
        workspace: binding.realPath,
        hookConfigPath: mcpPath,
        configValid: true,
        hostVersion: null,
        versionSupported: true,
        registered: true,
        binary,
        authorization,
      },
    ];
  }

  if (inspected.status === "missing") {
    return [];
  }
  if (inspected.status === "invalid") {
    return [
      {
        host: "mcp",
        workspace: null,
        hookConfigPath: mcpPath,
        configValid: false,
        hostVersion: null,
        versionSupported: true,
        registered: false,
        binary,
        authorization: "unknown",
      },
    ];
  }
  if (inspected.config.workspaces.length === 0) {
    return [
      {
        host: "mcp",
        workspace: null,
        hookConfigPath: mcpPath,
        configValid: true,
        hostVersion: null,
        versionSupported: true,
        registered: false,
        binary,
        authorization: "unknown",
      },
    ];
  }
  const effectiveRoot = inspected.config.storageRoot ?? input.mfHome;
  return inspected.config.workspaces.map((binding) => {
    const authorization = withMilestoneFlowStorage(
      { root: effectiveRoot, forbiddenRoots: input.forbiddenRoots },
      () =>
        inspectWorkspaceRuntimeReadOnly(binding.realPath, binding.authenticatedPrincipal, { zeroSideEffects: true })
          .authorization,
    );
    return {
      host: "mcp",
      workspace: binding.realPath,
      hookConfigPath: mcpPath,
      configValid: true,
      hostVersion: null,
      versionSupported: true,
      registered: true,
      binary,
      authorization,
    };
  });
}

export function runDoctorCommand(input: DoctorCommandInput): CliCommandOutput {
  const platform = input.platform ?? process.platform;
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
    if (input.host === "mcp") {
      entries.push(
        ...inspectMcpEntries({
          explicitWorkspace: realWs,
          mfHome,
          env: input.env,
          forbiddenRoots: effectiveForbidden,
          platform,
        }),
      );
    } else {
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
          platform,
        }),
      );
    }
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
              platform,
            }),
          );
        }
      }
    } catch {
      // Missing config directory => hook entries stay empty.
    }
    if (entries.length === 0) {
      entries.push(
        ...inspectMcpEntries({
          explicitWorkspace: null,
          mfHome,
          env: input.env,
          forbiddenRoots: effectiveForbidden,
          platform,
        }),
      );
    }
  }

  const ok =
    entries.length > 0 &&
    entries.every((e) => {
      const binaryOk =
        e.host === "mcp"
          ? e.binary === "ok" || e.binary === "unknown"
          : e.binary === "ok";
      return (
        e.configValid &&
        e.versionSupported &&
        e.registered &&
        binaryOk &&
        (e.authorization === "ok" || e.authorization === "blank")
      );
    });

  return {
    exitCode: ok ? 0 : 1,
    stdout: `${JSON.stringify({ action: "doctor", ok, entries }, null, 2)}\n`,
    stderr: "",
  };
}
