// Cursor / Grok Build tool execution mapper.
// Normalizes Grok Build snake_case (post_tool_use / post_tool_use_failure), PascalCase
// (PostToolUse / PostToolUseFailure), and legacy Cursor camelCase (afterShellExecution / postToolUse).
// Strictly fail-closed on missing/non-integer exit code (never fabricates exit 0).
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { isAbsolute, resolve as resolvePath } from "node:path";
import { truncateUtf8Excerpt } from "../shared/output-excerpt.ts";
import { isPathWithinWorkspace, isValidHostId } from "../shared/trusted-paths.ts";
import { inspectWorkspaceRuntimeReadOnly } from "../shared/workspace-runtime.ts";

export type CanonicalGrokBuildHookEvent =
  | "UserPromptSubmit"
  | "SessionStart"
  | "sessionStart"
  | "beforeSubmitPrompt"
  | "PostToolUse"
  | "PostToolUseFailure"
  | "afterShellExecution";

export function normalizeGrokBuildEventName(raw: unknown): CanonicalGrokBuildHookEvent | null {
  if (typeof raw !== "string") {
    return null;
  }
  switch (raw.trim()) {
    case "PostToolUse":
    case "post_tool_use":
    case "postToolUse":
      return "PostToolUse";
    case "PostToolUseFailure":
    case "post_tool_use_failure":
    case "postToolUseFailure":
      return "PostToolUseFailure";
    case "afterShellExecution":
      return "afterShellExecution";
    case "UserPromptSubmit":
    case "user_prompt_submit":
      return "UserPromptSubmit";
    case "SessionStart":
    case "session_start":
      return "SessionStart";
    case "sessionStart":
      return "sessionStart";
    case "beforeSubmitPrompt":
      return "beforeSubmitPrompt";
    default:
      return null;
  }
}

/** Resolve canonical hook event from Grok Build (`hookEventName` snake_case + `hook_event_name` PascalCase),
 * legacy Cursor (`hook_event_name` camelCase), or `GROK_HOOK_EVENT` env fallback.
 * Fails closed (`null`) if present event fields disagree or carry unknown names. */
export function resolveGrokBuildCanonicalEvent(
  parsed: Record<string, unknown>,
  env?: Readonly<Record<string, string | undefined>>,
): CanonicalGrokBuildHookEvent | null {
  const hasCamel = parsed.hookEventName !== undefined && parsed.hookEventName !== null;
  const hasSnake = parsed.hook_event_name !== undefined && parsed.hook_event_name !== null;
  const camelNorm = hasCamel ? normalizeGrokBuildEventName(parsed.hookEventName) : null;
  const snakeNorm = hasSnake ? normalizeGrokBuildEventName(parsed.hook_event_name) : null;

  if (hasCamel && camelNorm === null) {
    return null;
  }
  if (hasSnake && snakeNorm === null) {
    return null;
  }
  if (camelNorm !== null && snakeNorm !== null && camelNorm !== snakeNorm) {
    return null;
  }
  if (camelNorm !== null) {
    return camelNorm;
  }
  if (snakeNorm !== null) {
    return snakeNorm;
  }
  return normalizeGrokBuildEventName(env?.GROK_HOOK_EVENT);
}

export interface GrokBuildToolExecutionEvent {
  readonly schemaVersion: 1;
  readonly sessionId: string;
  readonly promptId: string;
  readonly callId: string;
  readonly command: string;
  readonly exitCode: number;
  readonly outputExcerpt: string;
}

export interface MapGrokBuildToolEventContext {
  readonly workspace: string;
  readonly authenticatedPrincipal: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export type MapGrokBuildToolEventResult =
  | { readonly ok: true; readonly event: GrokBuildToolExecutionEvent }
  | { readonly ok: false; readonly reason: string };

const EXIT_CODE_PREFIX = "Exit code ";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSupportedShellToolName(raw: unknown): boolean {
  if (typeof raw !== "string") {
    return false;
  }
  const lower = raw.trim().toLowerCase();
  return lower === "run_terminal_command" || lower === "bash" || lower === "shell";
}

type ParsedExitCodeErrorHeader =
  | { readonly status: "absent" }
  | { readonly status: "invalid" }
  | { readonly status: "ok"; readonly exitCode: number; readonly output: string };

function parseExitCodeErrorHeader(errorText: unknown): ParsedExitCodeErrorHeader {
  if (typeof errorText !== "string") {
    return { status: "absent" };
  }
  const nlIdx = errorText.indexOf("\n");
  const crIdx = errorText.indexOf("\r");
  let firstLine: string;
  let rest: string;
  if (crIdx >= 0 && (nlIdx < 0 || crIdx < nlIdx)) {
    firstLine = errorText.slice(0, crIdx);
    rest = nlIdx === crIdx + 1 ? errorText.slice(nlIdx + 1) : errorText.slice(crIdx + 1);
  } else if (nlIdx >= 0) {
    firstLine = errorText.slice(0, nlIdx);
    rest = errorText.slice(nlIdx + 1);
  } else {
    firstLine = errorText;
    rest = "";
  }
  if (!firstLine.startsWith(EXIT_CODE_PREFIX)) {
    return { status: "absent" };
  }
  const digits = firstLine.slice(EXIT_CODE_PREFIX.length);
  if (digits === "0") {
    return { status: "ok", exitCode: 0, output: rest };
  }
  if (digits.length < 1 || digits.length > 3 || digits.charCodeAt(0) === 0x30) {
    return { status: "invalid" };
  }
  for (let i = 0; i < digits.length; i += 1) {
    const code = digits.charCodeAt(i);
    if (code < 0x30 || code > 0x39) {
      return { status: "invalid" };
    }
  }
  const value = Number(digits);
  if (!Number.isInteger(value) || value < 1 || value > 255) {
    return { status: "invalid" };
  }
  return { status: "ok", exitCode: value, output: rest };
}

function firstDefined(values: readonly unknown[]): unknown {
  for (let i = 0; i < values.length; i += 1) {
    if (values[i] !== undefined && values[i] !== null) {
      return values[i];
    }
  }
  return undefined;
}

function validateStrictExitCode(value: unknown, minValue: number): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < minValue || value > 255) {
    return null;
  }
  return value;
}

function resolveConsistentExitCode(
  candidates: readonly unknown[],
  minValue: number,
): { readonly status: "ok"; readonly exitCode: number } | { readonly status: "missing" } | { readonly status: "invalid" } {
  let agreed: number | null = null;
  for (let i = 0; i < candidates.length; i += 1) {
    const raw = candidates[i];
    if (raw === undefined || raw === null) {
      continue;
    }
    const validated = validateStrictExitCode(raw, minValue);
    if (validated === null) {
      return { status: "invalid" };
    }
    if (agreed !== null && agreed !== validated) {
      return { status: "invalid" };
    }
    agreed = validated;
  }
  return agreed === null ? { status: "missing" } : { status: "ok", exitCode: agreed };
}

function resolveUnifiedExitCode(input: {
  readonly structuredCandidates: readonly unknown[];
  readonly errorTexts: readonly unknown[];
  readonly auxiliaryErrorTexts?: readonly unknown[];
  readonly minValue: number;
  readonly requireStructured: boolean;
}):
  | { readonly ok: true; readonly exitCode: number; readonly errorHeaderOutput: string | null }
  | { readonly ok: false } {
  const structuredRes = resolveConsistentExitCode(input.structuredCandidates, input.minValue);
  if (structuredRes.status === "invalid") {
    return { ok: false };
  }
  if (input.requireStructured && structuredRes.status !== "ok") {
    return { ok: false };
  }

  const allCandidates: unknown[] = [...input.structuredCandidates];
  let errorHeaderOutput: string | null = null;

  for (let i = 0; i < input.errorTexts.length; i += 1) {
    const rawErr = input.errorTexts[i];
    if (isPlainObject(rawErr)) {
      allCandidates.push(rawErr.exitCode, rawErr.exit_code, rawErr.exit);
      const nestedHeader = parseExitCodeErrorHeader(rawErr.message);
      if (nestedHeader.status === "invalid") {
        return { ok: false };
      }
      if (nestedHeader.status === "ok") {
        allCandidates.push(nestedHeader.exitCode);
        if (errorHeaderOutput === null) {
          errorHeaderOutput = nestedHeader.output;
        }
      }
      continue;
    }
    const parsedHeader = parseExitCodeErrorHeader(rawErr);
    if (parsedHeader.status === "invalid") {
      return { ok: false };
    }
    if (parsedHeader.status === "ok") {
      allCandidates.push(parsedHeader.exitCode);
      if (errorHeaderOutput === null) {
        errorHeaderOutput = parsedHeader.output;
      }
    }
  }

  const primaryRes = resolveConsistentExitCode(allCandidates, input.minValue);
  if (primaryRes.status !== "ok") {
    return { ok: false };
  }

  if (input.auxiliaryErrorTexts !== undefined) {
    for (let i = 0; i < input.auxiliaryErrorTexts.length; i += 1) {
      const auxHeader = parseExitCodeErrorHeader(input.auxiliaryErrorTexts[i]);
      if (auxHeader.status === "invalid") {
        return { ok: false };
      }
      if (auxHeader.status === "ok" && auxHeader.exitCode !== primaryRes.exitCode) {
        return { ok: false };
      }
    }
  }

  return { ok: true, exitCode: primaryRes.exitCode, errorHeaderOutput };
}

function combineStdoutStderr(obj: Record<string, unknown>): string | null {
  const hasStdout = typeof obj.stdout === "string";
  const hasStderr = typeof obj.stderr === "string";
  if (hasStdout && hasStderr) {
    const out = obj.stdout as string;
    const err = obj.stderr as string;
    if (out.length > 0 && err.length > 0) return `${out}\n${err}`;
    return out.length > 0 ? out : err;
  }
  if (hasStdout) return obj.stdout as string;
  if (hasStderr) return obj.stderr as string;
  if (typeof obj.output_for_prompt === "string") return obj.output_for_prompt;
  if (typeof obj.output === "string") return obj.output;
  return null;
}

/** Validate workspace containment strictly without letting lower-priority fallbacks mask an out-of-scope cwd. */
export function validateGrokBuildWorkspace(
  parsed: Record<string, unknown>,
  workspace: string,
  env?: Readonly<Record<string, string | undefined>>,
): boolean {
  if (parsed.cwd !== undefined) {
    return typeof parsed.cwd === "string" && isAbsolute(parsed.cwd) && isPathWithinWorkspace(parsed.cwd, workspace);
  }
  const explicitRoot = parsed.workspaceRoot !== undefined ? parsed.workspaceRoot : parsed.workspace_root;
  if (explicitRoot !== undefined) {
    return typeof explicitRoot === "string" && isAbsolute(explicitRoot) && isPathWithinWorkspace(explicitRoot, workspace);
  }
  if (parsed.workspace_roots !== undefined) {
    if (!Array.isArray(parsed.workspace_roots) || parsed.workspace_roots.length !== 1) {
      return false;
    }
    const single = parsed.workspace_roots[0];
    return typeof single === "string" && isAbsolute(single) && isPathWithinWorkspace(single, workspace);
  }
  const envRoot = env?.GROK_WORKSPACE_ROOT;
  if (typeof envRoot === "string" && envRoot.length > 0) {
    return isAbsolute(envRoot) && isPathWithinWorkspace(envRoot, workspace);
  }
  return false;
}

export function mapGrokBuildToolEvent(
  stdinText: string,
  ctx: MapGrokBuildToolEventContext,
): MapGrokBuildToolEventResult {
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

  const canonicalEvent = resolveGrokBuildCanonicalEvent(parsed, ctx.env);
  if (
    canonicalEvent !== "PostToolUse" &&
    canonicalEvent !== "PostToolUseFailure" &&
    canonicalEvent !== "afterShellExecution"
  ) {
    return { ok: false, reason: "invalid_tool_event" };
  }

  const sessionId = firstDefined([
    parsed.sessionId,
    parsed.session_id,
    parsed.conversation_id,
    ctx.env?.GROK_SESSION_ID,
  ]);
  const callId = firstDefined([
    parsed.toolUseId,
    parsed.tool_use_id,
    parsed.callId,
    parsed.call_id,
    parsed.generation_id,
    parsed.generationId,
  ]);
  const rawPromptId = firstDefined([
    parsed.promptId,
    parsed.prompt_id,
    parsed.turnId,
    parsed.turn_id,
  ]);

  if (!isValidHostId(sessionId) || !isValidHostId(callId)) {
    return { ok: false, reason: "invalid_tool_event" };
  }
  let promptId = "turn";
  if (rawPromptId !== undefined) {
    if (!isValidHostId(rawPromptId)) {
      return { ok: false, reason: "invalid_tool_event" };
    }
    promptId = rawPromptId;
  }

  let command: string;
  let exitCode: number;
  let rawOutput: string;

  if (canonicalEvent === "afterShellExecution") {
    if (parsed.toolInputTruncated === true || parsed.tool_input_truncated === true) {
      return { ok: false, reason: "tool_input_truncated" };
    }
    if (typeof parsed.command !== "string" || parsed.command.trim().length === 0) {
      return { ok: false, reason: "invalid_tool_event" };
    }
    if (parsed.run_in_background === true || parsed.background === true) {
      return { ok: false, reason: "background_command" };
    }
    if (parsed.interrupted === true || parsed.aborted === true || parsed.is_interrupt === true) {
      return { ok: false, reason: "interrupted" };
    }
    if (!validateGrokBuildWorkspace(parsed, ctx.workspace, ctx.env)) {
      return { ok: false, reason: "cwd_outside_workspace" };
    }
    const exitRes = resolveUnifiedExitCode({
      structuredCandidates: [parsed.exit, parsed.exit_code, parsed.exitCode],
      errorTexts: [parsed.error],
      minValue: 0,
      requireStructured: true,
    });
    if (!exitRes.ok) {
      return { ok: false, reason: "exit_code_unavailable" };
    }
    command = parsed.command;
    exitCode = exitRes.exitCode;
    rawOutput = combineStdoutStderr(parsed) ?? "";
  } else {
    const toolName = firstDefined([parsed.toolName, parsed.tool_name]);
    if (!isSupportedShellToolName(toolName)) {
      return { ok: false, reason: "unsupported_tool" };
    }
    if (parsed.toolInputTruncated === true || parsed.tool_input_truncated === true) {
      return { ok: false, reason: "tool_input_truncated" };
    }
    const camelInput = isPlainObject(parsed.toolInput) ? parsed.toolInput : null;
    const snakeInput = isPlainObject(parsed.tool_input) ? parsed.tool_input : null;
    if (
      camelInput !== null &&
      snakeInput !== null &&
      typeof camelInput.command === "string" &&
      typeof snakeInput.command === "string" &&
      camelInput.command !== snakeInput.command
    ) {
      return { ok: false, reason: "invalid_tool_event" };
    }
    const toolInput = parsed.toolInput !== undefined ? parsed.toolInput : parsed.tool_input;
    if (!isPlainObject(toolInput) || typeof toolInput.command !== "string" || toolInput.command.trim().length === 0) {
      return { ok: false, reason: "invalid_tool_event" };
    }
    if (
      toolInput.run_in_background === true ||
      toolInput.background === true ||
      (snakeInput !== null && (snakeInput.run_in_background === true || snakeInput.background === true))
    ) {
      return { ok: false, reason: "background_command" };
    }
    const rawResponses: readonly unknown[] = [parsed.toolResult, parsed.tool_response, parsed.toolResponse];
    const responseObjects: Record<string, unknown>[] = [];
    let hasNonObjectResponse = false;
    for (let i = 0; i < rawResponses.length; i += 1) {
      const candidate = rawResponses[i];
      if (candidate === undefined || candidate === null) {
        continue;
      }
      if (isPlainObject(candidate)) {
        responseObjects.push(candidate);
      } else {
        hasNonObjectResponse = true;
      }
    }
    const resp = responseObjects.length > 0 ? responseObjects[0]! : null;
    for (let i = 0; i < responseObjects.length; i += 1) {
      const r = responseObjects[i]!;
      if (
        r.background === true ||
        Object.prototype.hasOwnProperty.call(r, "backgroundTaskId") ||
        (typeof r.pre_formatted === "string" && r.pre_formatted.length > 0)
      ) {
        return { ok: false, reason: "background_command" };
      }
    }
    if (!validateGrokBuildWorkspace(parsed, ctx.workspace, ctx.env)) {
      return { ok: false, reason: "cwd_outside_workspace" };
    }
    if (toolInput.cwd !== undefined) {
      if (typeof toolInput.cwd !== "string" || toolInput.cwd.trim().length === 0) {
        return { ok: false, reason: "cwd_outside_workspace" };
      }
      const baseDir =
        typeof parsed.cwd === "string" && isAbsolute(parsed.cwd) ? parsed.cwd : ctx.workspace;
      const effectiveInputCwd = isAbsolute(toolInput.cwd)
        ? toolInput.cwd
        : resolvePath(baseDir, toolInput.cwd);
      if (!isPathWithinWorkspace(effectiveInputCwd, ctx.workspace)) {
        return { ok: false, reason: "cwd_outside_workspace" };
      }
    }

    command = toolInput.command;

    const allExitCandidates: unknown[] = [];
    const errorTexts: unknown[] = [parsed.error];
    const auxiliaryStringResponses: string[] = [];
    for (let i = 0; i < responseObjects.length; i += 1) {
      const r = responseObjects[i]!;
      allExitCandidates.push(r.exitCode, r.exit_code, r.exit);
      errorTexts.push(r.error);
    }
    allExitCandidates.push(parsed.exitCode, parsed.exit_code, parsed.exit);
    for (let i = 0; i < rawResponses.length; i += 1) {
      const candidate = rawResponses[i];
      if (typeof candidate === "string") {
        auxiliaryStringResponses.push(candidate);
      }
    }

    let combinedRespOutput: string | null = null;
    for (let i = 0; i < responseObjects.length; i += 1) {
      const out = combineStdoutStderr(responseObjects[i]!);
      if (out !== null) {
        combinedRespOutput = out;
        break;
      }
    }

    if (canonicalEvent === "PostToolUseFailure") {
      if (
        parsed.is_interrupt === true ||
        parsed.isInterrupt === true ||
        responseObjects.some((r) => r.interrupted === true || r.aborted === true)
      ) {
        return { ok: false, reason: "interrupted" };
      }
      const exitRes = resolveUnifiedExitCode({
        structuredCandidates: allExitCandidates,
        errorTexts,
        auxiliaryErrorTexts: auxiliaryStringResponses,
        minValue: 1,
        requireStructured: false,
      });
      if (!exitRes.ok) {
        return { ok: false, reason: "exit_code_unavailable" };
      }
      exitCode = exitRes.exitCode;
      rawOutput =
        combinedRespOutput ??
        exitRes.errorHeaderOutput ??
        (typeof parsed.error === "string" ? parsed.error : "");
    } else {
      if (
        parsed.is_interrupt === true ||
        parsed.isInterrupt === true ||
        responseObjects.some((r) => r.interrupted === true || r.aborted === true)
      ) {
        return { ok: false, reason: "interrupted" };
      }
      if (
        hasNonObjectResponse ||
        ((parsed.toolResultTruncated === true || parsed.tool_result_truncated === true) &&
          responseObjects.length === 0)
      ) {
        return { ok: false, reason: "exit_code_unavailable" };
      }
      const exitRes = resolveUnifiedExitCode({
        structuredCandidates: allExitCandidates,
        errorTexts,
        minValue: 0,
        requireStructured: true,
      });
      if (!exitRes.ok) {
        // Grok Build fires PostToolUse for BOTH zero and non-zero shell exit codes (and replaces
        // oversized >128 KiB results with a plain string + toolResultTruncated=true). Never fabricate exit 0.
        return { ok: false, reason: "exit_code_unavailable" };
      }
      exitCode = exitRes.exitCode;
      rawOutput = combinedRespOutput ?? (resp !== null ? combineStdoutStderr(resp) : null) ?? combineStdoutStderr(parsed) ?? "";
    }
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
