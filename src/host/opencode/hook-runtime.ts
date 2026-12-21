// OpenCode thin hook runtime: system context injection and tool.execute.after observation recording.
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
import { mapOpenCodeToolEvent } from "./tool-event-mapper.ts";
import { assessOpenCodeVersion } from "./version-matrix.ts";

export interface OpenCodeHookRuntimeOptions {
  readonly workspace: string;
  readonly authenticatedPrincipal: string;
  readonly opencodeVersion: string;
  readonly contextBudgetBytes?: number;
  readonly now?: () => number;
}

export interface OpenCodeContextHookResult {
  readonly stdout: string;
  readonly reason: string;
  readonly deliveryId: string | null;
}

export interface OpenCodeToolHookResult {
  readonly stdout: "";
  readonly reason: string;
  readonly observationId: string | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function opencodeDeliveryId(sessionId: string, turnKey: string): string {
  const hex = createHash("sha256")
    .update(canonicalStringify({ host: "opencode", sessionId, turnKey }), "utf8")
    .digest("hex");
  return `dlv-mf-opencode-${hex.slice(0, 32)}`;
}

export function opencodeReceiptEventId(sessionId: string, callId: string): string {
  return `opencode:${sessionId}:${callId}`;
}

export function handleOpenCodeSystemTransform(
  parsed: Record<string, unknown>,
  opts: OpenCodeHookRuntimeOptions,
): OpenCodeContextHookResult {
  const ver = assessOpenCodeVersion(opts.opencodeVersion);
  if (ver.status !== "supported") {
    return { stdout: "", reason: "unsupported_version", deliveryId: null };
  }

  const sessionId = parsed.sessionID ?? parsed.session_id;
  if (!isValidHostId(sessionId)) {
    return { stdout: "", reason: "invalid_host_id", deliveryId: null };
  }

  const rawTurnId = parsed.messageID ?? parsed.turnId ?? parsed.turn_id;
  let turnKey = "system";
  if (rawTurnId !== undefined && rawTurnId !== null) {
    if (!isValidHostId(rawTurnId)) {
      return { stdout: "", reason: "invalid_host_id", deliveryId: null };
    }
    turnKey = rawTurnId;
  }

  const cwd = parsed.cwd !== undefined ? parsed.cwd : parsed.directory;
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

  const deliveryId = opencodeDeliveryId(sessionId, turnKey);
  const stdout = JSON.stringify({
    additionalContext: compiled.packet,
  });
  return { stdout, reason: "injected", deliveryId };
}

export function handleOpenCodeToolAfter(
  stdinText: string,
  opts: OpenCodeHookRuntimeOptions,
): OpenCodeToolHookResult {
  const ver = assessOpenCodeVersion(opts.opencodeVersion);
  if (ver.status !== "supported") {
    return { stdout: "", reason: "unsupported_version", observationId: null };
  }

  const mapped = mapOpenCodeToolEvent(stdinText, {
    workspace: opts.workspace,
    authenticatedPrincipal: opts.authenticatedPrincipal,
  });
  if (!mapped.ok) {
    return { stdout: "", reason: mapped.reason, observationId: null };
  }

  const ev = mapped.event;
  const eventId = opencodeReceiptEventId(ev.sessionId, ev.callId);
  const rec = recordHostCommandObservation({
    workspace: opts.workspace,
    authenticatedPrincipal: opts.authenticatedPrincipal,
    host: "opencode",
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

export function parseOpenCodeHookInputObject(stdinText: unknown): Record<string, unknown> | null {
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
