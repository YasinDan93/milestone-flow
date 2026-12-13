// Codex CLI PostToolUse -> CodexToolExecutionEvent mapper.
// Reads exit_code and aggregated_output strictly from verified transcript JSONL inside CODEX_HOME.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { lstatSync, readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { truncateUtf8Excerpt } from "../shared/output-excerpt.ts";
import {
  isEqualOrWithin,
  isNonEmptyAbsolutePath,
  isPathInAnyRoot,
  isPathWithinWorkspace,
  isStrictlyWithin,
  isValidHostId,
  normalizeForbiddenRoots,
  resolveExistingPathPosixOrder,
  resolveParentAnchoredPath,
} from "../shared/trusted-paths.ts";
import { inspectWorkspaceRuntimeReadOnly } from "../shared/workspace-runtime.ts";

export interface TranscriptRetryOptions {
  readonly attempts: number;
  readonly delayMs: number;
}

export interface CodexToolExecutionEvent {
  readonly schemaVersion: 1;
  readonly sessionId: string;
  readonly turnId: string;
  readonly callId: string;
  readonly command: string;
  readonly exitCode: number;
  readonly outputExcerpt: string;
}

export interface MapCodexPostToolUseContext {
  readonly workspace: string;
  readonly authenticatedPrincipal: string;
  readonly codexHome: string;
  readonly forbiddenRoots: readonly string[];
  readonly transcriptRetry?: TranscriptRetryOptions;
}

export type MapCodexPostToolUseResult =
  | { readonly ok: true; readonly event: CodexToolExecutionEvent }
  | { readonly ok: false; readonly reason: string };

const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
const DEFAULT_RETRY_ATTEMPTS = 5;
const DEFAULT_RETRY_DELAY_MS = 40;
const MIN_RETRY_ATTEMPTS = 1;
const MAX_RETRY_ATTEMPTS = 10;
const MIN_RETRY_DELAY_MS = 0;
const MAX_RETRY_DELAY_MS = 200;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return fallback;
  }
  const floored = Math.floor(raw);
  if (floored < min) return min;
  if (floored > max) return max;
  return floored;
}

function sleepSync(delayMs: number): void {
  if (delayMs <= 0) return;
  try {
    const view = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(view, 0, 0, delayMs);
    return;
  } catch {
    const deadline = Date.now() + delayMs;
    while (Date.now() < deadline) {
      // Bounded fallback when SharedArrayBuffer is unavailable.
    }
  }
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!sameJsonValue(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === "object" && typeof b === "object") {
    const recA = a as Record<string, unknown>;
    const recB = b as Record<string, unknown>;
    const keysA = Object.keys(recA);
    const keysB = Object.keys(recB);
    if (keysA.length !== keysB.length) return false;
    for (let i = 0; i < keysA.length; i += 1) {
      const key = keysA[i]!;
      if (!Object.prototype.hasOwnProperty.call(recB, key)) return false;
      if (!sameJsonValue(recA[key], recB[key])) return false;
    }
    return true;
  }
  return false;
}

function sameMatchedCommandItem(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return (
    Object.is(a.exit_code, b.exit_code) &&
    Object.is(a.status, b.status) &&
    Object.is(a.aggregated_output, b.aggregated_output) &&
    sameJsonValue(a.command, b.command)
  );
}

function findMatchingCommandItems(
  content: string,
  sessionId: string,
  turnId: string,
  callId: string,
): Record<string, unknown>[] {
  const matches: Record<string, unknown>[] = [];
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.trim().length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isPlainObject(parsed) || parsed.type !== "event_msg") continue;
    const payload = parsed.payload;
    if (!isPlainObject(payload) || payload.type !== "item_completed") continue;
    if (payload.thread_id !== sessionId || payload.turn_id !== turnId) continue;
    const item = payload.item;
    if (!isPlainObject(item) || item.type !== "CommandExecution" || item.id !== callId) continue;
    matches.push(item);
  }
  return matches;
}

export function mapCodexPostToolUse(
  stdinText: string,
  ctx: MapCodexPostToolUseContext,
): MapCodexPostToolUseResult {
  if (typeof stdinText !== "string") {
    return { ok: false, reason: "invalid_tool_event" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdinText);
  } catch {
    return { ok: false, reason: "invalid_tool_event" };
  }
  if (!isPlainObject(parsed) || parsed.hook_event_name !== "PostToolUse") {
    return { ok: false, reason: "invalid_tool_event" };
  }
  if (parsed.tool_name !== "Bash") {
    return { ok: false, reason: "unsupported_tool" };
  }

  const sessionId = parsed.session_id;
  const turnId = parsed.turn_id;
  const callId = parsed.tool_use_id;
  if (!isValidHostId(sessionId) || !isValidHostId(turnId) || !isValidHostId(callId)) {
    return { ok: false, reason: "invalid_tool_event" };
  }

  const toolInput = parsed.tool_input;
  if (
    !isPlainObject(toolInput) ||
    typeof toolInput.command !== "string" ||
    toolInput.command.trim().length === 0
  ) {
    return { ok: false, reason: "invalid_tool_event" };
  }
  const command = toolInput.command;

  const cwd = parsed.cwd;
  if (typeof cwd !== "string" || !isAbsolute(cwd) || !isPathWithinWorkspace(cwd, ctx.workspace)) {
    return { ok: false, reason: "cwd_outside_workspace" };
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

  const transcriptPath = parsed.transcript_path;
  if (!isNonEmptyAbsolutePath(transcriptPath)) {
    return { ok: false, reason: "transcript_unavailable" };
  }

  let lstatInfo: ReturnType<typeof lstatSync>;
  try {
    lstatInfo = lstatSync(transcriptPath);
  } catch {
    return { ok: false, reason: "transcript_unavailable" };
  }
  if (lstatInfo.isSymbolicLink()) {
    return { ok: false, reason: "transcript_untrusted" };
  }

  let realTranscript: string;
  let realCodexHome: string;
  let realWorkspace: string;
  try {
    realTranscript = resolveExistingPathPosixOrder(transcriptPath);
    realCodexHome = resolveExistingPathPosixOrder(ctx.codexHome);
    realWorkspace = resolveExistingPathPosixOrder(ctx.workspace);
  } catch {
    return { ok: false, reason: "transcript_untrusted" };
  }

  const normalizedForbidden = normalizeForbiddenRoots(ctx.forbiddenRoots);
  const anchoredTranscript = resolveParentAnchoredPath(transcriptPath);
  if (
    !isStrictlyWithin(realTranscript, realCodexHome) ||
    isEqualOrWithin(realTranscript, realWorkspace) ||
    isPathInAnyRoot(realTranscript, normalizedForbidden) ||
    anchoredTranscript === null ||
    !isStrictlyWithin(anchoredTranscript, realCodexHome) ||
    isEqualOrWithin(anchoredTranscript, realWorkspace) ||
    isPathInAnyRoot(anchoredTranscript, normalizedForbidden)
  ) {
    return { ok: false, reason: "transcript_untrusted" };
  }

  if (!lstatInfo.isFile()) {
    return { ok: false, reason: "transcript_unavailable" };
  }
  if (lstatInfo.size > MAX_TRANSCRIPT_BYTES) {
    return { ok: false, reason: "transcript_too_large" };
  }

  const attempts = clampInt(
    ctx.transcriptRetry?.attempts,
    MIN_RETRY_ATTEMPTS,
    MAX_RETRY_ATTEMPTS,
    DEFAULT_RETRY_ATTEMPTS,
  );
  const delayMs = clampInt(
    ctx.transcriptRetry?.delayMs,
    MIN_RETRY_DELAY_MS,
    MAX_RETRY_DELAY_MS,
    DEFAULT_RETRY_DELAY_MS,
  );

  let matches: Record<string, unknown>[] = [];
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) {
      try {
        const retryStat = statSync(realTranscript);
        if (!retryStat.isFile()) return { ok: false, reason: "transcript_unavailable" };
        if (retryStat.size > MAX_TRANSCRIPT_BYTES) return { ok: false, reason: "transcript_too_large" };
      } catch {
        return { ok: false, reason: "transcript_unavailable" };
      }
    }
    let content: string;
    try {
      content = readFileSync(realTranscript, "utf8");
    } catch {
      return { ok: false, reason: "transcript_unavailable" };
    }
    matches = findMatchingCommandItems(content, sessionId, turnId, callId);
    if (matches.length > 0) break;
    if (attempt + 1 < attempts && delayMs > 0) sleepSync(delayMs);
  }

  if (matches.length === 0) {
    return { ok: false, reason: "tool_result_unavailable" };
  }

  const first = matches[0]!;
  for (let i = 1; i < matches.length; i += 1) {
    if (!sameMatchedCommandItem(first, matches[i]!)) {
      return { ok: false, reason: "transcript_ambiguous" };
    }
  }

  if (
    (first.status !== "completed" && first.status !== "failed") ||
    typeof first.exit_code !== "number" ||
    !Number.isInteger(first.exit_code) ||
    typeof first.aggregated_output !== "string"
  ) {
    return { ok: false, reason: "tool_result_unavailable" };
  }

  const itemCommand = first.command;
  if (
    !Array.isArray(itemCommand) ||
    itemCommand.length === 0 ||
    !itemCommand.every((part) => typeof part === "string") ||
    itemCommand[itemCommand.length - 1] !== command
  ) {
    return { ok: false, reason: "transcript_mismatch" };
  }

  return {
    ok: true,
    event: {
      schemaVersion: 1,
      sessionId,
      turnId,
      callId,
      command,
      exitCode: first.exit_code,
      outputExcerpt: truncateUtf8Excerpt(first.aggregated_output),
    },
  };
}
