// Codex CLI thin hook entry point, strict config loader, and zero-leak audit logger.
// Never throws; exitCode is always 0, stderr is always "". Never auto-provisions a project.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { lstatSync, readFileSync, statSync } from "node:fs";
import { sep } from "node:path";
import {
  defaultMilestoneFlowHome,
  trustedStorageRoot,
  withMilestoneFlowStorage,
} from "../shared/storage-locator.ts";
import {
  appendAuditLogLine,
  canonicalizeExistingOrParent,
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
  validateAuditLogPath,
} from "../shared/trusted-paths.ts";
import {
  handleCodexPostToolUse,
  handleCodexUserPromptSubmit,
  parseCodexHookInputObject,
} from "./hook-runtime.ts";
import type { TranscriptRetryOptions } from "./tool-event-mapper.ts";

export interface CodexHookConfig {
  readonly schemaVersion: 1;
  readonly workspace: string;
  readonly authenticatedPrincipal: string;
  readonly codexHome: string;
  readonly codexVersion: string;
  readonly contextBudgetBytes?: number;
  readonly auditLog?: string;
  readonly storageRoot?: string;
}

export type LoadCodexHookConfigResult =
  | { readonly ok: true; readonly config: CodexHookConfig }
  | { readonly ok: false; readonly reason: "config_invalid" };

export interface CodexHookEntryInput {
  readonly argv: readonly string[];
  readonly stdinText: unknown;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots?: readonly string[];
  readonly now?: () => number;
  readonly transcriptRetry?: TranscriptRetryOptions;
}

export type CodexHookEventName = "UserPromptSubmit" | "PostToolUse" | null;

export interface CodexHookEntryResult {
  readonly exitCode: 0;
  readonly stdout: string;
  readonly stderr: "";
  readonly event: CodexHookEventName;
  readonly reason: string;
  readonly deliveryId: string | null;
  readonly observationId: string | null;
}

const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_STDIN_BYTES = 1024 * 1024;

const ALLOWED_CONFIG_KEYS = new Set<string>([
  "schemaVersion",
  "workspace",
  "authenticatedPrincipal",
  "codexHome",
  "codexVersion",
  "contextBudgetBytes",
  "auditLog",
  "storageRoot",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function quietResult(
  event: CodexHookEventName,
  reason: string,
  deliveryId: string | null = null,
  observationId: string | null = null,
  stdout = "",
): CodexHookEntryResult {
  return {
    exitCode: 0,
    stdout,
    stderr: "",
    event,
    reason,
    deliveryId,
    observationId,
  };
}

export function loadCodexHookConfig(
  configPath: unknown,
  forbiddenRoots?: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
): LoadCodexHookConfigResult {
  try {
    if (!isNonEmptyAbsolutePath(configPath)) {
      return { ok: false, reason: "config_invalid" };
    }
    if (configPath.endsWith("/") || configPath.endsWith(sep)) {
      return { ok: false, reason: "config_invalid" };
    }
    const anchoredConfig = resolveParentAnchoredPath(configPath);
    if (anchoredConfig === null) {
      return { ok: false, reason: "config_invalid" };
    }
    const cfgLstat = lstatSync(anchoredConfig);
    if (cfgLstat.isSymbolicLink() || !cfgLstat.isFile() || cfgLstat.size > MAX_CONFIG_BYTES) {
      return { ok: false, reason: "config_invalid" };
    }
    const realConfig = resolveExistingPathPosixOrder(anchoredConfig);
    const rawText = readFileSync(realConfig, "utf8");
    if (Buffer.byteLength(rawText, "utf8") > MAX_CONFIG_BYTES) {
      return { ok: false, reason: "config_invalid" };
    }

    const parsed: unknown = JSON.parse(rawText);
    if (!isPlainObject(parsed)) {
      return { ok: false, reason: "config_invalid" };
    }
    for (const k of Object.keys(parsed)) {
      if (!ALLOWED_CONFIG_KEYS.has(k)) {
        return { ok: false, reason: "config_invalid" };
      }
    }
    if (parsed.schemaVersion !== 1) {
      return { ok: false, reason: "config_invalid" };
    }
    if (!isNonEmptyAbsolutePath(parsed.workspace)) {
      return { ok: false, reason: "config_invalid" };
    }
    const realWorkspace = resolveExistingPathPosixOrder(parsed.workspace);
    if (!statSync(realWorkspace).isDirectory()) {
      return { ok: false, reason: "config_invalid" };
    }
    if (!isValidPrincipal(parsed.authenticatedPrincipal)) {
      return { ok: false, reason: "config_invalid" };
    }
    if (typeof parsed.codexVersion !== "string" || parsed.codexVersion.length === 0) {
      return { ok: false, reason: "config_invalid" };
    }
    if (!isNonEmptyAbsolutePath(parsed.codexHome)) {
      return { ok: false, reason: "config_invalid" };
    }
    const inspectedCodexHome = inspectNonSymlinkDirPath(parsed.codexHome);
    if (inspectedCodexHome.status !== "directory") {
      return { ok: false, reason: "config_invalid" };
    }
    const realCodexHome = inspectedCodexHome.realPath;

    const effectiveForbidden = normalizeForbiddenRoots(
      forbiddenRoots !== undefined ? forbiddenRoots : defaultForbiddenRoots(env),
    );
    if (
      isEqualOrWithin(realConfig, realWorkspace) ||
      isEqualOrWithin(anchoredConfig, realWorkspace) ||
      isPathInAnyRoot(realConfig, effectiveForbidden) ||
      isPathInAnyRoot(anchoredConfig, effectiveForbidden) ||
      isEqualOrWithin(realCodexHome, realWorkspace) ||
      isEqualOrWithin(realWorkspace, realCodexHome) ||
      isEqualOrWithinPhysical(realCodexHome, realWorkspace) ||
      isEqualOrWithinPhysical(realWorkspace, realCodexHome) ||
      isPathInAnyRoot(realCodexHome, effectiveForbidden)
    ) {
      return { ok: false, reason: "config_invalid" };
    }

    let contextBudgetBytes: number | undefined;
    if (Object.prototype.hasOwnProperty.call(parsed, "contextBudgetBytes")) {
      if (typeof parsed.contextBudgetBytes !== "number" || !Number.isFinite(parsed.contextBudgetBytes)) {
        return { ok: false, reason: "config_invalid" };
      }
      contextBudgetBytes = parsed.contextBudgetBytes;
    }

    let auditLog: string | undefined;
    if (Object.prototype.hasOwnProperty.call(parsed, "auditLog")) {
      const validated = validateAuditLogPath(parsed.auditLog, realWorkspace, effectiveForbidden);
      if (validated === null) {
        return { ok: false, reason: "config_invalid" };
      }
      auditLog = validated;
    }

    let storageRoot: string | undefined;
    if (Object.prototype.hasOwnProperty.call(parsed, "storageRoot")) {
      if (!isNonEmptyAbsolutePath(parsed.storageRoot)) {
        return { ok: false, reason: "config_invalid" };
      }
      const checked = trustedStorageRoot(
        { root: parsed.storageRoot, forbiddenRoots: effectiveForbidden },
        realWorkspace,
      );
      if (checked === null) {
        return { ok: false, reason: "config_invalid" };
      }
      storageRoot = checked;
    }

    return {
      ok: true,
      config: {
        schemaVersion: 1,
        workspace: realWorkspace,
        authenticatedPrincipal: parsed.authenticatedPrincipal,
        codexHome: realCodexHome,
        codexVersion: parsed.codexVersion,
        ...(contextBudgetBytes !== undefined ? { contextBudgetBytes } : {}),
        ...(auditLog !== undefined ? { auditLog } : {}),
        ...(storageRoot !== undefined ? { storageRoot } : {}),
      },
    };
  } catch {
    return { ok: false, reason: "config_invalid" };
  }
}

export function runCodexHookEntry(input: CodexHookEntryInput): CodexHookEntryResult {
  try {
    const argv = input.argv;
    if (!Array.isArray(argv) || argv.length !== 2 || argv[0] !== "--config") {
      return quietResult(null, "config_invalid");
    }

    const effectiveEnv = input.env !== undefined ? input.env : process.env;
    const effectiveForbidden =
      input.forbiddenRoots !== undefined
        ? normalizeForbiddenRoots(input.forbiddenRoots)
        : defaultForbiddenRoots(effectiveEnv);

    const cfgRes = loadCodexHookConfig(argv[1], effectiveForbidden, effectiveEnv);
    if (!cfgRes.ok) {
      return quietResult(null, "config_invalid");
    }
    const cfg = cfgRes.config;
    const nowMs = input.now !== undefined ? input.now() : Date.now();

    const audit = (
      event: CodexHookEventName,
      sessionId: string | null,
      turnId: string | null,
      callId: string | null,
      reason: string,
      deliveryId: string | null,
      observationId: string | null,
      stdout: string,
    ): void => {
      appendAuditLogLine(cfg.auditLog, {
        ts: nowMs,
        host: "codex",
        event,
        sessionId,
        turnId,
        callId,
        reason,
        deliveryId,
        observationId,
        stdoutBytes: Buffer.byteLength(stdout, "utf8"),
      });
    };

    if (typeof input.stdinText !== "string") {
      audit(null, null, null, null, "invalid_input", null, null, "");
      return quietResult(null, "invalid_input");
    }
    if (Buffer.byteLength(input.stdinText, "utf8") > MAX_STDIN_BYTES) {
      audit(null, null, null, null, "stdin_too_large", null, null, "");
      return quietResult(null, "stdin_too_large");
    }

    const parsed = parseCodexHookInputObject(input.stdinText);
    if (parsed === null) {
      audit(null, null, null, null, "invalid_input", null, null, "");
      return quietResult(null, "invalid_input");
    }

    const sessionId = typeof parsed.session_id === "string" ? parsed.session_id : null;
    const turnId = typeof parsed.turn_id === "string" ? parsed.turn_id : null;
    const callId = typeof parsed.tool_use_id === "string" ? parsed.tool_use_id : null;
    const rawEvent = parsed.hook_event_name;

    const rawStorageRoot =
      cfg.storageRoot !== undefined ? cfg.storageRoot : defaultMilestoneFlowHome(effectiveEnv);
    const storageRoot = canonicalizeExistingOrParent(rawStorageRoot);
    if (storageRoot === null) {
      audit(null, sessionId, turnId, callId, "config_invalid", null, null, "");
      return quietResult(null, "config_invalid");
    }

    return withMilestoneFlowStorage(
      { root: storageRoot, forbiddenRoots: effectiveForbidden },
      () => {
        const runtimeOpts = {
          workspace: cfg.workspace,
          authenticatedPrincipal: cfg.authenticatedPrincipal,
          codexHome: cfg.codexHome,
          codexVersion: cfg.codexVersion,
          forbiddenRoots: effectiveForbidden,
          ...(cfg.contextBudgetBytes !== undefined ? { contextBudgetBytes: cfg.contextBudgetBytes } : {}),
          ...(input.transcriptRetry !== undefined ? { transcriptRetry: input.transcriptRetry } : {}),
          ...(input.now !== undefined ? { now: input.now } : {}),
        };

        if (rawEvent === "UserPromptSubmit") {
          const out = handleCodexUserPromptSubmit(parsed, runtimeOpts);
          audit("UserPromptSubmit", sessionId, turnId, null, out.reason, out.deliveryId, null, out.stdout);
          return quietResult("UserPromptSubmit", out.reason, out.deliveryId, null, out.stdout);
        }

        if (rawEvent === "PostToolUse") {
          const out = handleCodexPostToolUse(input.stdinText as string, runtimeOpts);
          audit("PostToolUse", sessionId, turnId, callId, out.reason, null, out.observationId, "");
          return quietResult("PostToolUse", out.reason, null, out.observationId, "");
        }

        audit(null, sessionId, turnId, callId, "unsupported_event", null, null, "");
        return quietResult(null, "unsupported_event");
      },
    );
  } catch {
    return quietResult(null, "internal_error");
  }
}
