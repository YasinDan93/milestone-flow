// Cursor / Grok Build thin hook entry point, strict config loader, and zero-leak audit logger.
// Never throws; exitCode is always 0, stderr is always "". Never auto-provisions a project.
// Cross-OS native (macOS, Linux, Windows). Purely erasable TypeScript. Zero regex literals.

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
  isEqualOrWithin,
  isNonEmptyAbsolutePath,
  isPathInAnyRoot,
  isValidPrincipal,
  normalizeForbiddenRoots,
  resolveExistingPathPosixOrder,
  resolveParentAnchoredPath,
  validateAuditLogPath,
} from "../shared/trusted-paths.ts";
import {
  handleGrokBuildPromptContext,
  handleGrokBuildToolEvent,
  parseGrokBuildHookInputObject,
} from "./hook-runtime.ts";
import {
  resolveGrokBuildCanonicalEvent,
  type CanonicalGrokBuildHookEvent,
} from "./tool-event-mapper.ts";

export interface GrokBuildHookConfig {
  readonly schemaVersion: 1;
  readonly workspace: string;
  readonly authenticatedPrincipal: string;
  readonly grokBuildVersion: string;
  readonly legacyCursor?: boolean;
  readonly contextBudgetBytes?: number;
  readonly auditLog?: string;
  readonly storageRoot?: string;
}

export type LoadGrokBuildHookConfigResult =
  | { readonly ok: true; readonly config: GrokBuildHookConfig }
  | { readonly ok: false; readonly reason: "config_invalid" };

export interface GrokBuildHookEntryInput {
  readonly argv: readonly string[];
  readonly stdinText: unknown;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots?: readonly string[];
  readonly now?: () => number;
}

export type GrokBuildHookEventName = CanonicalGrokBuildHookEvent | null;

export interface GrokBuildHookEntryResult {
  readonly exitCode: 0;
  readonly stdout: string;
  readonly stderr: "";
  readonly event: GrokBuildHookEventName;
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
  "grokBuildVersion",
  "legacyCursor",
  "contextBudgetBytes",
  "auditLog",
  "storageRoot",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function quietResult(
  event: GrokBuildHookEventName,
  reason: string,
  deliveryId: string | null = null,
  observationId: string | null = null,
  stdout = "",
): GrokBuildHookEntryResult {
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

export function loadGrokBuildHookConfig(
  configPath: unknown,
  forbiddenRoots?: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
): LoadGrokBuildHookConfigResult {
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
    if (typeof parsed.grokBuildVersion !== "string" || parsed.grokBuildVersion.length === 0) {
      return { ok: false, reason: "config_invalid" };
    }

    let legacyCursor: boolean | undefined;
    if (Object.prototype.hasOwnProperty.call(parsed, "legacyCursor")) {
      if (typeof parsed.legacyCursor !== "boolean") {
        return { ok: false, reason: "config_invalid" };
      }
      legacyCursor = parsed.legacyCursor;
    }

    const effectiveForbidden = normalizeForbiddenRoots(
      forbiddenRoots !== undefined ? forbiddenRoots : defaultForbiddenRoots(env),
    );
    if (
      isEqualOrWithin(realConfig, realWorkspace) ||
      isEqualOrWithin(anchoredConfig, realWorkspace) ||
      isPathInAnyRoot(realConfig, effectiveForbidden) ||
      isPathInAnyRoot(anchoredConfig, effectiveForbidden)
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
        grokBuildVersion: parsed.grokBuildVersion,
        ...(legacyCursor !== undefined ? { legacyCursor } : {}),
        ...(contextBudgetBytes !== undefined ? { contextBudgetBytes } : {}),
        ...(auditLog !== undefined ? { auditLog } : {}),
        ...(storageRoot !== undefined ? { storageRoot } : {}),
      },
    };
  } catch {
    return { ok: false, reason: "config_invalid" };
  }
}

export function runGrokBuildHookEntry(input: GrokBuildHookEntryInput): GrokBuildHookEntryResult {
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

    const cfgRes = loadGrokBuildHookConfig(argv[1], effectiveForbidden, effectiveEnv);
    if (!cfgRes.ok) {
      return quietResult(null, "config_invalid");
    }
    const cfg = cfgRes.config;
    const nowMs = input.now !== undefined ? input.now() : Date.now();

    const audit = (
      event: GrokBuildHookEventName,
      sessionId: string | null,
      promptId: string | null,
      callId: string | null,
      reason: string,
      deliveryId: string | null,
      observationId: string | null,
      stdout: string,
    ): void => {
      appendAuditLogLine(cfg.auditLog, {
        ts: nowMs,
        host: "grokbuild",
        event,
        sessionId,
        promptId,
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

    const parsed = parseGrokBuildHookInputObject(input.stdinText);
    if (parsed === null) {
      audit(null, null, null, null, "invalid_input", null, null, "");
      return quietResult(null, "invalid_input");
    }

    const rawSession =
      parsed.sessionId ?? parsed.session_id ?? parsed.conversation_id ?? effectiveEnv.GROK_SESSION_ID;
    const sessionId = typeof rawSession === "string" ? rawSession : null;
    const rawPrompt =
      parsed.promptId ?? parsed.prompt_id ?? parsed.turnId ?? parsed.turn_id ?? parsed.generation_id ?? parsed.generationId;
    const promptId = typeof rawPrompt === "string" ? rawPrompt : null;
    const rawCall =
      parsed.toolUseId ?? parsed.tool_use_id ?? parsed.callId ?? parsed.call_id ?? parsed.generation_id ?? parsed.generationId;
    const callId = typeof rawCall === "string" ? rawCall : null;
    const canonicalEvent = resolveGrokBuildCanonicalEvent(parsed, effectiveEnv);

    const rawStorageRoot =
      cfg.storageRoot !== undefined ? cfg.storageRoot : defaultMilestoneFlowHome(effectiveEnv);
    const storageRoot = canonicalizeExistingOrParent(rawStorageRoot);
    if (storageRoot === null) {
      audit(null, sessionId, promptId, callId, "config_invalid", null, null, "");
      return quietResult(null, "config_invalid");
    }

    return withMilestoneFlowStorage(
      { root: storageRoot, forbiddenRoots: effectiveForbidden },
      () => {
        const runtimeOpts = {
          workspace: cfg.workspace,
          authenticatedPrincipal: cfg.authenticatedPrincipal,
          grokBuildVersion: cfg.grokBuildVersion,
          env: effectiveEnv,
          ...(cfg.contextBudgetBytes !== undefined ? { contextBudgetBytes: cfg.contextBudgetBytes } : {}),
          ...(input.now !== undefined ? { now: input.now } : {}),
        };

        if (
          canonicalEvent === "UserPromptSubmit" ||
          canonicalEvent === "beforeSubmitPrompt" ||
          canonicalEvent === "sessionStart" ||
          canonicalEvent === "SessionStart"
        ) {
          const out = handleGrokBuildPromptContext(canonicalEvent, parsed, runtimeOpts);
          audit(canonicalEvent, sessionId, promptId, null, out.reason, out.deliveryId, null, out.stdout);
          return quietResult(canonicalEvent, out.reason, out.deliveryId, null, out.stdout);
        }

        if (
          canonicalEvent === "PostToolUse" ||
          canonicalEvent === "PostToolUseFailure" ||
          canonicalEvent === "afterShellExecution"
        ) {
          const out = handleGrokBuildToolEvent(input.stdinText as string, runtimeOpts);
          audit(canonicalEvent, sessionId, promptId, callId, out.reason, null, out.observationId, "");
          return quietResult(canonicalEvent, out.reason, null, out.observationId, "");
        }

        audit(null, sessionId, promptId, callId, "unsupported_event", null, null, "");
        return quietResult(null, "unsupported_event");
      },
    );
  } catch {
    return quietResult(null, "internal_error");
  }
}
