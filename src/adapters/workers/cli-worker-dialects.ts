// Declarative autonomous coding-worker dialects for first-party local CLIs:
// Claude Code (`claude-cli`), Grok Build (`grok-cli`), and OpenCode (`opencode-cli`, 1.x & 2.x).
// Purely erasable TypeScript (Node 24 & Bun 1.3.14 compatible).

import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import type { ObservedUsage, WorkerLaunchRequest } from '../../domain/execution/adapters.ts';
import { ProtocolError } from '../../protocol/errors.ts';
import {
  assessClaudeAutonomousVersion,
  assessGrokAutonomousVersion,
  assessOpenCodeAutonomousVersion,
  parseOpenCodeAutonomousVersion,
  type AutonomousVersionAssessment,
} from '../autonomous-version-matrix.ts';
import { extractLastJsonObject } from '../codex/codex-worker-parsing.ts';

export type CliWorkerPromptDelivery = 'stdin' | 'prompt_file';

export interface CliWorkerEnvContext {
  readonly base_env: NodeJS.ProcessEnv;
  readonly mode: 'readOnly' | 'workspaceWrite';
  readonly overlay_config_path: string | null;
  readonly scratch_dir: string | null;
  readonly observed_version_line?: string | null;
  readonly help_output?: string | null;
  readonly probe_only?: boolean;
}

export interface CliWorkerLaunchContext {
  readonly safe_workspace: string;
  readonly session_id: string;
  readonly default_model: string;
  readonly help_output: string;
  readonly observed_version_line?: string | null;
  readonly prompt_file_path: string | null;
}

export interface CliWorkerParsedOutput {
  readonly output_text: string;
  readonly structured_output: Record<string, unknown> | null;
  readonly usage: ObservedUsage | null;
  readonly native_session_id: string | null;
  readonly native_turn_id: string | null;
  readonly error_message: string | null;
  readonly tool_events_observed: number;
  readonly event_count: number;
  readonly output_text_truncated: boolean;
  readonly structured_output_truncated: boolean;
  readonly malformed_line_count: number;
}

export interface CliWorkerStreamLineAudit {
  readonly tool_events: number;
  readonly error_message: string | null;
}

export interface CliWorkerStreamParser {
  feedLine(rawLine: string): void;
  finalize(rawStdoutFallback: string): CliWorkerParsedOutput;
}

export interface CliWorkerDialect {
  readonly id: string;
  readonly default_adapter_id: string;
  readonly family: string;
  readonly display_name: string;
  readonly display_name_zh: string;
  readonly default_model: string;
  readonly binary_names: readonly string[];
  readonly extra_search_paths?: (env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform) => string[];
  readonly version_argv: readonly string[];
  readonly fallback_version_argv?: readonly string[];
  readonly help_argv: readonly string[];
  readonly required_help_tokens: readonly string[];
  readonly prompt_delivery: CliWorkerPromptDelivery;
  readonly needs_empty_overlay_config?: boolean;
  readonly assess_version?: (rawVersion: string) => AutonomousVersionAssessment;
  build_env(ctx: CliWorkerEnvContext): NodeJS.ProcessEnv;
  build_argv(request: WorkerLaunchRequest, ctx: CliWorkerLaunchContext): string[];
  parse_output(rawStdout: string, rawStderr: string): CliWorkerParsedOutput;
  inspect_stream_line(line: string): CliWorkerStreamLineAudit;
  create_stream_parser(): CliWorkerStreamParser;
}

function isOptionIdentCharCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 45 || // -
    code === 95 // _
  );
}

/** Boundary-aware option token matcher for CLI `--help` output so `--model-info` cannot match `--model`. */
export function hasHelpOptionToken(helpOutput: string, token: string): boolean {
  if (!helpOutput || !token) return false;
  let idx = helpOutput.indexOf(token);
  while (idx >= 0) {
    const beforeOk = idx === 0 || !isOptionIdentCharCode(helpOutput.charCodeAt(idx - 1));
    const end = idx + token.length;
    const afterOk = end === helpOutput.length || !isOptionIdentCharCode(helpOutput.charCodeAt(end));
    if (beforeOk && afterOk) return true;
    idx = helpOutput.indexOf(token, idx + 1);
  }
  return false;
}

function lookupEnvValueCI(env: NodeJS.ProcessEnv, lowerKey: string): string | null {
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lowerKey && typeof v === 'string' && v.trim().length > 0) {
      return v.trim();
    }
  }
  return null;
}

function resolveHomeDir(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    return lookupEnvValueCI(env, 'userprofile') ?? lookupEnvValueCI(env, 'home') ?? homedir();
  }
  return lookupEnvValueCI(env, 'home') ?? homedir();
}

const SAFE_CLI_FLAG_VALUE_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+#-]{0,199}$/;

function sanitizeCliFlagValue(raw: string | null | undefined, label: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (!SAFE_CLI_FLAG_VALUE_RE.test(trimmed)) {
    throw new ProtocolError(
      'INVALID_ARGUMENT',
      `Refusing unsafe ${label} argument value "${trimmed.slice(0, 64)}".`,
    );
  }
  return trimmed;
}

export function claudeExtraSearchPaths(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const home = resolveHomeDir(env, platform);
  if (platform === 'win32') {
    const out: string[] = [
      win32.join(home, '.local', 'bin', 'claude.exe'),
      win32.join(home, '.claude', 'local', 'claude.exe'),
    ];
    const appData = lookupEnvValueCI(env, 'appdata');
    if (appData) out.push(win32.join(appData, 'npm', 'claude.cmd'));
    const localAppData = lookupEnvValueCI(env, 'localappdata');
    if (localAppData) {
      out.push(
        win32.join(localAppData, 'Programs', 'Claude', 'claude.exe'),
        win32.join(localAppData, 'Claude', 'claude.exe'),
      );
    }
    return out;
  }
  return [
    posix.join(home, '.local', 'bin', 'claude'),
    posix.join(home, '.claude', 'local', 'claude'),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
    '/usr/bin/claude',
  ];
}

export function grokExtraSearchPaths(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const home = resolveHomeDir(env, platform);
  if (platform === 'win32') {
    const out: string[] = [win32.join(home, '.grok', 'bin', 'grok.exe')];
    const appData = lookupEnvValueCI(env, 'appdata');
    if (appData) out.push(win32.join(appData, 'npm', 'grok.cmd'));
    const localAppData = lookupEnvValueCI(env, 'localappdata');
    if (localAppData) {
      out.push(
        win32.join(localAppData, 'Programs', 'Grok', 'grok.exe'),
        win32.join(localAppData, 'Grok', 'grok.exe'),
      );
    }
    return out;
  }
  return [
    posix.join(home, '.grok', 'bin', 'grok'),
    posix.join(home, '.local', 'bin', 'grok'),
    '/opt/homebrew/bin/grok',
    '/usr/local/bin/grok',
    '/usr/bin/grok',
  ];
}

export function opencodeExtraSearchPaths(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const home = resolveHomeDir(env, platform);
  if (platform === 'win32') {
    const out: string[] = [
      win32.join(home, '.opencode', 'bin', 'opencode.exe'),
      win32.join(home, '.local', 'bin', 'opencode.exe'),
    ];
    const localAppData = lookupEnvValueCI(env, 'localappdata');
    if (localAppData) {
      out.push(
        win32.join(localAppData, 'Programs', 'OpenCode', 'resources', 'opencode-cli.exe'),
        win32.join(localAppData, 'OpenCode', 'resources', 'opencode-cli.exe'),
        win32.join(localAppData, 'OpenCode', 'opencode.exe'),
      );
    }
    const programFiles = lookupEnvValueCI(env, 'programfiles');
    if (programFiles) {
      out.push(
        win32.join(programFiles, 'OpenCode', 'resources', 'opencode-cli.exe'),
        win32.join(programFiles, 'OpenCode', 'opencode-cli.exe'),
      );
    }
    const appData = lookupEnvValueCI(env, 'appdata');
    if (appData) out.push(win32.join(appData, 'npm', 'opencode.cmd'));
    return out;
  }
  if (platform === 'darwin') {
    return [
      posix.join(home, '.opencode', 'bin', 'opencode'),
      posix.join(home, '.local', 'bin', 'opencode'),
      '/opt/homebrew/bin/opencode',
      '/usr/local/bin/opencode',
      '/Applications/OpenCode.app/Contents/Resources/opencode-cli',
    ];
  }
  return [
    posix.join(home, '.opencode', 'bin', 'opencode'),
    posix.join(home, '.local', 'bin', 'opencode'),
    '/usr/local/bin/opencode',
    '/usr/bin/opencode',
    '/opt/OpenCode/resources/opencode-cli',
    '/opt/opencode/opencode',
  ];
}

function finiteInt(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : null;
}

function addNullable(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return a + b;
}

function extractTextFromMessageContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const chunks: string[] = [];
  for (const item of content) {
    if (typeof item === 'string') {
      chunks.push(item);
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      if (rec.type === 'text' && typeof rec.text === 'string') {
        chunks.push(rec.text);
      }
    }
  }
  return chunks.join('');
}

function parseUsageRecord(raw: unknown, mode: 'anthropic_distinct' | 'inclusive_input'): ObservedUsage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const u = raw as Record<string, unknown>;
  const rawInput = finiteInt(u.input_tokens ?? u.input ?? u.prompt_tokens);
  const rawOutput = finiteInt(u.output_tokens ?? u.output ?? u.completion_tokens);
  const cacheRead = finiteInt(
    u.cache_read_input_tokens ??
      u.cached_input_tokens ??
      (u.cache && typeof u.cache === 'object' && !Array.isArray(u.cache)
        ? (u.cache as Record<string, unknown>).read
        : undefined),
  );
  const cacheCreate = finiteInt(
    u.cache_creation_input_tokens ??
      (u.cache && typeof u.cache === 'object' && !Array.isArray(u.cache)
        ? (u.cache as Record<string, unknown>).write
        : undefined),
  );
  const explicitTotal = finiteInt(u.total_tokens ?? u.total);
  if (rawInput === null && rawOutput === null && cacheRead === null && explicitTotal === null) {
    return null;
  }
  const inputTokens =
    mode === 'anthropic_distinct' && rawInput !== null
      ? rawInput + (cacheRead ?? 0) + (cacheCreate ?? 0)
      : rawInput;
  const totalTokens =
    explicitTotal ??
    (inputTokens !== null || rawOutput !== null ? (inputTokens ?? 0) + (rawOutput ?? 0) : null);
  return {
    input_tokens: inputTokens,
    output_tokens: rawOutput,
    cached_input_tokens: cacheRead,
    total_tokens: totalTokens,
    meter_source: 'native',
  };
}

function mergeUsage(prev: ObservedUsage | null, next: ObservedUsage | null): ObservedUsage | null {
  if (!next) return prev;
  if (!prev) return next;
  const input = addNullable(prev.input_tokens, next.input_tokens);
  const output = addNullable(prev.output_tokens, next.output_tokens);
  const cached = addNullable(prev.cached_input_tokens, next.cached_input_tokens);
  const total = addNullable(prev.total_tokens, next.total_tokens);
  return {
    input_tokens: input,
    output_tokens: output,
    cached_input_tokens: cached,
    total_tokens: total,
    meter_source: 'native',
  };
}

export function inspectStreamJsonLine(rawLine: string): CliWorkerStreamLineAudit {
  const line = rawLine.trim();
  if (!line) return { tool_events: 0, error_message: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { tool_events: 0, error_message: null };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { tool_events: 0, error_message: null };
  }
  const rec = parsed as Record<string, unknown>;
  let toolEvents = 0;
  let errorMessage: string | null = null;
  if (rec.type === 'tool_use' || rec.type === 'tool_result' || rec.type === 'tool') {
    toolEvents += 1;
  }
  if (rec.type === 'assistant' || rec.role === 'assistant') {
    const msgObj =
      rec.message && typeof rec.message === 'object' && !Array.isArray(rec.message)
        ? (rec.message as Record<string, unknown>)
        : rec;
    const content = msgObj.content;
    if (Array.isArray(content)) {
      for (const item of content) {
        if (item && typeof item === 'object' && (item as Record<string, unknown>).type === 'tool_use') {
          toolEvents += 1;
        }
      }
    }
  }
  if (rec.type === 'error' || rec.is_error === true) {
    const errField = rec.error;
    const errText =
      typeof errField === 'string'
        ? errField
        : errField && typeof errField === 'object' && typeof (errField as Record<string, unknown>).message === 'string'
          ? String((errField as Record<string, unknown>).message)
          : typeof rec.message === 'string'
            ? rec.message
            : typeof rec.result === 'string'
              ? rec.result
              : 'Worker CLI reported an error event.';
    errorMessage = errText.trim() || 'Worker CLI reported an error event.';
  }
  return { tool_events: toolEvents, error_message: errorMessage };
}

export function inspectOpenCodeJsonLine(rawLine: string): CliWorkerStreamLineAudit {
  const line = rawLine.trim();
  if (!line) return { tool_events: 0, error_message: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { tool_events: 0, error_message: null };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { tool_events: 0, error_message: null };
  }
  const rec = parsed as Record<string, unknown>;
  const part =
    rec.part && typeof rec.part === 'object' && !Array.isArray(rec.part)
      ? (rec.part as Record<string, unknown>)
      : null;
  const evType = typeof rec.type === 'string' ? rec.type : '';
  const partType = typeof part?.type === 'string' ? part.type : '';
  let toolEvents = 0;
  let errorMessage: string | null = null;
  if (
    evType === 'tool_use' ||
    evType === 'tool' ||
    evType === 'patch' ||
    partType === 'tool' ||
    partType === 'tool-invocation' ||
    partType === 'patch'
  ) {
    toolEvents += 1;
  }
  if (evType === 'error' || partType === 'error') {
    const errObj = rec.error ?? part?.error;
    const errText =
      typeof errObj === 'string'
        ? errObj
        : errObj && typeof errObj === 'object' && typeof (errObj as Record<string, unknown>).message === 'string'
          ? String((errObj as Record<string, unknown>).message)
          : typeof rec.message === 'string'
            ? rec.message
            : 'OpenCode worker reported an error event.';
    errorMessage = errText.trim() || 'OpenCode worker reported an error event.';
  }
  return { tool_events: toolEvents, error_message: errorMessage };
}

export const MAX_RETAINED_STREAM_TEXT_BYTES = 512 * 1024;
export const MAX_STRUCTURED_OUTPUT_BYTES = 4 * 1024 * 1024;

/** Return the tail suffix of `text` fitting within `maxBytes` UTF-8 bytes without splitting any multi-byte character or surrogate pair. */
function tailUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const buf = Buffer.from(text, 'utf8');
  let offset = buf.length - maxBytes;
  // UTF-8 continuation bytes always match 10xxxxxx; advancing past them lands on a valid Unicode scalar boundary.
  while (offset < buf.length && (buf[offset]! & 0xc0) === 0x80) {
    offset += 1;
  }
  return buf.subarray(offset).toString('utf8');
}

interface BoundedUtf8TextBuffer {
  append(next: string): void;
  hasContent(): boolean;
  isTruncated(): boolean;
  evictedBytes(): number;
  text(): string;
}

/** O(1)-amortized head-indexed deque retaining the trailing `maxBytes` UTF-8 bytes of streamed text chunks (including joiner bytes). */
function createBoundedUtf8TextBuffer(maxBytes: number, joiner: string): BoundedUtf8TextBuffer {
  const joinerBytes = Buffer.byteLength(joiner, 'utf8');
  let chunks: Array<{ text: string; bytes: number }> = [];
  let head = 0;
  let sumBytes = 0;
  let totalFedBytes = 0;
  let evictedByteCount = 0;
  let truncated = false;

  const compactIfNeeded = (): void => {
    if (head >= 1024 && head * 2 >= chunks.length) {
      chunks = chunks.slice(head);
      head = 0;
    }
  };

  return {
    append(next: string): void {
      if (!next) return;
      const nextBytes = Buffer.byteLength(next, 'utf8');
      const addedJoiner = chunks.length > head ? joinerBytes : 0;
      totalFedBytes += addedJoiner + nextBytes;

      if (nextBytes > maxBytes) {
        truncated = true;
        chunks = [];
        head = 0;
        sumBytes = 0;
        const trimmed = tailUtf8Bytes(next, maxBytes);
        const trimmedBytes = Buffer.byteLength(trimmed, 'utf8');
        if (trimmedBytes > 0) {
          chunks.push({ text: trimmed, bytes: trimmedBytes });
          sumBytes = trimmedBytes;
        }
        evictedByteCount = totalFedBytes - trimmedBytes;
        return;
      }

      chunks.push({ text: next, bytes: nextBytes });
      sumBytes += nextBytes;

      while (chunks.length - head > 1) {
        const count = chunks.length - head;
        const totalBytes = sumBytes + (count - 1) * joinerBytes;
        if (totalBytes <= maxBytes) break;
        truncated = true;
        const overflow = totalBytes - maxBytes;
        const first = chunks[head]!;
        if (first.bytes <= overflow + joinerBytes) {
          sumBytes -= first.bytes;
          evictedByteCount += first.bytes + joinerBytes;
          head += 1;
        } else {
          const keepBytes = first.bytes - overflow;
          const trimmed = tailUtf8Bytes(first.text, keepBytes);
          const trimmedBytes = Buffer.byteLength(trimmed, 'utf8');
          sumBytes -= first.bytes;
          if (trimmedBytes === 0) {
            evictedByteCount += first.bytes + joinerBytes;
            head += 1;
          } else {
            evictedByteCount += first.bytes - trimmedBytes;
            chunks[head] = { text: trimmed, bytes: trimmedBytes };
            sumBytes += trimmedBytes;
          }
          break;
        }
      }
      compactIfNeeded();
    },

    hasContent(): boolean {
      return chunks.length > head;
    },

    isTruncated(): boolean {
      return truncated;
    },

    evictedBytes(): number {
      return evictedByteCount;
    },

    text(): string {
      if (chunks.length <= head) return '';
      if (chunks.length - head === 1) return chunks[head]!.text;
      const parts: string[] = [];
      for (let i = head; i < chunks.length; i += 1) {
        parts.push(chunks[i]!.text);
      }
      return parts.join(joiner);
    },
  };
}

interface StructuredStreamTracker {
  append(next: string): void;
  extract(): { structuredOutput: Record<string, unknown> | null; structuredOutputTruncated: boolean };
}

/** Tracks exact UTF-8 byte boundaries of top-level JSON-like `{ ... }` objects across streamed chunks so
 * a >4 MiB split JSON object whose opening `{` was evicted is strictly rejected instead of silently
 * extracting an inner nested object, while non-JSON prose blocks like `function demo() { const x = 1; }`
 * or unmatched `{` in prose never mask a subsequent JSON object or trigger false truncation failures.
 * Guarantees exact chunk-boundary invariance across single-event and multi-chunk delivery. */
function createStructuredStreamTracker(maxBytes: number): StructuredStreamTracker {
  const buf = createBoundedUtf8TextBuffer(maxBytes, '');
  let totalBytes = 0;
  let braceDepth = 0;
  let inJsonString = false;
  let jsonEscaped = false;
  let currentObjStartByte = -1;
  let currentObjJsonLike: 'none' | 'pending' | 'yes' = 'none';
  let closedStarts: number[] = [];
  let closedEnds: number[] = [];
  let closedHead = 0;
  let lastOversizedObjEndByte = -1;

  const pruneEvictedClosedObjs = (evicted: number): void => {
    while (closedHead < closedEnds.length && closedEnds[closedHead]! < evicted) {
      closedHead += 1;
    }
    if (closedHead >= 4096 && closedHead * 2 >= closedEnds.length) {
      closedStarts = closedStarts.slice(closedHead);
      closedEnds = closedEnds.slice(closedHead);
      closedHead = 0;
    }
  };

  const scanChunkBraces = (txt: string): void => {
    let bytePos = totalBytes;
    const len = txt.length;
    for (let i = 0; i < len; i += 1) {
      const code = txt.charCodeAt(i);
      if (code < 0x80) {
        if (inJsonString) {
          if (jsonEscaped) {
            jsonEscaped = false;
          } else if (code === 0x5c) { // '\\'
            jsonEscaped = true;
          } else if (code === 0x22) { // '"'
            inJsonString = false;
          }
        } else {
          if (braceDepth === 1 && currentObjJsonLike === 'pending') {
            if (code === 0x20 || code === 0x09 || code === 0x0d || code === 0x0a) {
              // whitespace between `{` and first token
            } else if (code === 0x22 || code === 0x7d) { // `"` or `}` -> valid JSON object start
              currentObjJsonLike = 'yes';
            } else {
              // Immediately abandon non-JSON `{` (e.g. `if (x) {` or `function demo() {`) so an
              // unmatched prose brace can never swallow a subsequent real top-level JSON object.
              braceDepth = 0;
              currentObjStartByte = -1;
              currentObjJsonLike = 'none';
            }
          }
          if (code === 0x7b) { // '{'
            if (braceDepth === 0) {
              currentObjStartByte = bytePos;
              currentObjJsonLike = 'pending';
            }
            braceDepth += 1;
          } else if (code === 0x7d) { // '}'
            if (braceDepth > 0) {
              braceDepth -= 1;
              if (braceDepth === 0 && currentObjStartByte >= 0) {
                if (currentObjJsonLike === 'yes') {
                  const spanBytes = bytePos - currentObjStartByte + 1;
                  if (spanBytes > maxBytes) {
                    lastOversizedObjEndByte = Math.max(lastOversizedObjEndByte, bytePos);
                  } else {
                    closedStarts.push(currentObjStartByte);
                    closedEnds.push(bytePos);
                  }
                }
                currentObjStartByte = -1;
                currentObjJsonLike = 'none';
              }
            }
          } else if (code === 0x22 && braceDepth > 0) { // '"'
            inJsonString = true;
          }
        }
        bytePos += 1;
      } else if (code < 0x800) {
        if (inJsonString && jsonEscaped) {
          jsonEscaped = false;
        } else if (!inJsonString && braceDepth === 1 && currentObjJsonLike === 'pending') {
          braceDepth = 0;
          currentObjStartByte = -1;
          currentObjJsonLike = 'none';
        }
        bytePos += 2;
      } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
        const nextCode = txt.charCodeAt(i + 1);
        if (inJsonString && jsonEscaped) {
          jsonEscaped = false;
        } else if (!inJsonString && braceDepth === 1 && currentObjJsonLike === 'pending') {
          braceDepth = 0;
          currentObjStartByte = -1;
          currentObjJsonLike = 'none';
        }
        if (nextCode >= 0xdc00 && nextCode <= 0xdfff) {
          i += 1;
          bytePos += 4;
        } else {
          bytePos += 3;
        }
      } else {
        if (inJsonString && jsonEscaped) {
          jsonEscaped = false;
        } else if (!inJsonString && braceDepth === 1 && currentObjJsonLike === 'pending') {
          braceDepth = 0;
          currentObjStartByte = -1;
          currentObjJsonLike = 'none';
        }
        bytePos += 3;
      }
    }
    totalBytes = bytePos;
  };

  return {
    append(next: string): void {
      if (!next) return;
      buf.append(next);
      scanChunkBraces(next);
      pruneEvictedClosedObjs(buf.evictedBytes());
    },

    extract() {
      if (!buf.isTruncated()) {
        const source = buf.text();
        return {
          structuredOutput: source.trim() ? extractLastJsonObject(source) : null,
          structuredOutputTruncated: false,
        };
      }
      const evicted = buf.evictedBytes();
      pruneEvictedClosedObjs(evicted);
      const openObjTruncated =
        braceDepth > 0 &&
        currentObjJsonLike === 'yes' &&
        currentObjStartByte >= 0 &&
        currentObjStartByte < evicted;
      if (openObjTruncated) {
        return {
          structuredOutput: null,
          structuredOutputTruncated: true,
        };
      }
      // Because retained closed JSON-like spans are disjoint and sorted by end byte, any span straddling
      // `evicted` (`start < evicted <= end`) must sit at `closedHead`.
      const straddlingObjEnd =
        closedHead < closedStarts.length &&
        closedStarts[closedHead]! < evicted &&
        closedEnds[closedHead]! >= evicted
          ? closedEnds[closedHead]!
          : -1;
      const hadOversizedTopLevelObj = lastOversizedObjEndByte >= 0;
      const hadTruncatedTopLevelObj = straddlingObjEnd >= 0 || hadOversizedTopLevelObj;
      // Only inspect retained bytes strictly after any earlier oversized or still-straddling JSON-like `{ ... }`
      // object so inner nested objects can never be promoted, while a genuine complete valid top-level JSON object
      // emitted afterwards can still supersede an earlier oversized object. Ordinary prose like `{file}` or a
      // trailing JSON array yields null and preserves truncation.
      const effectiveBlockedEnd = Math.max(lastOversizedObjEndByte, straddlingObjEnd);
      const safeStartByte = Math.max(evicted, effectiveBlockedEnd + 1);
      const rawTail = buf.text();
      const sliceOffset = safeStartByte - evicted;
      const safeTail =
        rawTail && sliceOffset < Buffer.byteLength(rawTail, 'utf8')
          ? (sliceOffset > 0
              ? Buffer.from(rawTail, 'utf8').subarray(sliceOffset).toString('utf8')
              : rawTail)
          : '';
      const parsedAfter = safeTail.trim() ? extractLastJsonObject(safeTail) : null;
      if (parsedAfter !== null) {
        return {
          structuredOutput: parsedAfter,
          structuredOutputTruncated: false,
        };
      }
      return {
        structuredOutput: null,
        structuredOutputTruncated: hadTruncatedTopLevelObj,
      };
    },
  };
}

/** Recognize ordinary human-readable log prefixes like `[INFO] starting CLI` or `[2026-12-27] init`
 * emitted before the first JSONL event, while still rejecting broken JSON arrays (`[{"a":1`, `["x`, `[1,2`). */
function looksLikePreStreamBracketLogPrefix(line: string): boolean {
  if (!line.startsWith('[')) return false;
  const closeIdx = line.indexOf(']');
  if (closeIdx < 2 || closeIdx > 64) return false;
  for (let i = 1; i < closeIdx; i += 1) {
    const ch = line[i]!;
    if (ch === '{' || ch === '}' || ch === '"' || ch === ',' || ch === '[') {
      return false;
    }
  }
  const rest = line.slice(closeIdx + 1).trim();
  return rest.length > 0;
}

function isSuspiciousMalformedJsonlLine(line: string, eventCount: number): boolean {
  if (eventCount > 0) return true;
  if (line.startsWith('{')) return true;
  if (line.startsWith('[')) return !looksLikePreStreamBracketLogPrefix(line);
  return false;
}

/** Stateful incremental JSONL parser for Claude/Grok stream-json outputs.
 * Enforces exact UTF-8 byte budgets (512 KiB display cache, 4 MiB structured-output buffer),
 * extracts terminal `structured_output` before display trimming, and flags malformed JSONL lines. */
export function createStreamJsonWorkerParser(
  usageMode: 'anthropic_distinct' | 'inclusive_input',
): CliWorkerStreamParser {
  let eventCount = 0;
  let malformedLineCount = 0;
  let toolEvents = 0;
  let nativeSessionId: string | null = null;
  let nativeTurnId: string | null = null;
  let sawResultText = false;
  let resultText: string | null = null;
  let resultDisplayTruncated = false;
  let resultStructured: Record<string, unknown> | null = null;
  const assistantDisplayBuf = createBoundedUtf8TextBuffer(MAX_RETAINED_STREAM_TEXT_BYTES, '');
  const assistantStructuredTracker = createStructuredStreamTracker(MAX_STRUCTURED_OUTPUT_BYTES);
  let usage: ObservedUsage | null = null;
  let errorMessage: string | null = null;

  const appendAssistantText = (txt: string): void => {
    assistantDisplayBuf.append(txt);
    if (!sawResultText) {
      assistantStructuredTracker.append(txt);
    }
  };

  return {
    feedLine(rawLine: string): void {
      const line = rawLine.trim();
      if (!line) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        if (isSuspiciousMalformedJsonlLine(line, eventCount)) {
          malformedLineCount += 1;
        }
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        if (isSuspiciousMalformedJsonlLine(line, eventCount)) {
          malformedLineCount += 1;
        }
        return;
      }
      const rec = parsed as Record<string, unknown>;
      eventCount += 1;

      const sid = rec.session_id ?? rec.sessionId ?? rec.sessionID;
      if (typeof sid === 'string' && sid.trim()) nativeSessionId = sid.trim();
      const tid = rec.turn_id ?? rec.message_id ?? rec.messageID ?? rec.uuid;
      if (typeof tid === 'string' && tid.trim()) nativeTurnId = tid.trim();

      if (rec.type === 'tool_use' || rec.type === 'tool_result' || rec.type === 'tool') {
        toolEvents += 1;
      }

      if (rec.type === 'error' || rec.is_error === true) {
        const errField = rec.error;
        const errText =
          typeof errField === 'string'
            ? errField
            : errField && typeof errField === 'object' && typeof (errField as Record<string, unknown>).message === 'string'
              ? String((errField as Record<string, unknown>).message)
              : typeof rec.message === 'string'
                ? rec.message
                : typeof rec.result === 'string'
                  ? rec.result
                  : 'Worker CLI reported an error event.';
        errorMessage = errText.trim() || 'Worker CLI reported an error event.';
      }

      if (rec.type === 'result') {
        if (typeof rec.result === 'string' && rec.result.trim()) {
          sawResultText = true;
          resultStructured = extractLastJsonObject(rec.result);
          const resBytes = Buffer.byteLength(rec.result, 'utf8');
          resultDisplayTruncated = resBytes > MAX_RETAINED_STREAM_TEXT_BYTES;
          resultText = resultDisplayTruncated
            ? tailUtf8Bytes(rec.result, MAX_RETAINED_STREAM_TEXT_BYTES)
            : rec.result;
        }
        const resUsage = parseUsageRecord(rec.usage, usageMode);
        if (resUsage) usage = resUsage;
        return;
      }

      if (rec.type === 'assistant' || rec.role === 'assistant') {
        const msgObj =
          rec.message && typeof rec.message === 'object' && !Array.isArray(rec.message)
            ? (rec.message as Record<string, unknown>)
            : rec;
        const content = msgObj.content;
        if (Array.isArray(content)) {
          for (const item of content) {
            if (item && typeof item === 'object' && (item as Record<string, unknown>).type === 'tool_use') {
              toolEvents += 1;
            }
          }
        }
        const txt = extractTextFromMessageContent(content);
        if (txt) appendAssistantText(txt);
        const msgUsage = parseUsageRecord(msgObj.usage ?? rec.usage, usageMode);
        if (msgUsage && resultText === null) {
          usage = mergeUsage(usage, msgUsage);
        }
        return;
      }

      if (typeof rec.text === 'string' && rec.text.length > 0 && rec.type !== 'system' && rec.type !== 'user') {
        appendAssistantText(rec.text);
      } else if (typeof rec.delta === 'string' && rec.delta.length > 0) {
        appendAssistantText(rec.delta);
      }

      const topUsage = parseUsageRecord(rec.usage, usageMode);
      if (topUsage && resultText === null) {
        usage = mergeUsage(usage, topUsage);
      }
    },

    finalize(rawStdoutFallback: string): CliWorkerParsedOutput {
      let outputText = '';
      let outputTextTruncated = false;
      let structuredOutput: Record<string, unknown> | null = null;
      let structuredOutputTruncated = false;

      if (sawResultText && resultText !== null) {
        outputText = resultText;
        outputTextTruncated = resultDisplayTruncated;
        structuredOutput = resultStructured;
      } else if (assistantDisplayBuf.hasContent()) {
        const rawAssistantText = assistantDisplayBuf.text();
        outputText = rawAssistantText.trim() ? rawAssistantText : '';
        outputTextTruncated = assistantDisplayBuf.isTruncated();
        const extracted = assistantStructuredTracker.extract();
        structuredOutput = extracted.structuredOutput;
        structuredOutputTruncated = extracted.structuredOutputTruncated;
      } else if (eventCount === 0) {
        if (rawStdoutFallback.trim()) {
          const rawBytes = Buffer.byteLength(rawStdoutFallback, 'utf8');
          outputTextTruncated = rawBytes > MAX_RETAINED_STREAM_TEXT_BYTES;
          outputText = outputTextTruncated
            ? tailUtf8Bytes(rawStdoutFallback, MAX_RETAINED_STREAM_TEXT_BYTES)
            : rawStdoutFallback;
          structuredOutput = extractLastJsonObject(rawStdoutFallback);
        }
      }

      return {
        output_text: outputText,
        structured_output: structuredOutput,
        usage,
        native_session_id: nativeSessionId,
        native_turn_id: nativeTurnId,
        error_message: errorMessage,
        tool_events_observed: toolEvents,
        event_count: eventCount,
        output_text_truncated: outputTextTruncated,
        structured_output_truncated: structuredOutputTruncated,
        malformed_line_count: malformedLineCount,
      };
    },
  };
}

/** Stateful incremental JSONL parser for OpenCode `--format json` outputs.
 * Enforces exact UTF-8 byte budgets (512 KiB display cache, 4 MiB structured-output buffer),
 * extracts terminal `structured_output` before display trimming, and flags malformed JSONL lines. */
export function createOpenCodeWorkerStreamParser(): CliWorkerStreamParser {
  let eventCount = 0;
  let malformedLineCount = 0;
  let toolEvents = 0;
  let nativeSessionId: string | null = null;
  let nativeTurnId: string | null = null;
  const textDisplayBuf = createBoundedUtf8TextBuffer(MAX_RETAINED_STREAM_TEXT_BYTES, '');
  const textStructuredTracker = createStructuredStreamTracker(MAX_STRUCTURED_OUTPUT_BYTES);
  let usage: ObservedUsage | null = null;
  let errorMessage: string | null = null;

  return {
    feedLine(rawLine: string): void {
      const line = rawLine.trim();
      if (!line) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        if (isSuspiciousMalformedJsonlLine(line, eventCount)) {
          malformedLineCount += 1;
        }
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        if (isSuspiciousMalformedJsonlLine(line, eventCount)) {
          malformedLineCount += 1;
        }
        return;
      }
      const rec = parsed as Record<string, unknown>;
      eventCount += 1;

      const part =
        rec.part && typeof rec.part === 'object' && !Array.isArray(rec.part)
          ? (rec.part as Record<string, unknown>)
          : null;

      const sid = rec.sessionID ?? part?.sessionID ?? rec.session_id;
      if (typeof sid === 'string' && sid.trim()) nativeSessionId = sid.trim();
      const mid = rec.messageID ?? part?.messageID ?? rec.message_id;
      if (typeof mid === 'string' && mid.trim()) nativeTurnId = mid.trim();

      const evType = typeof rec.type === 'string' ? rec.type : '';
      const partType = typeof part?.type === 'string' ? part.type : '';

      if (
        evType === 'tool_use' ||
        evType === 'tool' ||
        evType === 'patch' ||
        partType === 'tool' ||
        partType === 'tool-invocation' ||
        partType === 'patch'
      ) {
        toolEvents += 1;
      }

      if (evType === 'error' || partType === 'error') {
        const errObj = rec.error ?? part?.error;
        const errText =
          typeof errObj === 'string'
            ? errObj
            : errObj && typeof errObj === 'object' && typeof (errObj as Record<string, unknown>).message === 'string'
              ? String((errObj as Record<string, unknown>).message)
              : typeof rec.message === 'string'
                ? rec.message
                : 'OpenCode worker reported an error event.';
        errorMessage = errText.trim() || 'OpenCode worker reported an error event.';
        return;
      }

      if (evType === 'text' || partType === 'text') {
        const txt = typeof part?.text === 'string' ? part.text : typeof rec.text === 'string' ? rec.text : '';
        if (txt) {
          textDisplayBuf.append(txt);
          textStructuredTracker.append(txt);
        }
        return;
      }

      if (evType === 'step_finish' || partType === 'step-finish') {
        const stepUsage = parseUsageRecord(part?.tokens ?? rec.tokens ?? rec.usage, 'anthropic_distinct');
        if (stepUsage) usage = mergeUsage(usage, stepUsage);
      }
    },

    finalize(rawStdoutFallback: string): CliWorkerParsedOutput {
      let outputText = '';
      let outputTextTruncated = false;
      let structuredOutput: Record<string, unknown> | null = null;
      let structuredOutputTruncated = false;

      if (textDisplayBuf.hasContent()) {
        const rawText = textDisplayBuf.text();
        outputText = rawText.trim() ? rawText : '';
        outputTextTruncated = textDisplayBuf.isTruncated();
        const extracted = textStructuredTracker.extract();
        structuredOutput = extracted.structuredOutput;
        structuredOutputTruncated = extracted.structuredOutputTruncated;
      } else if (eventCount === 0) {
        if (rawStdoutFallback.trim()) {
          const rawBytes = Buffer.byteLength(rawStdoutFallback, 'utf8');
          outputTextTruncated = rawBytes > MAX_RETAINED_STREAM_TEXT_BYTES;
          outputText = outputTextTruncated
            ? tailUtf8Bytes(rawStdoutFallback, MAX_RETAINED_STREAM_TEXT_BYTES)
            : rawStdoutFallback;
          structuredOutput = extractLastJsonObject(rawStdoutFallback);
        }
      }

      return {
        output_text: outputText,
        structured_output: structuredOutput,
        usage,
        native_session_id: nativeSessionId,
        native_turn_id: nativeTurnId,
        error_message: errorMessage,
        tool_events_observed: toolEvents,
        event_count: eventCount,
        output_text_truncated: outputTextTruncated,
        structured_output_truncated: structuredOutputTruncated,
        malformed_line_count: malformedLineCount,
      };
    },
  };
}

export function parseStreamJsonWorkerOutput(
  rawStdout: string,
  usageMode: 'anthropic_distinct' | 'inclusive_input',
): CliWorkerParsedOutput {
  const parser = createStreamJsonWorkerParser(usageMode);
  for (const line of rawStdout.split(/\r?\n/)) {
    parser.feedLine(line);
  }
  return parser.finalize(rawStdout);
}

export function parseOpenCodeWorkerJsonOutput(rawStdout: string): CliWorkerParsedOutput {
  const parser = createOpenCodeWorkerStreamParser();
  for (const line of rawStdout.split(/\r?\n/)) {
    parser.feedLine(line);
  }
  return parser.finalize(rawStdout);
}

const GROK_WORKER_DISABLED_FEATURES = [
  'MEMORY',
  'SUBAGENTS',
  'GOAL',
  'WORKFLOWS',
  'WEB_FETCH',
  'LSP_TOOLS',
  'SANDBOX_AUTO_ALLOW_BASH',
  'TURN_SUMMARY',
  'TITLE_REFRESH',
  'AUTO_WAKE',
  'SESSION_RECAP',
  'SESSION_SEARCH',
  'PROMPT_SUGGESTIONS',
  'CAMPAIGNS',
] as const;

const GROK_DISABLED_HOST_IMPORTS = ['CLAUDE', 'CURSOR', 'CODEX'] as const;
const GROK_DISABLED_HOST_PARTS = ['SKILLS', 'RULES', 'AGENTS', 'MCPS', 'HOOKS', 'SESSIONS'] as const;

export const CLAUDE_WORKER_DIALECT: CliWorkerDialect = {
  id: 'claude',
  default_adapter_id: 'claude-cli',
  family: 'claude',
  display_name: 'Claude Code CLI Worker (Isolated Workspace)',
  display_name_zh: 'Claude Code CLI 写手（工作区隔离）',
  default_model: 'claude-sonnet-5-5',
  binary_names: ['claude'],
  extra_search_paths: claudeExtraSearchPaths,
  version_argv: ['--version'],
  help_argv: ['--help'],
  required_help_tokens: [
    '--output-format',
    '--permission-mode',
    '--strict-mcp-config',
    '--mcp-config',
    '--no-session-persistence',
    '--tools',
    '--safe-mode',
    '--restricted',
    '--permission-prompts',
  ],
  prompt_delivery: 'stdin',
  assess_version: assessClaudeAutonomousVersion,
  build_env: (ctx) => {
    const out: NodeJS.ProcessEnv = {
      ...ctx.base_env,
      DISABLE_AUTOUPDATER: '1',
      DISABLE_TELEMETRY: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
      CLAUDE_CODE_ENABLE_TASKS: 'false',
      ENABLE_TOOL_SEARCH: 'false',
      CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
    };
    for (const k of [
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'ANTHROPIC_BASE_URL',
      'CLAUDE_CODE_USE_BEDROCK',
      'CLAUDE_CODE_USE_VERTEX',
      'CLAUDE_CODE_USE_FOUNDRY',
    ]) {
      delete out[k];
    }
    for (const k of Object.keys(out)) {
      if (k === 'CLAUDECODE' || k.startsWith('CLAUDE_CODE_ENTRYPOINT') || k.startsWith('CLAUDE_CODE_SSE_PORT')) {
        delete out[k];
      }
    }
    return out;
  },
  build_argv: (request, ctx) => {
    for (const requiredOpt of ['--safe-mode', '--restricted', '--permission-prompts', '--tools'] as const) {
      if (!hasHelpOptionToken(ctx.help_output, requiredOpt)) {
        throw new ProtocolError(
          'UNSUPPORTED_CAPABILITY',
          `Claude CLI does not advertise ${requiredOpt} required for fail-closed isolated execution.`,
        );
      }
    }
    const argv: string[] = [
      '-p',
      '--safe-mode',
      '--restricted',
      '--strict-mcp-config',
      '--mcp-config',
      '{"mcpServers":{}}',
      '--no-session-persistence',
      '--permission-prompts',
      'none',
      '--output-format',
      'stream-json',
      '--verbose',
    ];
    if (hasHelpOptionToken(ctx.help_output, '--no-chrome')) argv.push('--no-chrome');
    if (hasHelpOptionToken(ctx.help_output, '--disable-slash-commands')) argv.push('--disable-slash-commands');
    if (hasHelpOptionToken(ctx.help_output, '--setting-sources')) argv.push('--setting-sources', '');
    if (hasHelpOptionToken(ctx.help_output, '--session-id')) argv.push('--session-id', ctx.session_id);
    if (request.mode === 'readOnly') {
      argv.push('--tools', '', '--permission-mode', 'dontAsk');
      if (hasHelpOptionToken(ctx.help_output, '--max-turns')) argv.push('--max-turns', '1');
    } else {
      argv.push('--tools', 'Read,Edit,Write,Glob,Grep', '--permission-mode', 'acceptEdits');
      if (hasHelpOptionToken(ctx.help_output, '--disallowedTools')) {
        argv.push('--disallowedTools', 'Bash,WebFetch,WebSearch,Agent,CronCreate,SendMessage');
      } else if (hasHelpOptionToken(ctx.help_output, '--disallowed-tools')) {
        argv.push('--disallowed-tools', 'Bash,WebFetch,WebSearch,Agent,CronCreate,SendMessage');
      }
    }
    const model = sanitizeCliFlagValue(request.model, 'model') ?? ctx.default_model;
    if (model && model !== 'default' && model !== 'auto') {
      argv.push('--model', model);
    }
    const effort = sanitizeCliFlagValue(request.reasoning_effort, 'reasoning_effort');
    if (effort && hasHelpOptionToken(ctx.help_output, '--effort')) {
      argv.push('--effort', effort);
    }
    return argv;
  },
  parse_output: (rawStdout) => parseStreamJsonWorkerOutput(rawStdout, 'anthropic_distinct'),
  inspect_stream_line: inspectStreamJsonLine,
  create_stream_parser: () => createStreamJsonWorkerParser('anthropic_distinct'),
};

export const GROK_WORKER_DIALECT: CliWorkerDialect = {
  id: 'grok',
  default_adapter_id: 'grok-cli',
  family: 'grok',
  display_name: 'Grok Build CLI Worker (Isolated Workspace)',
  display_name_zh: 'Grok Build (Grok) CLI 写手（工作区隔离）',
  default_model: 'grok-4.7',
  binary_names: ['grok'],
  extra_search_paths: grokExtraSearchPaths,
  version_argv: ['version'],
  fallback_version_argv: ['--version'],
  help_argv: ['--help'],
  required_help_tokens: [
    '--permission-mode',
    '--sandbox',
    '--tools',
    '--disallowed-tools',
    '--allow',
    '--deny',
    '--no-plan',
    '--no-subagents',
    '--disable-web-search',
    '--output-format',
    '--prompt-file',
    '--cwd',
  ],
  prompt_delivery: 'prompt_file',
  needs_empty_overlay_config: true,
  assess_version: assessGrokAutonomousVersion,
  build_env: (ctx) => {
    const out: NodeJS.ProcessEnv = {
      ...ctx.base_env,
      GROK_DISABLE_AUTOUPDATER: '1',
      GROK_DEFAULT_SELECTED_PERMISSION: 'reject',
    };
    delete out.XAI_API_KEY;
    if (ctx.overlay_config_path) {
      out.GROK_CONFIG_PATH = ctx.overlay_config_path;
    }
    if (ctx.mode === 'readOnly') {
      out.GROK_WRITE_FILE = '0';
    }
    for (const suffix of GROK_WORKER_DISABLED_FEATURES) {
      out[`GROK_${suffix}`] = '0';
    }
    for (const host of GROK_DISABLED_HOST_IMPORTS) {
      for (const part of GROK_DISABLED_HOST_PARTS) {
        out[`GROK_${host}_${part}_ENABLED`] = '0';
      }
    }
    return out;
  },
  build_argv: (request, ctx) => {
    if (!ctx.prompt_file_path) {
      throw new ProtocolError('INVALID_ARGUMENT', 'Grok worker dialect requires a materialized prompt_file_path.');
    }
    const argv: string[] = [];
    if (hasHelpOptionToken(ctx.help_output, '--no-auto-update')) {
      argv.push('--no-auto-update');
    }
    if (request.mode === 'readOnly') {
      if (
        !hasHelpOptionToken(ctx.help_output, '--tools') ||
        !hasHelpOptionToken(ctx.help_output, '--disallowed-tools') ||
        !hasHelpOptionToken(ctx.help_output, '--deny')
      ) {
        throw new ProtocolError(
          'UNSUPPORTED_CAPABILITY',
          'Grok CLI does not advertise --tools/--disallowed-tools/--deny required for fail-closed readOnly execution.',
        );
      }
      argv.push(
        '--permission-mode',
        'dontAsk',
        '--sandbox',
        'read-only',
        '--tools',
        'read_file',
        '--disallowed-tools',
        'read_file,search_tool,use_tool',
        '--deny',
        '*',
        '--max-turns',
        '1',
      );
    } else {
      // Built-in Grok profiles are off | workspace | devbox | read-only | strict (never workspace-write).
      // Combine kernel-enforced `strict` sandbox with `dontAsk` workspace-only `./**` allowlist + file-only tools
      // + explicit shell/web/MCP/subagent denial so outside writes (including /tmp) and child network are blocked on all OSes.
      argv.push(
        '--permission-mode',
        'dontAsk',
        '--sandbox',
        'strict',
        '--tools',
        'read_file,list_dir,grep,write,search_replace',
        '--disallowed-tools',
        'run_terminal_cmd,run_terminal_command,web_search,web_fetch,task,spawn_subagent,workflow,use_tool,search_tool,Agent',
        '--allow',
        'Read(./**)',
        '--allow',
        'Edit(./**)',
        '--allow',
        'Write(./**)',
        '--allow',
        'Grep(./**)',
        '--deny',
        'Bash',
        '--deny',
        'WebFetch',
        '--deny',
        'WebSearch',
        '--deny',
        'MCPTool',
      );
    }
    argv.push(
      '--no-plan',
      '--no-subagents',
      '--disable-web-search',
      '--output-format',
      'streaming-messages-json',
    );
    if (hasHelpOptionToken(ctx.help_output, '--verbatim')) {
      argv.push('--verbatim');
    }
    const model = sanitizeCliFlagValue(request.model, 'model') ?? ctx.default_model;
    if (model && model !== 'default' && model !== 'auto') {
      argv.push('--model', model);
    }
    const effort = sanitizeCliFlagValue(request.reasoning_effort, 'reasoning_effort');
    if (effort && hasHelpOptionToken(ctx.help_output, '--reasoning-effort')) {
      argv.push('--reasoning-effort', effort);
    }
    if (hasHelpOptionToken(ctx.help_output, '--session-id')) {
      argv.push('--session-id', ctx.session_id);
    }
    argv.push('--cwd', ctx.safe_workspace, '--prompt-file', ctx.prompt_file_path);
    return argv;
  },
  parse_output: (rawStdout) => parseStreamJsonWorkerOutput(rawStdout, 'inclusive_input'),
  inspect_stream_line: inspectStreamJsonLine,
  create_stream_parser: () => createStreamJsonWorkerParser('inclusive_input'),
};

export const OPENCODE_WORKER_DIALECT: CliWorkerDialect = {
  id: 'opencode',
  default_adapter_id: 'opencode-cli',
  family: 'opencode',
  display_name: 'OpenCode CLI Worker (Isolated Workspace)',
  display_name_zh: 'OpenCode CLI 写手（工作区隔离）',
  default_model: 'anthropic/claude-sonnet-4-6',
  binary_names: ['opencode', 'opencode-cli'],
  extra_search_paths: opencodeExtraSearchPaths,
  version_argv: ['--version'],
  help_argv: ['run', '--help'],
  required_help_tokens: ['--format', '--model'],
  prompt_delivery: 'stdin',
  assess_version: assessOpenCodeAutonomousVersion,
  build_env: (ctx) => {
    const parsedVer = ctx.observed_version_line ? parseOpenCodeAutonomousVersion(ctx.observed_version_line) : null;
    const isV2 =
      (parsedVer !== null && parsedVer.major >= 2) ||
      (typeof ctx.help_output === 'string' && hasHelpOptionToken(ctx.help_output, '--standalone'));
    const isReadOnly = ctx.mode === 'readOnly';
    const v2Config = isReadOnly
      ? {
          automations: false,
          snapshots: false,
          update: 'disable',
          permissions: [{ action: '*', resource: '*', effect: 'deny' }],
          policies: [
            { action: 'tool.use', resource: '*', effect: 'deny' },
            { action: 'mcp.use', resource: '*', effect: 'deny' },
            { action: 'skill.use', resource: '*', effect: 'deny' },
            { action: 'plugin.use', resource: '*', effect: 'deny' },
            { action: 'websearch.use', resource: '*', effect: 'deny' },
          ],
          mcp: { servers: {} },
        }
      : {
          // Strict default-deny allowlist: permit ONLY workspace-local file tools (`read`, `edit`, `write`, `grep`, `glob`, `list`);
          // explicitly deny `shell`/`bash`, `external_directory`, `webfetch`/`websearch`, `browser`, `subagent`/`task`, `skill`, `mcp`, and `.env` reads.
          automations: false,
          snapshots: false,
          update: 'disable',
          permissions: [
            { action: '*', resource: '*', effect: 'deny' },
            { action: 'read', resource: '*', effect: 'allow' },
            { action: 'edit', resource: '*', effect: 'allow' },
            { action: 'write', resource: '*', effect: 'allow' },
            { action: 'grep', resource: '*', effect: 'allow' },
            { action: 'glob', resource: '*', effect: 'allow' },
            { action: 'list', resource: '*', effect: 'allow' },
            { action: 'external_directory', resource: '*', effect: 'deny' },
            { action: 'shell', resource: '*', effect: 'deny' },
            { action: 'bash', resource: '*', effect: 'deny' },
            { action: 'webfetch', resource: '*', effect: 'deny' },
            { action: 'websearch', resource: '*', effect: 'deny' },
            { action: 'browser', resource: '*', effect: 'deny' },
            { action: 'subagent', resource: '*', effect: 'deny' },
            { action: 'task', resource: '*', effect: 'deny' },
            { action: 'skill', resource: '*', effect: 'deny' },
            { action: 'question', resource: '*', effect: 'deny' },
            { action: 'mcp', resource: '*', effect: 'deny' },
            { action: 'opencode_worktree_remove', resource: '*', effect: 'deny' },
            { action: 'read', resource: '*.env', effect: 'deny' },
            { action: 'read', resource: '*.env.*', effect: 'deny' },
          ],
          policies: [
            { action: 'mcp.use', resource: '*', effect: 'deny' },
            { action: 'skill.use', resource: '*', effect: 'deny' },
            { action: 'plugin.use', resource: '*', effect: 'deny' },
            { action: 'websearch.use', resource: '*', effect: 'deny' },
            { action: 'tool.use', resource: 'shell', effect: 'deny' },
            { action: 'tool.use', resource: 'bash', effect: 'deny' },
            { action: 'tool.use', resource: 'webfetch', effect: 'deny' },
            { action: 'tool.use', resource: 'websearch', effect: 'deny' },
            { action: 'tool.use', resource: 'opencode_worktree_*', effect: 'deny' },
            { action: 'tool.use', resource: 'opencode_worktree_remove', effect: 'deny' },
          ],
          mcp: { servers: {} },
        };
    const v1PermissionMap = isReadOnly
      ? { '*': 'deny' }
      : {
          '*': 'deny',
          read: { '*': 'allow', '*.env': 'deny', '*.env.*': 'deny', '**/.env': 'deny', '**/.env.*': 'deny' },
          edit: 'allow',
          write: 'allow',
          glob: 'allow',
          grep: 'allow',
          list: 'allow',
          external_directory: 'deny',
          bash: 'deny',
          shell: 'deny',
          webfetch: 'deny',
          websearch: 'deny',
          browser: 'deny',
          subagent: 'deny',
          task: 'deny',
          skill: 'deny',
          question: 'deny',
          mcp: 'deny',
        };
    const v1Config = {
      $schema: 'https://opencode.ai/config.json',
      permission: v1PermissionMap,
      mcp: {},
      plugin: [],
      autoupdate: false,
    };
    const out: NodeJS.ProcessEnv = {
      ...ctx.base_env,
      OPENCODE_CONFIG_PROJECT_DISABLE: '1',
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
      OPENCODE_DISABLE_CLAUDE_CODE: '1',
      OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: '1',
      OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      ...(isV2
        ? { OPENCODE_CONFIG_CONTENT: JSON.stringify(v2Config) }
        : {
            OPENCODE_PURE: '1',
            OPENCODE_PERMISSION: JSON.stringify(v1PermissionMap),
            OPENCODE_CONFIG_CONTENT: JSON.stringify(v1Config),
          }),
    };
    delete out.OPENCODE_CONFIG;
    delete out.OPENCODE_TUI_CONFIG;
    if (isV2) {
      delete out.OPENCODE_PURE;
      delete out.OPENCODE_PERMISSION;
    }
    for (const key of ['XDG_DATA_HOME', 'XDG_CACHE_HOME'] as const) {
      const v = ctx.base_env[key] ?? process.env[key];
      if (typeof v === 'string' && v.length > 0 && !v.includes('\0') && !v.includes('\n') && !v.includes('\r')) {
        out[key] = v;
      }
    }
    if (ctx.scratch_dir) {
      const ocConfigDir = join(ctx.scratch_dir, 'opencode-config');
      const xdgConfigDir = join(ctx.scratch_dir, 'xdg-config');
      mkdirSync(ocConfigDir, { recursive: true, mode: 0o700 });
      mkdirSync(xdgConfigDir, { recursive: true, mode: 0o700 });
      out.OPENCODE_CONFIG_DIR = ocConfigDir;
      out.XDG_CONFIG_HOME = xdgConfigDir;
      if (ctx.probe_only) {
        const xdgDataDir = join(ctx.scratch_dir, 'xdg-data');
        const xdgCacheDir = join(ctx.scratch_dir, 'xdg-cache');
        const xdgStateDir = join(ctx.scratch_dir, 'xdg-state');
        mkdirSync(xdgDataDir, { recursive: true, mode: 0o700 });
        mkdirSync(xdgCacheDir, { recursive: true, mode: 0o700 });
        mkdirSync(xdgStateDir, { recursive: true, mode: 0o700 });
        out.XDG_DATA_HOME = xdgDataDir;
        out.XDG_CACHE_HOME = xdgCacheDir;
        out.XDG_STATE_HOME = xdgStateDir;
      }
    } else {
      delete out.OPENCODE_CONFIG_DIR;
      delete out.XDG_CONFIG_HOME;
    }
    return out;
  },
  build_argv: (request, ctx) => {
    const argv: string[] = ['run', '--format', 'json'];
    if (hasHelpOptionToken(ctx.help_output, '--standalone')) {
      argv.push('--standalone');
    }
    if (hasHelpOptionToken(ctx.help_output, '--archived')) {
      argv.push('--archived');
    }
    if (request.mode === 'workspaceWrite' && hasHelpOptionToken(ctx.help_output, '--auto')) {
      argv.push('--auto');
    }
    const model = sanitizeCliFlagValue(request.model, 'model') ?? ctx.default_model;
    const effort = sanitizeCliFlagValue(request.reasoning_effort, 'reasoning_effort');
    const hasInlineVariantSyntax =
      !hasHelpOptionToken(ctx.help_output, '--variant') &&
      hasHelpOptionToken(ctx.help_output, 'provider/model#variant');
    if (model && model !== 'default' && model !== 'auto') {
      const effectiveModel =
        effort && hasInlineVariantSyntax && !model.includes('#')
          ? `${model}#${effort}`
          : model;
      argv.push('--model', effectiveModel);
    }
    if (effort && hasHelpOptionToken(ctx.help_output, '--variant')) {
      argv.push('--variant', effort);
    }
    return argv;
  },
  parse_output: (rawStdout) => parseOpenCodeWorkerJsonOutput(rawStdout),
  inspect_stream_line: inspectOpenCodeJsonLine,
  create_stream_parser: () => createOpenCodeWorkerStreamParser(),
};

const WORKER_DIALECT_REGISTRY = new Map<string, CliWorkerDialect>([
  [CLAUDE_WORKER_DIALECT.id, CLAUDE_WORKER_DIALECT],
  [GROK_WORKER_DIALECT.id, GROK_WORKER_DIALECT],
  [OPENCODE_WORKER_DIALECT.id, OPENCODE_WORKER_DIALECT],
]);

export function getCliWorkerDialect(id: string): CliWorkerDialect | null {
  return WORKER_DIALECT_REGISTRY.get(id) ?? null;
}

export function listCliWorkerDialects(): CliWorkerDialect[] {
  return [...WORKER_DIALECT_REGISTRY.values()];
}
