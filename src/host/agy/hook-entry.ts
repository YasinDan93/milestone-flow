// AGY thin hook entry point, strict config loader, and zero-leak audit logger.
// Never throws; exitCode is always 0, stderr is always "", stdout is always valid JSON ("{}" when quiet).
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
import { handleAgyHookEvent, parseAgyHookInputObject } from "./hook-runtime.ts";

export interface AgyHookConfig {
  readonly schemaVersion: 1;
  readonly workspace: string;
  readonly authenticatedPrincipal: string;
  readonly agyVersion: string;
  readonly agyDataDir: string;
  readonly stateDir: string;
  readonly contextBudgetBytes?: number;
  readonly auditLog?: string;
  readonly storageRoot?: string;
}

export type LoadAgyHookConfigResult =
  | { readonly ok: true; readonly config: AgyHookConfig }
  | { readonly ok: false; readonly reason: "config_invalid" };

export interface AgyHookEntryInput {
  readonly argv: readonly string[];
  readonly stdinText: unknown;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots?: readonly string[];
  readonly now?: () => number;
}

export type AgyHookEventName = "PreInvocation" | "Stop" | null;

export interface AgyHookEntryResult {
  readonly exitCode: 0;
  readonly stdout: string;
  readonly stderr: "";
  readonly event: AgyHookEventName;
  readonly reason: string;
  readonly receiptReason: string;
  readonly receiptCount: number;
  readonly skipped: Readonly<Record<string, number>>;
  readonly deliveryId: string | null;
}

const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_STDIN_BYTES = 1024 * 1024;

const ALLOWED_CONFIG_KEYS = new Set<string>([
  "schemaVersion",
  "workspace",
  "authenticatedPrincipal",
  "agyVersion",
  "agyDataDir",
  "stateDir",
  "contextBudgetBytes",
  "auditLog",
  "storageRoot",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function quietResult(
  event: AgyHookEventName,
  reason: string,
  receiptReason = "none",
  receiptCount = 0,
  skipped: Readonly<Record<string, number>> = {},
  deliveryId: string | null = null,
  stdout = "{}",
): AgyHookEntryResult {
  return {
    exitCode: 0,
    stdout: stdout.length > 0 ? stdout : "{}",
    stderr: "",
    event,
    reason,
    receiptReason,
    receiptCount,
    skipped,
    deliveryId,
  };
}

function validateExternalRealDir(
  rawDir: unknown,
  realWorkspace: string,
  forbiddenRoots: readonly string[],
): string | null {
  if (!isNonEmptyAbsolutePath(rawDir)) return null;
  const inspected = inspectNonSymlinkDirPath(rawDir);
  if (inspected.status !== "directory") return null;
  const realDir = inspected.realPath;
  if (
    isEqualOrWithin(realDir, realWorkspace) ||
    isEqualOrWithin(realWorkspace, realDir) ||
    isEqualOrWithinPhysical(realDir, realWorkspace) ||
    isEqualOrWithinPhysical(realWorkspace, realDir) ||
    isPathInAnyRoot(realDir, forbiddenRoots)
  ) {
    return null;
  }
  return realDir;
}

export function loadAgyHookConfig(
  configPath: unknown,
  forbiddenRoots?: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
): LoadAgyHookConfigResult {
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
    if (typeof parsed.agyVersion !== "string" || parsed.agyVersion.length === 0) {
      return { ok: false, reason: "config_invalid" };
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

    const realAgyDataDir = validateExternalRealDir(parsed.agyDataDir, realWorkspace, effectiveForbidden);
    if (realAgyDataDir === null) {
      return { ok: false, reason: "config_invalid" };
    }
    const realStateDir = validateExternalRealDir(parsed.stateDir, realWorkspace, effectiveForbidden);
    if (realStateDir === null) {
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
        agyVersion: parsed.agyVersion,
        agyDataDir: realAgyDataDir,
        stateDir: realStateDir,
        ...(contextBudgetBytes !== undefined ? { contextBudgetBytes } : {}),
        ...(auditLog !== undefined ? { auditLog } : {}),
        ...(storageRoot !== undefined ? { storageRoot } : {}),
      },
    };
  } catch {
    return { ok: false, reason: "config_invalid" };
  }
}

export function runAgyHookEntry(input: AgyHookEntryInput): AgyHookEntryResult {
  try {
    const argv = input.argv;
    if (
      !Array.isArray(argv) ||
      argv.length !== 4 ||
      argv[0] !== "--config" ||
      argv[2] !== "--event"
    ) {
      return quietResult(null, "config_invalid");
    }

    const effectiveEnv = input.env !== undefined ? input.env : process.env;
    const effectiveForbidden =
      input.forbiddenRoots !== undefined
        ? normalizeForbiddenRoots(input.forbiddenRoots)
        : defaultForbiddenRoots(effectiveEnv);

    const cfgRes = loadAgyHookConfig(argv[1], effectiveForbidden, effectiveEnv);
    if (!cfgRes.ok) {
      return quietResult(null, "config_invalid");
    }
    const cfg = cfgRes.config;
    const nowMs = input.now !== undefined ? input.now() : Date.now();
    const rawEventArg = argv[3];

    const audit = (
      event: AgyHookEventName,
      conversationId: string | null,
      invocationNum: number | null,
      reason: string,
      receiptReason: string,
      receiptCount: number,
      skipped: Readonly<Record<string, number>>,
      deliveryId: string | null,
      stdout: string,
    ): void => {
      appendAuditLogLine(cfg.auditLog, {
        ts: nowMs,
        host: "agy",
        event,
        conversationId,
        invocationNum,
        reason,
        receiptReason,
        receiptCount,
        skipped,
        deliveryId,
        stdoutBytes: Buffer.byteLength(stdout, "utf8"),
      });
    };

    if (rawEventArg !== "PreInvocation" && rawEventArg !== "Stop") {
      audit(null, null, null, "unsupported_event", "none", 0, {}, null, "{}");
      return quietResult(null, "unsupported_event");
    }
    const eventName: "PreInvocation" | "Stop" = rawEventArg;

    if (typeof input.stdinText !== "string") {
      audit(eventName, null, null, "invalid_input", "none", 0, {}, null, "{}");
      return quietResult(eventName, "invalid_input");
    }
    if (Buffer.byteLength(input.stdinText, "utf8") > MAX_STDIN_BYTES) {
      audit(eventName, null, null, "stdin_too_large", "none", 0, {}, null, "{}");
      return quietResult(eventName, "stdin_too_large");
    }

    const parsed = parseAgyHookInputObject(input.stdinText);
    if (parsed === null) {
      audit(eventName, null, null, "invalid_input", "none", 0, {}, null, "{}");
      return quietResult(eventName, "invalid_input");
    }

    const conversationId = typeof parsed.conversationId === "string" ? parsed.conversationId : null;
    const invocationNum = typeof parsed.invocationNum === "number" ? parsed.invocationNum : null;
    const rawStorageRoot =
      cfg.storageRoot !== undefined ? cfg.storageRoot : defaultMilestoneFlowHome(effectiveEnv);
    const storageRoot = canonicalizeExistingOrParent(rawStorageRoot);
    if (storageRoot === null) {
      audit(eventName, conversationId, invocationNum, "config_invalid", "none", 0, {}, null, "{}");
      return quietResult(eventName, "config_invalid");
    }

    return withMilestoneFlowStorage(
      { root: storageRoot, forbiddenRoots: effectiveForbidden },
      () => {
        const out = handleAgyHookEvent(eventName, parsed, {
          workspace: cfg.workspace,
          authenticatedPrincipal: cfg.authenticatedPrincipal,
          agyVersion: cfg.agyVersion,
          agyDataDir: cfg.agyDataDir,
          stateDir: cfg.stateDir,
          ...(cfg.contextBudgetBytes !== undefined ? { contextBudgetBytes: cfg.contextBudgetBytes } : {}),
          ...(input.now !== undefined ? { now: input.now } : {}),
        });
        audit(
          eventName,
          conversationId,
          invocationNum,
          out.reason,
          out.receiptReason,
          out.receiptCount,
          out.skipped,
          out.deliveryId,
          out.stdout,
        );
        return quietResult(
          eventName,
          out.reason,
          out.receiptReason,
          out.receiptCount,
          out.skipped,
          out.deliveryId,
          out.stdout,
        );
      },
    );
  } catch {
    return quietResult(null, "internal_error");
  }
}
