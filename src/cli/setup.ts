// Thin-orchestrator onboarding command: `milestone-flow setup`.
// Auto-detects installed host CLIs, resolves workspace principal safely (never clobbering existing
// bindings), prints a zero-write dry-run plan by default, and on `--apply` delegates sequentially
// to `runInstallMcpCommand` + `runInstallCommand` (zero second config mutator, zero auto-provisioning).
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { accessSync, constants, lstatSync, statSync } from "node:fs";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { trustedStorageRoot } from "../host/shared/storage-locator.ts";
import {
  canonicalizeExistingOrParent,
  defaultForbiddenRoots,
  isNonEmptyAbsolutePath,
  isValidPrincipal,
  normalizeForbiddenRoots,
  resolveExistingPathPosixOrder,
} from "../host/shared/trusted-paths.ts";
import { inspectWorkspacePrincipalReadOnly } from "../host/shared/workspace-runtime.ts";
import { MAX_MCP_CONFIG_BYTES, readBoundedRegularConfigFile } from "../mcp/config.ts";
import {
  detectInstalledHost,
  isDetectedHostVersionSupported,
  resolveTrustedHostExecutablePath,
  type DetectedHostInfo,
  type HostProbeFn,
} from "./host-detect.ts";
import { runInstallCommand, runInstallMcpCommand } from "./install.ts";
import type { CliRuntimeInfo } from "./install-channel.ts";
import {
  hookConfigFilePath,
  isWindowsSupportedHookHost,
  mcpConfigFilePath,
  normalizeSupportedHost,
  resolveMilestoneFlowHome,
  resolveUserHome,
  SUPPORTED_HOSTS,
  workspaceProjectNamespace,
  type SupportedHost,
} from "./paths.ts";
import type { CliCommandOutput } from "./trim.ts";

export const DEFAULT_SETUP_PRINCIPAL = "owner:local";

export type SetupPrincipalSource =
  | "explicit"
  | "explicit_matches_existing"
  | "existing_workspace_binding"
  | "default_blank_workspace";

export interface SetupCommandInput {
  readonly workspace?: string;
  readonly cwd?: string;
  readonly principal?: string;
  readonly hosts?: string;
  readonly hostVersion?: string;
  readonly agyDataDir?: string;
  readonly legacyCursor?: boolean;
  readonly bin?: string;
  readonly apply: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots?: readonly string[];
  readonly now?: () => number;
  readonly platform?: string;
  readonly runtimeInfo?: CliRuntimeInfo;
  readonly probeHost?: HostProbeFn;
}

interface SkippedHostEntry {
  readonly host: SupportedHost;
  readonly version: string | null;
  readonly reason: string;
}

interface PlannedStepSpec {
  readonly id: string;
  readonly host: SupportedHost | "mcp";
  readonly hostVersion: string | null;
  readonly command: readonly string[];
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

function failSetup(error: string, extra?: Record<string, unknown>, detail?: string): CliCommandOutput {
  return jsonOut(
    { action: "setup", error, ...(extra ?? {}) },
    2,
    `milestone-flow setup: ${error}${detail ? ` (${detail})` : ""}\n`,
  );
}

function parseJsonSafe(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function resolveSetupWorkspace(rawWorkspace: string | undefined, cwd: string): string | null {
  const target =
    rawWorkspace === undefined
      ? cwd
      : isAbsolute(rawWorkspace)
        ? rawWorkspace
        : resolvePath(cwd, rawWorkspace);
  if (!isNonEmptyAbsolutePath(target)) {
    return null;
  }
  try {
    const real = resolveExistingPathPosixOrder(target);
    if (!statSync(real).isDirectory()) {
      return null;
    }
    return real;
  } catch {
    return null;
  }
}

function validateStorageRoot(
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

type ExistingPrincipalsResult =
  | {
      readonly ok: true;
      readonly principals: readonly string[];
      readonly grantRevoked: boolean;
      readonly standaloneConsoleDb: boolean;
    }
  | {
      readonly ok: false;
      readonly error: "workspace_state_unavailable";
      readonly reason: string;
      readonly filePath: string;
    };

function hookVersionFieldForHost(host: SupportedHost): string {
  if (host === "claude-code") return "claudeCodeVersion";
  if (host === "codex") return "codexVersion";
  if (host === "opencode") return "opencodeVersion";
  if (host === "grokbuild") return "grokBuildVersion";
  return "agyVersion";
}

/** Inspect all 3 existing workspace principal sources strictly read-only (zero writes):
 * 1) Project `.milestone-flow/state.sqlite` grant / approved run principal
 * 2) `<mfHome>/config/mcp.json` workspace entry
 * 3) `<mfHome>/config/<host>-<ns>.json` existing hook configs for this workspace */
function inspectExistingWorkspacePrincipals(
  realWorkspace: string,
  mfHome: string,
  platform: string,
): ExistingPrincipalsResult {
  const found = new Set<string>();
  let grantRevoked = false;

  // 1. Project SQLite (strict zero-write read-only snapshot; always validates DB/runs integrity first)
  const dbCheck = inspectWorkspacePrincipalReadOnly(realWorkspace);
  if (dbCheck.status === "unavailable") {
    return {
      ok: false,
      error: "workspace_state_unavailable",
      reason: "sqlite_state_unavailable",
      filePath: join(realWorkspace, ".milestone-flow", "state.sqlite"),
    };
  }
  const standaloneConsoleDb = dbCheck.isStandaloneConsoleDb === true;
  if (dbCheck.status === "revoked") {
    grantRevoked = true;
  }

  // 2. Verify `<mfHome>/config` directory itself (reject symlinks / non-dirs / unreadable; allow ENOENT)
  const cfgDir = join(mfHome, "config");
  let cfgDirExists = false;
  try {
    const cfgDirStat = lstatSync(cfgDir);
    if (cfgDirStat.isSymbolicLink() || !cfgDirStat.isDirectory()) {
      return {
        ok: false,
        error: "workspace_state_unavailable",
        reason: "config_dir_not_regular",
        filePath: cfgDir,
      };
    }
    if (platform !== "win32") {
      accessSync(cfgDir, constants.R_OK | constants.X_OK);
    }
    cfgDirExists = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") {
      return {
        ok: false,
        error: "workspace_state_unavailable",
        reason: "config_dir_unreadable",
        filePath: cfgDir,
      };
    }
  }

  if (cfgDirExists) {
    // 2a. Existing mcp.json binding for this workspace
    const mcpPath = mcpConfigFilePath(mfHome);
    const mcpRead = readBoundedRegularConfigFile(mcpPath, MAX_MCP_CONFIG_BYTES);
    if (mcpRead.status === "not_regular") {
      return {
        ok: false,
        error: "workspace_state_unavailable",
        reason: mcpRead.unreadable === true ? "mcp_config_unreadable" : "mcp_config_not_regular",
        filePath: mcpPath,
      };
    }
    if (mcpRead.status === "too_large") {
      return {
        ok: false,
        error: "workspace_state_unavailable",
        reason: "mcp_config_full",
        filePath: mcpPath,
      };
    }
    if (mcpRead.status === "ok") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(mcpRead.content);
      } catch {
        return {
          ok: false,
          error: "workspace_state_unavailable",
          reason: "mcp_config_unparseable",
          filePath: mcpPath,
        };
      }
      if (!isPlainObject(parsed) || parsed.schemaVersion !== 1 || !Array.isArray(parsed.workspaces)) {
        return {
          ok: false,
          error: "workspace_state_unavailable",
          reason: "mcp_config_unparseable",
          filePath: mcpPath,
        };
      }
      for (let i = 0; i < parsed.workspaces.length; i += 1) {
        const entry = parsed.workspaces[i];
        if (
          !isPlainObject(entry) ||
          typeof entry.path !== "string" ||
          !isValidPrincipal(entry.authenticatedPrincipal)
        ) {
          return {
            ok: false,
            error: "workspace_state_unavailable",
            reason: "mcp_config_unparseable",
            filePath: mcpPath,
          };
        }
        const entryCanon = canonicalizeExistingOrParent(entry.path);
        if (entryCanon !== null && entryCanon === realWorkspace) {
          found.add(entry.authenticatedPrincipal);
        }
      }
    }

    // 3. Existing host hook configs for this workspace namespace (fail closed on ANY non-ENOENT or invalid config!)
    const ns = workspaceProjectNamespace(realWorkspace);
    for (let i = 0; i < SUPPORTED_HOSTS.length; i += 1) {
      const host = SUPPORTED_HOSTS[i]!;
      const cfgPath = hookConfigFilePath(mfHome, host, ns);
      const cfgRead = readBoundedRegularConfigFile(cfgPath, 64 * 1024);
      if (cfgRead.status === "missing") {
        continue;
      }
      if (cfgRead.status === "too_large") {
        return {
          ok: false,
          error: "workspace_state_unavailable",
          reason: "hook_config_oversized",
          filePath: cfgPath,
        };
      }
      if (cfgRead.status !== "ok") {
        return {
          ok: false,
          error: "workspace_state_unavailable",
          reason:
            cfgRead.status === "not_regular" && cfgRead.unreadable === true
              ? "hook_config_unreadable"
              : "hook_config_not_regular",
          filePath: cfgPath,
        };
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(cfgRead.content);
      } catch {
        return {
          ok: false,
          error: "workspace_state_unavailable",
          reason: "hook_config_unparseable",
          filePath: cfgPath,
        };
      }
      const versionKey = hookVersionFieldForHost(host);
      if (
        !isPlainObject(parsed) ||
        parsed.schemaVersion !== 1 ||
        typeof parsed.workspace !== "string" ||
        !isValidPrincipal(parsed.authenticatedPrincipal) ||
        typeof parsed[versionKey] !== "string" ||
        (parsed[versionKey] as string).length === 0
      ) {
        return {
          ok: false,
          error: "workspace_state_unavailable",
          reason: "hook_config_invalid",
          filePath: cfgPath,
        };
      }
      const wsCanon = canonicalizeExistingOrParent(parsed.workspace);
      if (wsCanon === null || wsCanon !== realWorkspace) {
        return {
          ok: false,
          error: "workspace_state_unavailable",
          reason: "hook_config_workspace_mismatch",
          filePath: cfgPath,
        };
      }
      found.add(parsed.authenticatedPrincipal);
    }
  }

  // Merge SQLite principal after reading config bindings:
  // For standalone console stores (no `project_meta`, random `standalone-owner-*` approver),
  // adopt the console plan approver ONLY when neither mcp.json nor hook configs already bind a principal,
  // preventing `principal_conflict` on the README flow: `setup --apply` -> `serve` -> approve -> re-run `setup`.
  if (dbCheck.principal !== null) {
    if (dbCheck.source !== "standalone_console_plan" || found.size === 0) {
      found.add(dbCheck.principal);
    }
  }

  const principals = [...found].sort();
  return { ok: true, principals, grantRevoked, standaloneConsoleDb };
}

type HostSelectionResult =
  | {
      readonly ok: true;
      readonly mode: "auto" | "explicit";
      readonly includeMcpOnly: boolean;
      readonly selectedHosts: readonly SupportedHost[];
    }
  | { readonly ok: false; readonly error: "host_invalid" };

function parseHostSelection(rawHosts: string | undefined): HostSelectionResult {
  if (rawHosts === undefined) {
    return {
      ok: true,
      mode: "auto",
      includeMcpOnly: false,
      selectedHosts: SUPPORTED_HOSTS,
    };
  }
  const trimmed = rawHosts.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "host_invalid" };
  }
  if (trimmed === "all") {
    return {
      ok: true,
      mode: "auto",
      includeMcpOnly: false,
      selectedHosts: SUPPORTED_HOSTS,
    };
  }
  const parts = trimmed.split(",");
  const selected: SupportedHost[] = [];
  const seen = new Set<string>();
  let sawMcp = false;
  for (let i = 0; i < parts.length; i += 1) {
    const token = parts[i]!.trim();
    if (token.length === 0 || token === "all") {
      return { ok: false, error: "host_invalid" };
    }
    if (token === "mcp") {
      if (seen.has("mcp")) {
        return { ok: false, error: "host_invalid" };
      }
      seen.add("mcp");
      sawMcp = true;
      continue;
    }
    const normalized = normalizeSupportedHost(token);
    if (normalized === null || seen.has(normalized)) {
      return { ok: false, error: "host_invalid" };
    }
    seen.add(normalized);
    selected.push(normalized);
  }
  return {
    ok: true,
    mode: "explicit",
    includeMcpOnly: sawMcp && selected.length === 0,
    selectedHosts: selected,
  };
}

export function runSetupCommand(input: SetupCommandInput): CliCommandOutput {
  const effectivePlatform = input.platform !== undefined ? input.platform : process.platform;
  const effectiveCwd = input.cwd !== undefined ? input.cwd : process.cwd();
  const userHome = resolveUserHome(input.env);
  const rawMfHome = resolveMilestoneFlowHome(input.env, userHome);
  const effectiveForbidden = normalizeForbiddenRoots(
    input.forbiddenRoots !== undefined ? input.forbiddenRoots : defaultForbiddenRoots(input.env),
  );

  // 1. Validate & resolve workspace (defaults to cwd)
  const realWorkspace = resolveSetupWorkspace(input.workspace, effectiveCwd);
  if (realWorkspace === null) {
    return failSetup("workspace_invalid");
  }

  // 2. Validate storage root
  const mfHome = validateStorageRoot(rawMfHome, realWorkspace, effectiveForbidden);
  if (mfHome === null) {
    return failSetup("storage_root_invalid");
  }

  // 3. Parse host selection & validate flag combinations
  const hostSelection = parseHostSelection(input.hosts);
  if (!hostSelection.ok) {
    return failSetup("host_invalid");
  }
  if (input.hostVersion !== undefined) {
    if (hostSelection.mode !== "explicit" || hostSelection.selectedHosts.length !== 1) {
      return failSetup(
        "host_version_requires_single_host",
        undefined,
        "--host-version may only be combined with a single explicit --host <H>",
      );
    }
  }
  if (
    hostSelection.mode === "explicit" &&
    input.agyDataDir !== undefined &&
    !hostSelection.selectedHosts.includes("agy")
  ) {
    return failSetup("host_invalid", undefined, "--agy-data-dir requires agy in --host");
  }
  if (
    hostSelection.mode === "explicit" &&
    input.legacyCursor === true &&
    !hostSelection.selectedHosts.includes("grokbuild")
  ) {
    return failSetup("host_invalid", undefined, "--legacy-cursor requires grokbuild or cursor in --host");
  }

  // 4. Safe principal resolution (read-only across SQLite + mcp.json + existing hook configs)
  if (input.principal !== undefined && !isValidPrincipal(input.principal)) {
    return failSetup("principal_invalid");
  }
  const existing = inspectExistingWorkspacePrincipals(realWorkspace, mfHome, effectivePlatform);
  if (!existing.ok) {
    return failSetup(
      existing.error,
      { reason: existing.reason, filePath: existing.filePath },
      `${existing.reason}: ${existing.filePath}`,
    );
  }

  let principal: string;
  let principalSource: SetupPrincipalSource;
  if (input.principal !== undefined) {
    const conflicts = existing.principals.filter((p) => p !== input.principal);
    if (conflicts.length > 0) {
      return failSetup(
        "principal_conflict",
        {
          requestedPrincipal: input.principal,
          existingPrincipals: [...existing.principals],
        },
        `workspace already bound to ${existing.principals.join(", ")}`,
      );
    }
    principal = input.principal;
    principalSource =
      existing.principals.length > 0 ? "explicit_matches_existing" : "explicit";
  } else if (existing.principals.length > 1) {
    return failSetup(
      "principal_conflict",
      {
        existingPrincipals: [...existing.principals],
      },
      `multiple principals bound to workspace (${existing.principals.join(", ")}); pass --principal explicitly after reconciling`,
    );
  } else if (existing.principals.length === 1) {
    principal = existing.principals[0]!;
    principalSource = "existing_workspace_binding";
  } else {
    principal = DEFAULT_SETUP_PRINCIPAL;
    principalSource = "default_blank_workspace";
  }

  // 5. Probe candidate hosts offline (0 model calls, 0 writes)
  const probeFn: HostProbeFn = input.probeHost ?? detectInstalledHost;
  const detectedHosts: DetectedHostInfo[] = [];
  const skippedHosts: SkippedHostEntry[] = [];
  const plannedSteps: PlannedStepSpec[] = [
    {
      id: "install-mcp",
      host: "mcp",
      hostVersion: null,
      command: [
        "milestone-flow",
        "install",
        "--host",
        "mcp",
        "--workspace",
        realWorkspace,
        "--principal",
        principal,
        ...(input.bin !== undefined ? ["--bin", input.bin] : []),
        "--apply",
      ],
    },
  ];

  const hostsToCheck = hostSelection.includeMcpOnly ? [] : hostSelection.selectedHosts;
  for (let i = 0; i < hostsToCheck.length; i += 1) {
    const host = hostsToCheck[i]!;
    let detected: DetectedHostInfo;
    if (input.hostVersion !== undefined) {
      const supported = isDetectedHostVersionSupported(host, input.hostVersion);
      detected = {
        host,
        installed: true,
        executablePath: null,
        version: input.hostVersion,
        versionSupported: supported,
        source: "none",
      };
    } else {
      detected = probeFn({
        host,
        realWorkspace,
        env: input.env,
        forbiddenRoots: effectiveForbidden,
        platform: effectivePlatform,
      });
    }
    detectedHosts.push(detected);

    if (!detected.installed) {
      if (hostSelection.mode === "explicit") {
        return failSetup(
          "host_not_detected",
          { host, detectedHosts },
          `CLI for "${host}" was not found on PATH or standard install locations`,
        );
      }
      skippedHosts.push({ host, version: null, reason: "not_installed" });
      continue;
    }

    if (!detected.versionSupported || detected.version === null) {
      if (hostSelection.mode === "explicit") {
        return failSetup(
          "host_version_unsupported",
          { host, detectedVersion: detected.version, detectedHosts },
          `detected ${host} version ${detected.version ?? "unknown"} is outside the supported matrix`,
        );
      }
      skippedHosts.push({ host, version: detected.version, reason: "host_version_unsupported" });
      continue;
    }

    if (effectivePlatform === "win32" && !isWindowsSupportedHookHost(host)) {
      if (hostSelection.mode === "explicit") {
        return failSetup(
          "hooks_unsupported_on_windows",
          { host, detectedHosts },
          `thin hooks for "${host}" are not supported on Windows; use --host mcp, opencode, or grokbuild`,
        );
      }
      skippedHosts.push({
        host,
        version: detected.version,
        reason: "hooks_unsupported_on_windows",
      });
      continue;
    }

    plannedSteps.push({
      id: `install-${host}`,
      host,
      hostVersion: detected.version,
      command: [
        "milestone-flow",
        "install",
        "--host",
        host,
        "--workspace",
        realWorkspace,
        "--principal",
        principal,
        "--host-version",
        detected.version,
        ...(host === "agy" && input.agyDataDir !== undefined ? ["--agy-data-dir", input.agyDataDir] : []),
        ...(host === "grokbuild" && input.legacyCursor === true ? ["--legacy-cursor"] : []),
        ...(input.bin !== undefined ? ["--bin", input.bin] : []),
        "--apply",
      ],
    });
  }

  const executeStep = (step: PlannedStepSpec, apply: boolean): CliCommandOutput => {
    if (step.host === "mcp") {
      return runInstallMcpCommand({
        workspace: realWorkspace,
        principal,
        ...(input.bin !== undefined ? { bin: input.bin } : {}),
        apply,
        env: input.env,
        forbiddenRoots: effectiveForbidden,
        ...(input.now !== undefined ? { now: input.now } : {}),
        platform: effectivePlatform,
        ...(input.runtimeInfo !== undefined ? { runtimeInfo: input.runtimeInfo } : {}),
      });
    }
    return runInstallCommand({
      host: step.host,
      workspace: realWorkspace,
      principal,
      hostVersion: step.hostVersion ?? undefined,
      ...(step.host === "agy" && input.agyDataDir !== undefined ? { agyDataDir: input.agyDataDir } : {}),
      ...(step.host === "grokbuild" && input.legacyCursor === true ? { legacyCursor: true } : {}),
      ...(input.bin !== undefined ? { bin: input.bin } : {}),
      apply,
      env: input.env,
      forbiddenRoots: effectiveForbidden,
      ...(input.now !== undefined ? { now: input.now } : {}),
      platform: effectivePlatform,
      ...(input.runtimeInfo !== undefined ? { runtimeInfo: input.runtimeInfo } : {}),
    });
  };

  // 6. Dry-run preflight across ALL steps before any write (both dry-run and --apply)
  const dryRunResults: Array<{
    readonly spec: PlannedStepSpec;
    readonly parsed: Record<string, unknown> | null;
    readonly output: CliCommandOutput;
  }> = [];
  for (let i = 0; i < plannedSteps.length; i += 1) {
    const spec = plannedSteps[i]!;
    const out = executeStep(spec, false);
    const parsed = parseJsonSafe(out.stdout);
    if (out.exitCode !== 0) {
      const errCode =
        parsed !== null && typeof parsed.error === "string" ? parsed.error : "step_preflight_failed";
      return failSetup(
        errCode,
        {
          applied: false,
          workspace: realWorkspace,
          principal,
          principalSource,
          failedStep: spec.id,
          stepResult: parsed,
          detectedHosts,
          skippedHosts,
        },
        `preflight failed at ${spec.id}`,
      );
    }
    if (spec.host === "agy" && parsed !== null && isPlainObject(parsed.hookConfig)) {
      const agyDir = parsed.hookConfig.agyDataDir;
      let agyDirReady = false;
      if (typeof agyDir === "string" && isNonEmptyAbsolutePath(agyDir)) {
        try {
          const st = lstatSync(agyDir);
          agyDirReady = !st.isSymbolicLink() && st.isDirectory();
        } catch {
          agyDirReady = false;
        }
      }
      if (!agyDirReady) {
        return failSetup(
          "agy_data_dir_invalid",
          {
            applied: false,
            workspace: realWorkspace,
            principal,
            principalSource,
            failedStep: spec.id,
            filePath: typeof agyDir === "string" ? agyDir : null,
            detectedHosts,
            skippedHosts,
          },
          `preflight failed at ${spec.id}: agyDataDir does not exist`,
        );
      }
    }
    dryRunResults.push({ spec, parsed, output: out });
  }

  const mcpDry = dryRunResults[0]?.parsed ?? null;
  const mcpConfigPath =
    mcpDry !== null && typeof mcpDry.mcpConfigPath === "string"
      ? mcpDry.mcpConfigPath
      : mcpConfigFilePath(mfHome);
  const mcpServerCommand =
    mcpDry !== null && Array.isArray(mcpDry.mcpServerCommand)
      ? (mcpDry.mcpServerCommand as readonly string[])
      : [];
  const rawOpencodeMcpAddCommand =
    mcpDry !== null && Array.isArray(mcpDry.opencodeMcpAddCommand)
      ? (mcpDry.opencodeMcpAddCommand as readonly string[])
      : [];
  const detectedOpencode = detectedHosts.find((d) => d.host === "opencode");
  const opencodeRequestedOrDetected =
    hostSelection.includeMcpOnly ||
    hostSelection.selectedHosts.includes("opencode") ||
    detectedOpencode?.installed === true;
  let resolvedOpencodeExe: string | null =
    detectedOpencode !== undefined && detectedOpencode.installed && detectedOpencode.executablePath !== null
      ? detectedOpencode.executablePath
      : null;
  if (resolvedOpencodeExe === null && opencodeRequestedOrDetected && input.probeHost === undefined) {
    resolvedOpencodeExe = resolveTrustedHostExecutablePath({
      host: "opencode",
      realWorkspace,
      env: input.env,
      forbiddenRoots: effectiveForbidden,
      platform: effectivePlatform,
    });
  }
  const opencodeMcpAddCommand =
    rawOpencodeMcpAddCommand.length > 0 &&
    rawOpencodeMcpAddCommand[0] === "opencode" &&
    resolvedOpencodeExe !== null
      ? [resolvedOpencodeExe, ...rawOpencodeMcpAddCommand.slice(1)]
      : [];
  const syncMcpStepResult = (
    stepHost: SupportedHost | "mcp",
    parsedResult: Record<string, unknown> | null,
  ): Record<string, unknown> | null => {
    if (
      stepHost !== "mcp" ||
      parsedResult === null ||
      !Array.isArray(parsedResult.opencodeMcpAddCommand)
    ) {
      return parsedResult;
    }
    return {
      ...parsedResult,
      opencodeMcpAddCommand: [...opencodeMcpAddCommand],
    };
  };
  const clientConfigs =
    mcpDry !== null && isPlainObject(mcpDry.clientConfigs) ? mcpDry.clientConfigs : null;

  const quickCommands = {
    applySetup: [
      "milestone-flow",
      "setup",
      "--workspace",
      realWorkspace,
      "--principal",
      principal,
      ...(input.hosts !== undefined ? ["--host", input.hosts] : []),
      ...(input.hostVersion !== undefined ? ["--host-version", input.hostVersion] : []),
      ...(input.agyDataDir !== undefined ? ["--agy-data-dir", input.agyDataDir] : []),
      ...(input.legacyCursor === true ? ["--legacy-cursor"] : []),
      ...(input.bin !== undefined ? ["--bin", input.bin] : []),
      "--apply",
    ],
    opencodeMcpAdd: [...opencodeMcpAddCommand],
    startConsole: ["milestone-flow", "serve", "--workspace", realWorkspace, "--open"],
    doctor: ["milestone-flow", "doctor"],
  };

  const notes: string[] = [];
  if (existing.grantRevoked) {
    notes.push("workspace_grant_revoked");
  }
  if (existing.standaloneConsoleDb) {
    notes.push("standalone_console_hooks_require_project_meta");
  }
  if (principalSource === "default_blank_workspace") {
    notes.push("default_principal_selected");
  }
  if (plannedSteps.length === 1 && !hostSelection.includeMcpOnly) {
    notes.push("no_supported_hook_hosts_detected");
  }
  if (opencodeMcpAddCommand.length > 0 && opencodeRequestedOrDetected) {
    notes.push("run_opencode_mcp_add_in_workspace");
  }
  for (let i = 0; i < dryRunResults.length; i += 1) {
    const resNotes = dryRunResults[i]!.parsed?.notes;
    if (Array.isArray(resNotes)) {
      for (let j = 0; j < resNotes.length; j += 1) {
        const n = resNotes[j];
        if (typeof n === "string" && !notes.includes(n)) {
          notes.push(n);
        }
      }
    }
  }

  if (!input.apply) {
    return jsonOut({
      action: "setup",
      applied: false,
      workspace: realWorkspace,
      principal,
      principalSource,
      detectedHosts,
      skippedHosts,
      steps: dryRunResults.map((r) => ({
        id: r.spec.id,
        host: r.spec.host,
        hostVersion: r.spec.hostVersion,
        applied: false,
        command: [...r.spec.command],
        result: syncMcpStepResult(r.spec.host, r.parsed),
      })),
      mcpConfigPath,
      mcpServerCommand,
      opencodeMcpAddCommand,
      clientConfigs,
      quickCommands,
      notes,
    });
  }

  // 7. --apply: delegate sequentially to existing install commands; stop immediately on first failure
  const completedSteps: Array<{
    readonly id: string;
    readonly host: SupportedHost | "mcp";
    readonly hostVersion: string | null;
    readonly applied: boolean;
    readonly command: readonly string[];
    readonly result: Record<string, unknown> | null;
  }> = [];

  for (let i = 0; i < plannedSteps.length; i += 1) {
    const spec = plannedSteps[i]!;
    const out = executeStep(spec, true);
    const parsed = parseJsonSafe(out.stdout);
    if (out.exitCode !== 0) {
      const errCode =
        parsed !== null && typeof parsed.error === "string" ? parsed.error : "step_apply_failed";
      const remainingSteps = plannedSteps.slice(i + 1).map((s) => ({
        id: s.id,
        host: s.host,
        hostVersion: s.hostVersion,
        command: [...s.command],
      }));
      return failSetup(
        errCode,
        {
          applied: false,
          partialApply: completedSteps.length > 0,
          workspace: realWorkspace,
          principal,
          principalSource,
          failedStep: {
            id: spec.id,
            host: spec.host,
            hostVersion: spec.hostVersion,
            command: [...spec.command],
            result: parsed,
          },
          completedSteps,
          remainingSteps,
          detectedHosts,
          skippedHosts,
        },
        `apply stopped at ${spec.id}`,
      );
    }
    completedSteps.push({
      id: spec.id,
      host: spec.host,
      hostVersion: spec.hostVersion,
      applied: true,
      command: [...spec.command],
      result: syncMcpStepResult(spec.host, parsed),
    });
  }

  const appliedMcp = completedSteps[0]?.result ?? mcpDry;
  const appliedClientConfigs =
    appliedMcp !== null && isPlainObject(appliedMcp.clientConfigs)
      ? appliedMcp.clientConfigs
      : clientConfigs;

  return jsonOut({
    action: "setup",
    applied: true,
    workspace: realWorkspace,
    principal,
    principalSource,
    detectedHosts,
    skippedHosts,
    steps: completedSteps,
    mcpConfigPath,
    mcpServerCommand,
    opencodeMcpAddCommand,
    clientConfigs: appliedClientConfigs,
    quickCommands,
    notes,
  });
}
