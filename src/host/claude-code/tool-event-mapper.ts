// Claude Code PostToolUse / PostToolUseFailure -> ClaudeToolExecutionEvent mapper.
// Uses hook stdin fields strictly; never reads session logs.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { isAbsolute } from "node:path";
import { truncateUtf8Excerpt } from "../shared/output-excerpt.ts";
import { isPathWithinWorkspace, isValidHostId } from "../shared/trusted-paths.ts";
import { inspectWorkspaceRuntimeReadOnly } from "../shared/workspace-runtime.ts";

export interface ClaudeToolExecutionEvent {
  readonly schemaVersion: 1;
  readonly sessionId: string;
  readonly promptId: string;
  readonly callId: string;
  readonly command: string;
  readonly exitCode: number;
  readonly outputExcerpt: string;
}

export interface MapClaudeToolEventContext {
  readonly workspace: string;
  readonly authenticatedPrincipal: string;
}

export type MapClaudeToolEventResult =
  | { readonly ok: true; readonly event: ClaudeToolExecutionEvent }
  | { readonly ok: false; readonly reason: string };

const EXIT_CODE_PREFIX = "Exit code ";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseClaudeFailureError(
  errorText: unknown,
): { readonly ok: true; readonly exitCode: number; readonly output: string } | { readonly ok: false } {
  if (typeof errorText !== "string") {
    return { ok: false };
  }
  const nlIdx = errorText.indexOf("\n");
  const firstLine = nlIdx >= 0 ? errorText.slice(0, nlIdx) : errorText;
  const rest = nlIdx >= 0 ? errorText.slice(nlIdx + 1) : "";

  if (!firstLine.startsWith(EXIT_CODE_PREFIX)) {
    return { ok: false };
  }
  const digits = firstLine.slice(EXIT_CODE_PREFIX.length);
  if (digits.length < 1 || digits.length > 3) {
    return { ok: false };
  }
  if (digits.charCodeAt(0) === 0x30) {
    return { ok: false };
  }
  for (let i = 0; i < digits.length; i += 1) {
    const code = digits.charCodeAt(i);
    if (code < 0x30 || code > 0x39) {
      return { ok: false };
    }
  }
  const value = Number(digits);
  if (!Number.isInteger(value) || value < 1 || value > 255) {
    return { ok: false };
  }
  return { ok: true, exitCode: value, output: rest };
}

export function mapClaudeToolEvent(
  stdinText: string,
  ctx: MapClaudeToolEventContext,
): MapClaudeToolEventResult {
  if (typeof stdinText !== "string") {
    return { ok: false, reason: "invalid_tool_event" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdinText);
  } catch {
    return { ok: false, reason: "invalid_tool_event" };
  }
  if (
    !isPlainObject(parsed) ||
    (parsed.hook_event_name !== "PostToolUse" && parsed.hook_event_name !== "PostToolUseFailure")
  ) {
    return { ok: false, reason: "invalid_tool_event" };
  }
  const hookEventName = parsed.hook_event_name;

  if (parsed.tool_name !== "Bash") {
    return { ok: false, reason: "unsupported_tool" };
  }

  const sessionId = parsed.session_id;
  const promptId = parsed.prompt_id;
  const callId = parsed.tool_use_id;
  const toolInput = parsed.tool_input;
  if (
    !isValidHostId(sessionId) ||
    !isValidHostId(promptId) ||
    !isValidHostId(callId) ||
    !isPlainObject(toolInput) ||
    typeof toolInput.command !== "string" ||
    toolInput.command.trim().length === 0
  ) {
    return { ok: false, reason: "invalid_tool_event" };
  }
  const command = toolInput.command;

  if (toolInput.run_in_background === true) {
    return { ok: false, reason: "background_command" };
  }
  if (
    hookEventName === "PostToolUse" &&
    isPlainObject(parsed.tool_response) &&
    Object.prototype.hasOwnProperty.call(parsed.tool_response, "backgroundTaskId")
  ) {
    return { ok: false, reason: "background_command" };
  }

  const cwd = parsed.cwd;
  if (typeof cwd !== "string" || !isAbsolute(cwd) || !isPathWithinWorkspace(cwd, ctx.workspace)) {
    return { ok: false, reason: "cwd_outside_workspace" };
  }

  let exitCode: number;
  let rawOutput: string;
  if (hookEventName === "PostToolUse") {
    const resp = parsed.tool_response;
    if (!isPlainObject(resp) || typeof resp.stdout !== "string" || typeof resp.stderr !== "string") {
      return { ok: false, reason: "tool_result_unavailable" };
    }
    if (resp.interrupted !== false) {
      return { ok: false, reason: "interrupted" };
    }
    exitCode = 0;
    if (resp.stdout.length > 0 && resp.stderr.length > 0) {
      rawOutput = `${resp.stdout}\n${resp.stderr}`;
    } else if (resp.stdout.length > 0) {
      rawOutput = resp.stdout;
    } else if (resp.stderr.length > 0) {
      rawOutput = resp.stderr;
    } else {
      rawOutput = "";
    }
  } else {
    if (parsed.is_interrupt !== false) {
      return { ok: false, reason: "interrupted" };
    }
    const parsedErr = parseClaudeFailureError(parsed.error);
    if (!parsedErr.ok) {
      return { ok: false, reason: "exit_code_unavailable" };
    }
    exitCode = parsedErr.exitCode;
    rawOutput = parsedErr.output;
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
      promptId,
      callId,
      command,
      exitCode,
      outputExcerpt: truncateUtf8Excerpt(rawOutput),
    },
  };
}
