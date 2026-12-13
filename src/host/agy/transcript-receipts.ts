// AGY transcript reader, run_command result parser, and PLANNER_RESPONSE pairing.
// Anchors transcript_full.jsonl strictly to realpath(agyDataDir)/brain/<conversationId>/.system_generated/logs/transcript_full.jsonl.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { lstatSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  canonicalizeExistingOrParent,
  hasControlChar,
  isNonEmptyAbsolutePath,
  resolveExistingPathPosixOrder,
  resolveParentAnchoredPath,
} from "../shared/trusted-paths.ts";

export type ParseAgyCommandResult =
  | { readonly ok: true; readonly exitCode: number; readonly output: string }
  | {
      readonly ok: false;
      readonly reason:
        | "output_truncated"
        | "hook_rewritten"
        | "result_format_unsupported";
    };

export interface AgyCommandCandidate {
  readonly stepIndex: number;
  readonly command: string;
  readonly exitCode: number;
  readonly output: string;
}

export interface AgyTranscriptScanResult {
  readonly candidates: readonly AgyCommandCandidate[];
  readonly skipped: Readonly<Record<string, number>>;
  readonly maxStepIndex: number;
}

export type ReadAgyTranscriptErrorReason =
  | "transcript_unavailable"
  | "transcript_untrusted"
  | "transcript_too_large"
  | "transcript_malformed";

export type ReadAgyTranscriptResult =
  | { readonly ok: true; readonly rows: readonly Record<string, unknown>[] }
  | { readonly ok: false; readonly reason: ReadAgyTranscriptErrorReason };

const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
const EXIT_LINE_PREFIX = "Command exited with code ";
const CREATED_AT_PREFIX = "Created At: ";
const COMPLETED_AT_PREFIX = "Completed At: ";
const TRUNCATED_PREFIX = "The tool's output was truncated";
const HOOK_REWRITTEN_PREFIX = "A pre-tool hook changed";
const COMMAND_OUTPUT_MARKER = "Command output:";
const NO_OUTPUT_MARKER = "No output from the command.";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafePathSegment(segment: unknown): segment is string {
  if (typeof segment !== "string" || segment.length === 0) return false;
  if (segment === "." || segment === "..") return false;
  if (hasControlChar(segment)) return false;
  if (segment.includes("/") || segment.includes("\\")) return false;
  return true;
}

export function parseAgyExitLine(line: string): number | null {
  if (typeof line !== "string") return null;
  if (!line.startsWith(EXIT_LINE_PREFIX) || !line.endsWith(".")) return null;
  const digits = line.slice(EXIT_LINE_PREFIX.length, -1);
  if (digits.length < 1 || digits.length > 3) return null;
  if (digits.length > 1 && digits.startsWith("0")) return null;
  for (let i = 0; i < digits.length; i += 1) {
    const code = digits.charCodeAt(i);
    if (code < 0x30 || code > 0x39) return null;
  }
  const value = Number(digits);
  if (!Number.isInteger(value) || value < 0 || value > 255) return null;
  return value;
}

export function parseAgyCommandResult(content: string): ParseAgyCommandResult {
  if (typeof content !== "string") {
    return { ok: false, reason: "result_format_unsupported" };
  }
  const lines = content.split("\n");
  if (
    lines.length < 3 ||
    !lines[0]!.startsWith(CREATED_AT_PREFIX) ||
    !lines[1]!.startsWith(COMPLETED_AT_PREFIX)
  ) {
    return { ok: false, reason: "result_format_unsupported" };
  }

  let bodyStart = 2;
  if (
    lines.length >= 4 &&
    lines[2]!.startsWith(CREATED_AT_PREFIX) &&
    lines[3]!.startsWith(COMPLETED_AT_PREFIX)
  ) {
    bodyStart = 4;
  }

  const firstBodyLine = lines[bodyStart];
  if (firstBodyLine === undefined) {
    return { ok: false, reason: "result_format_unsupported" };
  }
  if (firstBodyLine.startsWith(TRUNCATED_PREFIX)) {
    return { ok: false, reason: "output_truncated" };
  }
  if (firstBodyLine.startsWith(HOOK_REWRITTEN_PREFIX)) {
    return { ok: false, reason: "hook_rewritten" };
  }

  const exitCode = parseAgyExitLine(firstBodyLine);
  if (exitCode === null) {
    return { ok: false, reason: "result_format_unsupported" };
  }
  if (bodyStart + 2 >= lines.length || lines[bodyStart + 1] !== "") {
    return { ok: false, reason: "result_format_unsupported" };
  }

  const marker = lines[bodyStart + 2];
  if (marker === COMMAND_OUTPUT_MARKER) {
    const rawOutputLines = lines.slice(bodyStart + 3);
    if (rawOutputLines.length > 0 && rawOutputLines[rawOutputLines.length - 1] === "") {
      rawOutputLines.pop();
    }
    const outputLines = rawOutputLines.map((line) =>
      line.endsWith("\r") ? line.slice(0, -1) : line,
    );
    return { ok: true, exitCode, output: outputLines.join("\n") };
  }

  if (marker === NO_OUTPUT_MARKER) {
    const rest = lines.slice(bodyStart + 3);
    if (rest.length === 0 || (rest.length === 1 && rest[0] === "")) {
      return { ok: true, exitCode, output: "" };
    }
    return { ok: false, reason: "result_format_unsupported" };
  }

  return { ok: false, reason: "result_format_unsupported" };
}

export function scanAgyTranscript(
  rows: readonly unknown[],
  scanFrom: number,
): AgyTranscriptScanResult {
  const byStepIndex = new Map<number, Record<string, unknown>>();
  let maxStepIndex = -1;

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!isPlainObject(row)) continue;
    const idx = row.step_index;
    if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0) continue;
    byStepIndex.set(idx, row);
    if (idx > maxStepIndex) maxStepIndex = idx;
  }

  const stepIndices: number[] = [];
  for (const idx of byStepIndex.keys()) {
    if (idx >= scanFrom) stepIndices.push(idx);
  }
  stepIndices.sort((a, b) => a - b);

  const candidates: AgyCommandCandidate[] = [];
  const skipped: Record<string, number> = {};
  const bumpSkipped = (reason: string): void => {
    skipped[reason] = (skipped[reason] ?? 0) + 1;
  };

  for (let i = 0; i < stepIndices.length; i += 1) {
    const stepIndex = stepIndices[i]!;
    const row = byStepIndex.get(stepIndex)!;
    if (row.type !== "GENERIC") continue;

    let cursor = stepIndex - 1;
    while (cursor >= 0) {
      const prev = byStepIndex.get(cursor);
      if (prev !== undefined && prev.type === "GENERIC") {
        cursor -= 1;
      } else {
        break;
      }
    }

    const plannerRow = byStepIndex.get(cursor);
    if (
      plannerRow === undefined ||
      plannerRow.type !== "PLANNER_RESPONSE" ||
      !Array.isArray(plannerRow.tool_calls)
    ) {
      bumpSkipped("unpaired_result");
      continue;
    }

    const callOffset = stepIndex - cursor - 1;
    if (callOffset < 0 || callOffset >= plannerRow.tool_calls.length) {
      bumpSkipped("unpaired_result");
      continue;
    }

    const toolCall = plannerRow.tool_calls[callOffset];
    if (!isPlainObject(toolCall) || typeof toolCall.name !== "string") {
      bumpSkipped("unpaired_result");
      continue;
    }
    if (toolCall.name !== "run_command") {
      continue;
    }

    const args = toolCall.args;
    if (
      !isPlainObject(args) ||
      typeof args.CommandLine !== "string" ||
      args.CommandLine.trim().length === 0
    ) {
      bumpSkipped("invalid_command");
      continue;
    }

    if (row.status !== "DONE") {
      bumpSkipped("not_settled");
      continue;
    }

    if (typeof row.content !== "string") {
      bumpSkipped("result_format_unsupported");
      continue;
    }

    const parsed = parseAgyCommandResult(row.content);
    if (!parsed.ok) {
      bumpSkipped(parsed.reason);
      continue;
    }

    candidates.push({
      stepIndex,
      command: args.CommandLine,
      exitCode: parsed.exitCode,
      output: parsed.output,
    });
  }

  return { candidates, skipped, maxStepIndex };
}

export function readAgyTranscript(
  transcriptPath: unknown,
  agyDataDir: string,
  conversationId: string,
): ReadAgyTranscriptResult {
  if (!isSafePathSegment(conversationId)) {
    return { ok: false, reason: "transcript_untrusted" };
  }

  let realAgyDataDir: string;
  try {
    realAgyDataDir = resolveExistingPathPosixOrder(agyDataDir);
    if (!statSync(realAgyDataDir).isDirectory()) {
      return { ok: false, reason: "transcript_untrusted" };
    }
  } catch {
    return { ok: false, reason: "transcript_untrusted" };
  }

  const expectedPath = join(
    realAgyDataDir,
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript_full.jsonl",
  );

  if (typeof transcriptPath !== "string" || transcriptPath.length === 0) {
    return { ok: false, reason: "transcript_unavailable" };
  }
  if (!isNonEmptyAbsolutePath(transcriptPath)) {
    return { ok: false, reason: "transcript_untrusted" };
  }

  let lstatInfo: ReturnType<typeof lstatSync>;
  try {
    lstatInfo = lstatSync(transcriptPath);
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      const canonical = canonicalizeExistingOrParent(transcriptPath);
      if (canonical === expectedPath) {
        return { ok: false, reason: "transcript_unavailable" };
      }
      return { ok: false, reason: "transcript_untrusted" };
    }
    return { ok: false, reason: "transcript_unavailable" };
  }

  if (lstatInfo.isSymbolicLink()) {
    return { ok: false, reason: "transcript_untrusted" };
  }

  const anchoredPath = resolveParentAnchoredPath(transcriptPath);
  let realTranscript: string;
  try {
    realTranscript = resolveExistingPathPosixOrder(transcriptPath);
  } catch {
    return { ok: false, reason: "transcript_unavailable" };
  }

  if (anchoredPath !== expectedPath || realTranscript !== expectedPath) {
    return { ok: false, reason: "transcript_untrusted" };
  }

  if (!lstatInfo.isFile()) {
    return { ok: false, reason: "transcript_unavailable" };
  }
  if (lstatInfo.size > MAX_TRANSCRIPT_BYTES) {
    return { ok: false, reason: "transcript_too_large" };
  }

  let rawText: string;
  try {
    rawText = readFileSync(realTranscript, "utf8");
  } catch {
    return { ok: false, reason: "transcript_unavailable" };
  }
  if (Buffer.byteLength(rawText, "utf8") > MAX_TRANSCRIPT_BYTES) {
    return { ok: false, reason: "transcript_too_large" };
  }

  const lines = rawText.split("\n");
  const rows: Record<string, unknown>[] = [];
  const seenStepIndices = new Set<number>();

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.trim().length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return { ok: false, reason: "transcript_malformed" };
    }
    if (!isPlainObject(parsed)) {
      return { ok: false, reason: "transcript_malformed" };
    }
    const idx = parsed.step_index;
    if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0) {
      return { ok: false, reason: "transcript_malformed" };
    }
    if (seenStepIndices.has(idx)) {
      return { ok: false, reason: "transcript_malformed" };
    }
    seenStepIndices.add(idx);
    rows.push(parsed);
  }

  return { ok: true, rows };
}
