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
  const callId = parsed.callID ?? parsed.call_id ?? parsed.id;
  const args = isPlainObject(parsed.args)
    ? parsed.args
    : isPlainObject(parsed.input)
      ? parsed.input
      : null;
  if (
    !isValidHostId(sessionId) ||
    !isValidHostId(callId) ||
    args === null ||
    typeof args.command !== "string" ||
    args.command.trim().length === 0
  ) {
    return { ok: false, reason: "invalid_tool_event" };
  }
  const command = args.command;

  const resultObj = isPlainObject(parsed.result) ? parsed.result : null;
  const parsedOutputObj = isPlainObject(parsed.output) ? parsed.output : null;
  const resultOutputObj =
    resultObj !== null && isPlainObject(resultObj.output) ? resultObj.output : null;
  const parsedMetadata = isPlainObject(parsed.metadata) ? parsed.metadata : null;
  const resultMetadata =
    resultObj !== null && isPlainObject(resultObj.metadata) ? resultObj.metadata : null;

  const layers: ReadonlyArray<Record<string, unknown> | null> = [
    parsed,
    resultObj,
    parsedOutputObj,
    resultOutputObj,
    parsedMetadata,
    resultMetadata,
  ];

  const hasBackgroundFields = (obj: Record<string, unknown> | null): boolean =>
    obj !== null &&
    (obj.background === true ||
      Object.prototype.hasOwnProperty.call(obj, "backgroundTaskId") ||
      (Object.prototype.hasOwnProperty.call(obj, "shellID") &&
        obj.shellID !== undefined &&
        obj.shellID !== null &&
        obj.shellID !== ""));

  if (
    args.run_in_background === true ||
    args.background === true ||
    layers.some((layer) => hasBackgroundFields(layer))
  ) {
    return { ok: false, reason: "background_command" };
  }

  const hasInterruptionFields = (obj: Record<string, unknown> | null): boolean =>
    obj !== null &&
    (obj.interrupted === true ||
      obj.timedOut === true ||
      obj.timeout === true ||
      obj.aborted === true ||
      (obj.signal !== undefined && obj.signal !== null && obj.signal !== "") ||
      (obj.killed !== undefined && obj.killed !== null && obj.killed !== false && obj.killed !== "") ||
      (typeof obj.status === "string" &&
        (obj.status.toLowerCase() === "timeout" ||
          obj.status.toLowerCase() === "aborted" ||
          obj.status.toLowerCase() === "cancelled")));
  if (layers.some((layer) => hasInterruptionFields(layer))) {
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

  // OpenCode 2.x tool.hook("execute.after") sets status === "error" when tool execution failed/aborted
  // rather than returning a normal shell exit code. Always fail closed on any layer.
  if (layers.some((layer) => layer !== null && typeof layer.status === "string" && layer.status.toLowerCase() === "error")) {
    return { ok: false, reason: "exit_code_unavailable" };
  }

  // Explicit null exit code on ANY layer (output/result/metadata/top-level) fails closed, even if
  // another layer carries a numeric exit code.
  const hasExplicitNullExitCode = (obj: Record<string, unknown> | null): boolean =>
    obj !== null &&
    ((Object.prototype.hasOwnProperty.call(obj, "exitCode") && obj.exitCode === null) ||
      (Object.prototype.hasOwnProperty.call(obj, "exit_code") && obj.exit_code === null) ||
      (Object.prototype.hasOwnProperty.call(obj, "exit") && obj.exit === null));
  if (layers.some((layer) => hasExplicitNullExitCode(layer))) {
    return { ok: false, reason: "exit_code_unavailable" };
  }

  const exitCandidates: unknown[] = [];
  for (let i = 0; i < layers.length; i += 1) {
    const layer = layers[i];
    if (layer === null || layer === undefined) continue;
    exitCandidates.push(layer.exit, layer.exitCode, layer.exit_code);
  }
  let exitCode: number | null = null;
  for (let i = 0; i < exitCandidates.length; i += 1) {
    const rawCandidate = exitCandidates[i];
    if (rawCandidate === undefined) {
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

  const textCandidates: readonly unknown[] = [
    parsed.output,
    resultOutputObj?.output,
    parsedOutputObj?.output,
    resultObj?.output,
    parsedMetadata?.output,
    resultMetadata?.output,
  ];
  let rawOutput: string | null = null;
  for (let i = 0; i < textCandidates.length; i += 1) {
    const cand = textCandidates[i];
    if (typeof cand === "string") {
      if (cand.length > 0) {
        rawOutput = cand;
        break;
      }
      if (rawOutput === null) {
        rawOutput = cand;
      }
    }
  }
  if ((rawOutput === null || rawOutput.length === 0) && resultObj !== null && Array.isArray(resultObj.content)) {
    const parts: string[] = [];
    for (let i = 0; i < resultObj.content.length; i += 1) {
      const item = resultObj.content[i];
      if (isPlainObject(item) && typeof item.text === "string" && item.text.length > 0) {
        parts.push(item.text);
      }
    }
    if (parts.length > 0) {
      rawOutput = parts.join("\n");
    }
  }
  const finalRawOutput = rawOutput ?? "";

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
      outputExcerpt: truncateUtf8Excerpt(finalRawOutput),
    },
  };
}
