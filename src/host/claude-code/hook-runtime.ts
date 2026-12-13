// Claude Code thin hook runtime: UserPromptSubmit context injection and tool observation recording.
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
import { mapClaudeToolEvent } from "./tool-event-mapper.ts";
import { assessClaudeCodeVersion } from "./version-matrix.ts";

export interface ClaudeHookRuntimeOptions {
  readonly workspace: string;
  readonly authenticatedPrincipal: string;
  readonly claudeCodeVersion: string;
  readonly contextBudgetBytes?: number;
  readonly now?: () => number;
}

export interface ClaudePromptHookResult {
  readonly stdout: string;
  readonly reason: string;
  readonly deliveryId: string | null;
}

export interface ClaudeToolHookResult {
  readonly stdout: "";
  readonly reason: string;
  readonly observationId: string | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function claudeTurnKey(sessionId: string, promptId: string): string {
  return `claude_code:${sessionId}:${promptId}`;
}

export function claudeDeliveryId(sessionId: string, promptId: string): string {
  const hex = createHash("sha256")
    .update(canonicalStringify({ host: "claude_code", sessionId, promptId }), "utf8")
    .digest("hex");
  return `dlv-mf-claude-${hex.slice(0, 32)}`;
}

export function claudeReceiptEventId(
  sessionId: string,
  promptId: string,
  callId: string,
): string {
  return `claude_code:${sessionId}:${promptId}:${callId}`;
}

export function handleClaudeUserPromptSubmit(
  parsed: Record<string, unknown>,
  opts: ClaudeHookRuntimeOptions,
): ClaudePromptHookResult {
  const ver = assessClaudeCodeVersion(opts.claudeCodeVersion);
  if (ver.status !== "supported") {
    return { stdout: "", reason: "unsupported_version", deliveryId: null };
  }

  const sessionId = parsed.session_id;
  const promptId = parsed.prompt_id;
  if (!isValidHostId(sessionId) || !isValidHostId(promptId)) {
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

  const deliveryId = claudeDeliveryId(sessionId, promptId);
  const stdout = JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: compiled.packet,
    },
  });
  return { stdout, reason: "injected", deliveryId };
}

export function handleClaudeToolEvent(
  stdinText: string,
  opts: ClaudeHookRuntimeOptions,
): ClaudeToolHookResult {
  const ver = assessClaudeCodeVersion(opts.claudeCodeVersion);
  if (ver.status !== "supported") {
    return { stdout: "", reason: "unsupported_version", observationId: null };
  }

  const mapped = mapClaudeToolEvent(stdinText, {
    workspace: opts.workspace,
    authenticatedPrincipal: opts.authenticatedPrincipal,
  });
  if (!mapped.ok) {
    return { stdout: "", reason: mapped.reason, observationId: null };
  }

  const ev = mapped.event;
  const eventId = claudeReceiptEventId(ev.sessionId, ev.promptId, ev.callId);
  const rec = recordHostCommandObservation({
    workspace: opts.workspace,
    authenticatedPrincipal: opts.authenticatedPrincipal,
    host: "claude_code",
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

export function parseClaudeHookInputObject(stdinText: unknown): Record<string, unknown> | null {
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
