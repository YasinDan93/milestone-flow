// AGY thin hook runtime: PreInvocation fingerprint-deduped injection, single supersede notice,
// save-state-before-inject, and deferred transcript observation with R-6a cursor advancement.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { createHash } from "node:crypto";
import { canonicalStringify } from "../../protocol/canonical-json.ts";
import { truncateUtf8Excerpt } from "../shared/output-excerpt.ts";
import {
  isNonEmptyAbsolutePath,
  isValidHostId,
  resolveExistingPathPosixOrder,
} from "../shared/trusted-paths.ts";
import {
  clampContextBudget,
  compilePipelineContextPacket,
  inspectWorkspaceRuntimeReadOnly,
  recordHostCommandObservation,
} from "../shared/workspace-runtime.ts";
import {
  loadAgyConversationState,
  packetFingerprint,
  saveAgyConversationState,
  type AgyConversationState,
} from "./conversation-state.ts";
import { readAgyTranscript, scanAgyTranscript } from "./transcript-receipts.ts";
import { assessAgyVersion } from "./version-matrix.ts";

export const MF_AGY_CONTEXT_PREFIX =
  "[milestone-flow runtime] Current active milestone delivery context for this conversation. It supersedes every earlier [milestone-flow runtime] message.";

export const MF_AGY_SUPERSEDE_NOTICE =
  "[milestone-flow runtime] No active milestone delivery context applies now. Every earlier [milestone-flow runtime] message in this conversation is superseded.";

export interface AgyHookRuntimeOptions {
  readonly workspace: string;
  readonly authenticatedPrincipal: string;
  readonly agyVersion: string;
  readonly agyDataDir: string;
  readonly stateDir: string;
  readonly contextBudgetBytes?: number;
  readonly now?: () => number;
}

export interface AgyHookRuntimeResult {
  readonly stdout: string;
  readonly reason: string;
  readonly receiptReason: string;
  readonly receiptCount: number;
  readonly skipped: Readonly<Record<string, number>>;
  readonly deliveryId: string | null;
}

const SUPERSEDE_TRIGGERS = new Set<string>([
  "no_context",
  "no_authorized_project",
  "grant_revoked",
  "principal_mismatch",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function buildProtoJsonInject(systemMessageText: string): string {
  return JSON.stringify({
    injectSteps: [
      {
        systemMessage: {
          systemMessage: systemMessageText,
        },
      },
    ],
  });
}

export function agyTurnKey(conversationId: string, initialNumSteps: number): string {
  return `agy:${conversationId}:${initialNumSteps}`;
}

export function agyDeliveryId(conversationId: string, initialNumSteps: number): string {
  const hex = createHash("sha256")
    .update(canonicalStringify({ host: "agy", conversationId, initialNumSteps }), "utf8")
    .digest("hex");
  return `dlv-mf-agy-${hex.slice(0, 32)}`;
}

export function agyReceiptEventId(conversationId: string, stepIndex: number): string {
  return `agy:${conversationId}:${stepIndex}`;
}

function validateWorkspacePaths(workspacePaths: unknown, expectedRealWorkspace: string): boolean {
  if (!Array.isArray(workspacePaths) || workspacePaths.length !== 1) {
    return false;
  }
  const single = workspacePaths[0];
  if (!isNonEmptyAbsolutePath(single)) {
    return false;
  }
  try {
    return resolveExistingPathPosixOrder(single) === expectedRealWorkspace;
  } catch {
    return false;
  }
}

interface DeferredReceiptOutcome {
  readonly nextScanFrom: number;
  readonly receiptReason: string;
  readonly receiptCount: number;
  readonly skipped: Readonly<Record<string, number>>;
}

function runDeferredTranscriptReceipts(
  parsed: Record<string, unknown>,
  conversationId: string,
  currentScanFrom: number,
  opts: AgyHookRuntimeOptions,
): DeferredReceiptOutcome {
  const readRes = readAgyTranscript(parsed.transcriptPath, opts.agyDataDir, conversationId);
  if (!readRes.ok) {
    // R-2 failure: never advance cursor.
    return {
      nextScanFrom: currentScanFrom,
      receiptReason: readRes.reason,
      receiptCount: 0,
      skipped: {},
    };
  }

  const scan = scanAgyTranscript(readRes.rows, currentScanFrom);
  // R-3 & R-6a: once R-2 passes, ALWAYS advance scanFrom regardless of authorization status!
  const nextScanFrom = Math.max(currentScanFrom, scan.maxStepIndex + 1);

  const inspected = inspectWorkspaceRuntimeReadOnly(opts.workspace, opts.authenticatedPrincipal);
  if (inspected.authorization !== "ok") {
    const authReason =
      inspected.authorization === "blank"
        ? "no_authorized_project"
        : inspected.authorization === "revoked"
          ? "grant_revoked"
          : inspected.authorization === "principal_mismatch"
            ? "principal_mismatch"
            : "unavailable";
    return {
      nextScanFrom,
      receiptReason: authReason,
      receiptCount: 0,
      skipped: scan.skipped,
    };
  }

  if (scan.candidates.length === 0) {
    return {
      nextScanFrom,
      receiptReason: "no_candidates",
      receiptCount: 0,
      skipped: scan.skipped,
    };
  }

  let recordedCount = 0;
  const mergedSkipped: Record<string, number> = { ...scan.skipped };
  const bump = (k: string): void => {
    mergedSkipped[k] = (mergedSkipped[k] ?? 0) + 1;
  };

  for (let i = 0; i < scan.candidates.length; i += 1) {
    const cand = scan.candidates[i]!;
    const eventId = agyReceiptEventId(conversationId, cand.stepIndex);
    const rec = recordHostCommandObservation({
      workspace: opts.workspace,
      authenticatedPrincipal: opts.authenticatedPrincipal,
      host: "agy",
      eventId,
      command: cand.command,
      exitCode: cand.exitCode,
      outputExcerpt: truncateUtf8Excerpt(cand.output),
      ...(opts.now !== undefined ? { nowMs: opts.now() } : {}),
    });
    if (rec.status === "recorded") {
      recordedCount += 1;
    } else if (rec.status === "already_recorded") {
      bump("already_recorded");
    } else {
      bump(rec.status);
    }
  }

  return {
    nextScanFrom,
    receiptReason: recordedCount > 0 ? "recorded" : "no_new_observations",
    receiptCount: recordedCount,
    skipped: mergedSkipped,
  };
}

export function handleAgyHookEvent(
  eventName: "PreInvocation" | "Stop",
  parsed: Record<string, unknown>,
  opts: AgyHookRuntimeOptions,
): AgyHookRuntimeResult {
  const quiet = (
    reason: string,
    receiptReason = "none",
    receiptCount = 0,
    skipped: Readonly<Record<string, number>> = {},
  ): AgyHookRuntimeResult => ({
    stdout: "{}",
    reason,
    receiptReason,
    receiptCount,
    skipped,
    deliveryId: null,
  });

  // W-1 common checks
  const ver = assessAgyVersion(opts.agyVersion);
  if (ver.status !== "supported") {
    return quiet("unsupported_version");
  }

  const conversationId = parsed.conversationId;
  if (!isValidHostId(conversationId)) {
    return quiet("invalid_input");
  }

  let expectedRealWorkspace: string;
  try {
    expectedRealWorkspace = resolveExistingPathPosixOrder(opts.workspace);
  } catch {
    return quiet("workspace_mismatch");
  }

  if (!validateWorkspacePaths(parsed.workspacePaths, expectedRealWorkspace)) {
    return quiet("workspace_mismatch");
  }

  const loadedState = loadAgyConversationState(opts.stateDir, conversationId);
  if (loadedState.status === "invalid") {
    return quiet("state_invalid");
  }

  // Stop event: deferred receipts only, stdout always "{}".
  if (eventName === "Stop") {
    if (loadedState.status === "missing") {
      return quiet("no_cursor", "no_cursor");
    }
    const prior = loadedState.state;
    const rec = runDeferredTranscriptReceipts(parsed, conversationId, prior.scanFrom, opts);
    if (rec.nextScanFrom !== prior.scanFrom) {
      const saved = saveAgyConversationState(opts.stateDir, {
        schemaVersion: 1,
        conversationId,
        lastFingerprint: prior.lastFingerprint,
        scanFrom: rec.nextScanFrom,
      });
      if (!saved.ok) {
        return quiet("state_write_failed", rec.receiptReason, rec.receiptCount, rec.skipped);
      }
    }
    return quiet("stop_processed", rec.receiptReason, rec.receiptCount, rec.skipped);
  }

  // PreInvocation: W-2 checks
  const invocationNum = parsed.invocationNum;
  const initialNumSteps = parsed.initialNumSteps;
  const lastUserInput = parsed.lastUserInput;
  if (
    !isNonNegativeInt(invocationNum) ||
    !isNonNegativeInt(initialNumSteps) ||
    typeof lastUserInput !== "string"
  ) {
    return quiet("invalid_input");
  }

  // R-1: First appearance initializes cursor at initialNumSteps (never scans prior history).
  let currentState: AgyConversationState;
  let receiptOutcome: DeferredReceiptOutcome;
  if (loadedState.status === "missing") {
    currentState = {
      schemaVersion: 1,
      conversationId,
      lastFingerprint: null,
      scanFrom: initialNumSteps,
    };
    receiptOutcome = {
      nextScanFrom: initialNumSteps,
      receiptReason: "cursor_initialized",
      receiptCount: 0,
      skipped: {},
    };
  } else {
    currentState = loadedState.state;
    receiptOutcome = runDeferredTranscriptReceipts(
      parsed,
      conversationId,
      currentState.scanFrom,
      opts,
    );
  }

  const nextScanFrom = receiptOutcome.nextScanFrom;

  // W-3: Only inject when invocationNum === 0; otherwise persist cursor and stay quiet.
  if (invocationNum !== 0) {
    const saved = saveAgyConversationState(opts.stateDir, {
      schemaVersion: 1,
      conversationId,
      lastFingerprint: currentState.lastFingerprint,
      scanFrom: nextScanFrom,
    });
    if (!saved.ok) {
      return quiet("state_write_failed", receiptOutcome.receiptReason, receiptOutcome.receiptCount, receiptOutcome.skipped);
    }
    return quiet("not_turn_start", receiptOutcome.receiptReason, receiptOutcome.receiptCount, receiptOutcome.skipped);
  }

  // W-4 & W-5: Compute packet budget after prefix + newline.
  const totalBudget = clampContextBudget(opts.contextBudgetBytes);
  const prefixBytes = Buffer.byteLength(MF_AGY_CONTEXT_PREFIX, "utf8") + 1;
  const packetBudget = Math.max(0, totalBudget - prefixBytes);
  const compiled = compilePipelineContextPacket(
    opts.workspace,
    opts.authenticatedPrincipal,
    packetBudget,
  );

  // W-7: Single supersede notice if prior lastFingerprint was an active packet hash ("sha256:...").
  if (compiled.status !== "ok") {
    const hadActiveInjection =
      typeof currentState.lastFingerprint === "string" &&
      currentState.lastFingerprint.startsWith("sha256:");

    if (hadActiveInjection && SUPERSEDE_TRIGGERS.has(compiled.status)) {
      const supersedeText = MF_AGY_SUPERSEDE_NOTICE;
      if (Buffer.byteLength(supersedeText, "utf8") <= totalBudget) {
        const saved = saveAgyConversationState(opts.stateDir, {
          schemaVersion: 1,
          conversationId,
          lastFingerprint: "none",
          scanFrom: nextScanFrom,
        });
        if (!saved.ok) {
          return quiet("state_write_failed", receiptOutcome.receiptReason, receiptOutcome.receiptCount, receiptOutcome.skipped);
        }
        return {
          stdout: buildProtoJsonInject(supersedeText),
          reason: `superseded_notice:${compiled.status}`,
          receiptReason: receiptOutcome.receiptReason,
          receiptCount: receiptOutcome.receiptCount,
          skipped: receiptOutcome.skipped,
          deliveryId: agyDeliveryId(conversationId, initialNumSteps),
        };
      }
    }

    // Still save updated cursor (including R-6a cursor advancement or first-time initialization!).
    const saved = saveAgyConversationState(opts.stateDir, {
      schemaVersion: 1,
      conversationId,
      lastFingerprint: currentState.lastFingerprint,
      scanFrom: nextScanFrom,
    });
    if (!saved.ok) {
      return quiet("state_write_failed", receiptOutcome.receiptReason, receiptOutcome.receiptCount, receiptOutcome.skipped);
    }
    return quiet(compiled.status, receiptOutcome.receiptReason, receiptOutcome.receiptCount, receiptOutcome.skipped);
  }

  const fullInjectedText = `${MF_AGY_CONTEXT_PREFIX}\n${compiled.packet}`;
  if (Buffer.byteLength(fullInjectedText, "utf8") > totalBudget) {
    const saved = saveAgyConversationState(opts.stateDir, {
      schemaVersion: 1,
      conversationId,
      lastFingerprint: currentState.lastFingerprint,
      scanFrom: nextScanFrom,
    });
    if (!saved.ok) {
      return quiet("state_write_failed", receiptOutcome.receiptReason, receiptOutcome.receiptCount, receiptOutcome.skipped);
    }
    return quiet("context_budget_exceeded", receiptOutcome.receiptReason, receiptOutcome.receiptCount, receiptOutcome.skipped);
  }

  // W-6: Per-conversation fingerprint dedup.
  const fp = packetFingerprint(compiled.packet);
  if (currentState.lastFingerprint === fp) {
    const saved = saveAgyConversationState(opts.stateDir, {
      schemaVersion: 1,
      conversationId,
      lastFingerprint: fp,
      scanFrom: nextScanFrom,
    });
    if (!saved.ok) {
      return quiet("state_write_failed", receiptOutcome.receiptReason, receiptOutcome.receiptCount, receiptOutcome.skipped);
    }
    return quiet("unchanged_context", receiptOutcome.receiptReason, receiptOutcome.receiptCount, receiptOutcome.skipped);
  }

  // W-9: Persist state BEFORE emitting injectSteps!
  const saved = saveAgyConversationState(opts.stateDir, {
    schemaVersion: 1,
    conversationId,
    lastFingerprint: fp,
    scanFrom: nextScanFrom,
  });
  if (!saved.ok) {
    return quiet("state_write_failed", receiptOutcome.receiptReason, receiptOutcome.receiptCount, receiptOutcome.skipped);
  }

  return {
    stdout: buildProtoJsonInject(fullInjectedText),
    reason: "injected",
    receiptReason: receiptOutcome.receiptReason,
    receiptCount: receiptOutcome.receiptCount,
    skipped: receiptOutcome.skipped,
    deliveryId: agyDeliveryId(conversationId, initialNumSteps),
  };
}

export function parseAgyHookInputObject(stdinText: unknown): Record<string, unknown> | null {
  if (typeof stdinText !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(stdinText);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
