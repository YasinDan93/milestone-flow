// Codex CLI thin hook runtime: UserPromptSubmit context injection and PostToolUse observation recording.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { canonicalStringify } from "../../protocol/canonical-json.ts";
import { isPathWithinWorkspace, isValidHostId } from "../shared/trusted-paths.ts";
import {
  clampContextBudget,
  compilePipelineContextPacket,
  recordHostCommandObservation,
} from "../shared/workspace-runtime.ts";
import { mapCodexPostToolUse, type TranscriptRetryOptions } from "./tool-event-mapper.ts";
import { assessCodexVersion } from "./version-matrix.ts";

export interface CodexHookRuntimeOptions {
  readonly workspace: string;
  readonly authenticatedPrincipal: string;
  readonly codexHome: string;
  readonly codexVersion: string;
  readonly forbiddenRoots: readonly string[];
  readonly contextBudgetBytes?: number;
  readonly transcriptRetry?: TranscriptRetryOptions;
  readonly now?: () => number;
}

export interface CodexPromptHookResult {
  readonly stdout: string;
  readonly reason: string;
  readonly deliveryId: string | null;
}

export interface CodexToolHookResult {
  readonly stdout: "";
  readonly reason: string;
  readonly observationId: string | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function codexTurnKey(sessionId: string, turnId: string): string {
  return `codex:${sessionId}:${turnId}`;
}

export function codexDeliveryId(sessionId: string, turnId: string): string {
  const hex = createHash("sha256")
    .update(canonicalStringify({ host: "codex", sessionId, turnId }), "utf8")
    .digest("hex");
  return `dlv-mf-codex-${hex.slice(0, 32)}`;
}

export function codexReceiptEventId(
  sessionId: string,
  turnId: string,
  callId: string,
): string {
  return `codex:${sessionId}:${turnId}:${callId}`;
}

export function handleCodexUserPromptSubmit(
  parsed: Record<string, unknown>,
  opts: CodexHookRuntimeOptions,
): CodexPromptHookResult {
  const ver = assessCodexVersion(opts.codexVersion);
  if (ver.status !== "supported") {
    return { stdout: "", reason: "unsupported_version", deliveryId: null };
  }

  const sessionId = parsed.session_id;
  const turnId = parsed.turn_id;
  if (!isValidHostId(sessionId) || !isValidHostId(turnId)) {
    return { stdout: "", reason: "invalid_host_id", deliveryId: null };
  }

  if (typeof parsed.prompt !== "string") {
    return { stdout: "", reason: "invalid_input", deliveryId: null };
  }

  const cwd = parsed.cwd;
  if (typeof cwd !== "string" || !isAbsolute(cwd) || !isPathWithinWorkspace(cwd, opts.workspace)) {
    return { stdout: "", reason: "cwd_outside_workspace", deliveryId: null };
  }

  const budget = clampContextBudget(opts.contextBudgetBytes);
  const compiled = compilePipelineContextPacket(
    opts.workspace,
    opts.authenticatedPrincipal,
    budget,
  );
  if (compiled.status !== "ok") {
    return { stdout: "", reason: compiled.status, deliveryId: null };
  }

  const deliveryId = codexDeliveryId(sessionId, turnId);
  const stdout = JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: compiled.packet,
    },
  });
  return { stdout, reason: "injected", deliveryId };
}

export function handleCodexPostToolUse(
  stdinText: string,
  opts: CodexHookRuntimeOptions,
): CodexToolHookResult {
  const ver = assessCodexVersion(opts.codexVersion);
  if (ver.status !== "supported") {
    return { stdout: "", reason: "unsupported_version", observationId: null };
  }

  const mapped = mapCodexPostToolUse(stdinText, {
    workspace: opts.workspace,
    authenticatedPrincipal: opts.authenticatedPrincipal,
    codexHome: opts.codexHome,
    forbiddenRoots: opts.forbiddenRoots,
    ...(opts.transcriptRetry !== undefined ? { transcriptRetry: opts.transcriptRetry } : {}),
  });
  if (!mapped.ok) {
    return { stdout: "", reason: mapped.reason, observationId: null };
  }

  const ev = mapped.event;
  const eventId = codexReceiptEventId(ev.sessionId, ev.turnId, ev.callId);
  const rec = recordHostCommandObservation({
    workspace: opts.workspace,
    authenticatedPrincipal: opts.authenticatedPrincipal,
    host: "codex",
    eventId,
    command: ev.command,
    exitCode: ev.exitCode,
    outputExcerpt: ev.outputExcerpt,
    ...(opts.now !== undefined ? { nowMs: opts.now() } : {}),
  });

  if (rec.status === "recorded") {
    return { stdout: "", reason: "recorded", observationId: rec.observationId };
  }
  if (rec.status === "already_recorded") {
    return { stdout: "", reason: "already_recorded", observationId: rec.observationId };
  }
  return { stdout: "", reason: rec.status, observationId: null };
}

export function parseCodexHookInputObject(stdinText: unknown): Record<string, unknown> | null {
  if (typeof stdinText !== "string") {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(stdinText);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
