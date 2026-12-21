// OpenCode tool.execute.after -> OpenCodeToolExecutionEvent mapper.
// Uses hook stdin fields strictly; never reads session logs. Fail-closed on missing exit code.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { isAbsolute, resolve as resolvePath } from "node:path";
import { truncateUtf8Excerpt } from "../shared/output-excerpt.ts";
import { isPathWithinWorkspace, isValidHostId } from "../shared/trusted-paths.ts";
import { inspectWorkspaceRuntimeReadOnly } from "../shared/workspace-runtime.ts";

export interface OpenCodeToolExecutionEvent {
  readonly schemaVersion: 1;
  readonly sessionId: string;
  readonly callId: string;
  readonly command: string;
  readonly exitCode: number;
  readonly outputExcerpt: string;
}

export interface MapOpenCodeToolEventContext {
  readonly workspace: string;
  readonly authenticatedPrincipal: string;
}

export type MapOpenCodeToolEventResult =
  | { readonly ok: true; readonly event: OpenCodeToolExecutionEvent }
  | { readonly ok: false; readonly reason: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSupportedShellToolName(raw: unknown): boolean {
  if (typeof raw !== "string") {
    return false;
  }
  const lower = raw.trim().toLowerCase();
  return lower === "bash" || lower === "shell";
}

function extractStrictExitCode(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 255) {
    return null;
  }
  return value;
}

export function mapOpenCodeToolEvent(
  stdinText: string,
  ctx: MapOpenCodeToolEventContext,
): MapOpenCodeToolEventResult {
  if (typeof stdinText !== "string") {
    return { ok: false, reason: "invalid_tool_event" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdinText);
  } catch {
    return { ok: false, reason: "invalid_tool_event" };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, reason: "invalid_tool_event" };
  }
  const eventName = parsed.event ?? parsed.hook_event_name;
  if (eventName !== "tool.execute.after") {
    return { ok: false, reason: "invalid_tool_event" };
  }

  if (!isSupportedShellToolName(parsed.tool)) {
    return { ok: false, reason: "unsupported_tool" };
  }

  const sessionId = parsed.sessionID ?? parsed.session_id;
  const callId = parsed.callID ?? parsed.call_id;
  const args = parsed.args;
  if (
    !isValidHostId(sessionId) ||
    !isValidHostId(callId) ||
    !isPlainObject(args) ||
    typeof args.command !== "string" ||
    args.command.trim().length === 0
  ) {
    return { ok: false, reason: "invalid_tool_event" };
  }
  const command = args.command;

  const metadata = isPlainObject(parsed.metadata) ? parsed.metadata : null;
  if (
    args.run_in_background === true ||
    args.background === true ||
    (metadata !== null &&
      (metadata.background === true || Object.prototype.hasOwnProperty.call(metadata, "backgroundTaskId")))
  ) {
    return { ok: false, reason: "background_command" };
  }
  if (
    parsed.interrupted === true ||
    parsed.timedOut === true ||
    parsed.timeout === true ||
    parsed.aborted === true ||
    (metadata !== null &&
      (metadata.interrupted === true ||
        metadata.timedOut === true ||
        metadata.timeout === true ||
        metadata.aborted === true))
  ) {
    return { ok: false, reason: "interrupted" };
  }

  const cwd = parsed.cwd !== undefined ? parsed.cwd : parsed.directory;
  if (typeof cwd !== "string" || !isAbsolute(cwd) || !isPathWithinWorkspace(cwd, ctx.workspace)) {
    return { ok: false, reason: "cwd_outside_workspace" };
  }
  if (args.workdir !== undefined) {
    if (typeof args.workdir !== "string" || args.workdir.trim().length === 0) {
      return { ok: false, reason: "cwd_outside_workspace" };
    }
    const effectiveWorkdir = isAbsolute(args.workdir) ? args.workdir : resolvePath(cwd, args.workdir);
    if (!isPathWithinWorkspace(effectiveWorkdir, ctx.workspace)) {
      return { ok: false, reason: "cwd_outside_workspace" };
    }
  }

  const exitCandidates: readonly unknown[] = [
    metadata?.exit,
    metadata?.exitCode,
    metadata?.exit_code,
    parsed.exit,
    parsed.exitCode,
    parsed.exit_code,
  ];
  let exitCode: number | null = null;
  for (let i = 0; i < exitCandidates.length; i += 1) {
    const rawCandidate = exitCandidates[i];
    if (rawCandidate === undefined || rawCandidate === null) {
      continue;
    }
    const candidate = extractStrictExitCode(rawCandidate);
    if (candidate === null) {
      return { ok: false, reason: "exit_code_unavailable" };
    }
    if (exitCode !== null && exitCode !== candidate) {
      return { ok: false, reason: "exit_code_unavailable" };
    }
    exitCode = candidate;
  }
  if (exitCode === null) {
    return { ok: false, reason: "exit_code_unavailable" };
  }

  let rawOutput = "";
  if (typeof parsed.output === "string") {
    rawOutput = parsed.output;
  } else if (metadata !== null && typeof metadata.output === "string") {
    rawOutput = metadata.output;
  }

  const inspected = inspectWorkspaceRuntimeReadOnly(ctx.workspace, ctx.authenticatedPrincipal);
  if (inspected.authorization === "blank") {
    return { ok: false, reason: "no_authorized_project" };
  }
  if (inspected.authorization === "revoked") {
    return { ok: false, reason: "grant_revoked" };
  }
  if (inspected.authorization === "principal_mismatch") {
    return { ok: false, reason: "principal_mismatch" };
  }
  if (inspected.authorization === "unavailable") {
    return { ok: false, reason: "unavailable" };
  }

  return {
    ok: true,
    event: {
      schemaVersion: 1,
      sessionId,
      callId,
      command,
      exitCode,
      outputExcerpt: truncateUtf8Excerpt(rawOutput),
    },
  };
}
