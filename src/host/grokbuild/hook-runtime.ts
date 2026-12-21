// Cursor / Grok Build thin hook runtime: context injection and shell observation recording.
// Normalizes both Grok Build PascalCase and Cursor camelCase hook events.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { createHash } from "node:crypto";
import { canonicalStringify } from "../../protocol/canonical-json.ts";
import { isValidHostId } from "../shared/trusted-paths.ts";
import {
  clampContextBudget,
  compilePipelineContextPacket,
  recordHostCommandObservation,
} from "../shared/workspace-runtime.ts";
import { mapGrokBuildToolEvent, validateGrokBuildWorkspace } from "./tool-event-mapper.ts";
import { assessGrokBuildVersion } from "./version-matrix.ts";

export interface GrokBuildHookRuntimeOptions {
  readonly workspace: string;
  readonly authenticatedPrincipal: string;
  readonly grokBuildVersion: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly contextBudgetBytes?: number;
  readonly now?: () => number;
}

export type GrokBuildContextEventName =
  | "UserPromptSubmit"
  | "beforeSubmitPrompt"
  | "sessionStart"
  | "SessionStart";

export interface GrokBuildContextHookResult {
  readonly stdout: string;
  readonly reason: string;
  readonly deliveryId: string | null;
}

export interface GrokBuildToolHookResult {
  readonly stdout: "";
  readonly reason: string;
  readonly observationId: string | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstDefined(values: readonly unknown[]): unknown {
  for (let i = 0; i < values.length; i += 1) {
    if (values[i] !== undefined && values[i] !== null) {
      return values[i];
    }
  }
  return undefined;
}

export function grokBuildDeliveryId(sessionId: string, promptId: string): string {
  const hex = createHash("sha256")
    .update(canonicalStringify({ host: "grokbuild", sessionId, promptId }), "utf8")
    .digest("hex");
  return `dlv-mf-grokbuild-${hex.slice(0, 32)}`;
}

export function grokBuildReceiptEventId(
  sessionId: string,
  promptId: string,
  callId: string,
): string {
  return `grokbuild:${sessionId}:${promptId}:${callId}`;
}

export function handleGrokBuildPromptContext(
  eventName: GrokBuildContextEventName,
  parsed: Record<string, unknown>,
  opts: GrokBuildHookRuntimeOptions,
): GrokBuildContextHookResult {
  const ver = assessGrokBuildVersion(opts.grokBuildVersion);
  if (ver.status !== "supported") {
    return { stdout: "", reason: "unsupported_version", deliveryId: null };
  }

  const sessionId = firstDefined([
    parsed.sessionId,
    parsed.session_id,
    parsed.conversation_id,
    opts.env?.GROK_SESSION_ID,
  ]);
  if (!isValidHostId(sessionId)) {
    return { stdout: "", reason: "invalid_host_id", deliveryId: null };
  }

  const rawPromptId = firstDefined([
    parsed.promptId,
    parsed.prompt_id,
    parsed.turnId,
    parsed.turn_id,
    parsed.generation_id,
    parsed.generationId,
  ]);
  let promptId =
    eventName === "sessionStart" || eventName === "SessionStart" ? "session-start" : "prompt";
  if (rawPromptId !== undefined) {
    if (!isValidHostId(rawPromptId)) {
      return { stdout: "", reason: "invalid_host_id", deliveryId: null };
    }
    promptId = rawPromptId;
  }

  if (
    (eventName === "UserPromptSubmit" || eventName === "beforeSubmitPrompt") &&
    parsed.prompt !== undefined &&
    typeof parsed.prompt !== "string"
  ) {
    return { stdout: "", reason: "invalid_input", deliveryId: null };
  }

  if (!validateGrokBuildWorkspace(parsed, opts.workspace, opts.env)) {
    return { stdout: "", reason: "cwd_outside_workspace", deliveryId: null };
  }

  // Only legacy Cursor `sessionStart` genuinely delivers `additional_context` on stdout.
  // Grok Build discards stdout/additionalContext on allowing UserPromptSubmit & SessionStart hooks,
  // and Cursor beforeSubmitPrompt does not officially support additional_context.
  if (eventName !== "sessionStart") {
    return { stdout: "", reason: "context_injection_unsupported_by_host", deliveryId: null };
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

  const deliveryId = grokBuildDeliveryId(sessionId, promptId);
  const stdout = JSON.stringify({
    additional_context: compiled.packet,
  });
  return { stdout, reason: "injected", deliveryId };
}

export function handleGrokBuildToolEvent(
  stdinText: string,
  opts: GrokBuildHookRuntimeOptions,
): GrokBuildToolHookResult {
  const ver = assessGrokBuildVersion(opts.grokBuildVersion);
  if (ver.status !== "supported") {
    return { stdout: "", reason: "unsupported_version", observationId: null };
  }

  const mapped = mapGrokBuildToolEvent(stdinText, {
    workspace: opts.workspace,
    authenticatedPrincipal: opts.authenticatedPrincipal,
    ...(opts.env !== undefined ? { env: opts.env } : {}),
  });
  if (!mapped.ok) {
    return { stdout: "", reason: mapped.reason, observationId: null };
  }

  const ev = mapped.event;
  const eventId = grokBuildReceiptEventId(ev.sessionId, ev.promptId, ev.callId);
  const rec = recordHostCommandObservation({
    workspace: opts.workspace,
    authenticatedPrincipal: opts.authenticatedPrincipal,
    host: "grokbuild",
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

export function parseGrokBuildHookInputObject(stdinText: unknown): Record<string, unknown> | null {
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
