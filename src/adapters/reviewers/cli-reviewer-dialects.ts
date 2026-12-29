// Universal declarative CLI Reviewer Dialect Registry & strict zero-tool stream-json parser.
// Supports built-in first-party dialects (`claude`, `grok`) and arbitrary future CLI reviewers
// (`dsh`, `zcode`, etc.) without modifying the core reviewer engine, scheduler, or UI.

import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ObservedUsage, ReviewPacket } from '../../domain/execution/adapters.ts';
import type { CrossOsReviewerIsolationMode } from '../../platform/isolation/reviewer-isolation.ts';
import { ProtocolError } from '../../protocol/errors.ts';
import {
  assessClaudeAutonomousVersion,
  assessGrokAutonomousVersion,
  assessOpenCodeAutonomousVersion,
  parseOpenCodeAutonomousVersion,
  type AutonomousVersionAssessment,
} from '../autonomous-version-matrix.ts';
import { resolveWindowsSystem32Exe } from '../codex/codex-worker-parsing.ts';
import {
  claudeExtraSearchPaths,
  grokExtraSearchPaths,
  hasHelpOptionToken,
  opencodeExtraSearchPaths,
} from '../workers/cli-worker-dialects.ts';

export type CliDialectUsageMode = 'anthropic_distinct' | 'inclusive_input' | 'plain_none';
export type CliDialectPromptDelivery = 'stdin' | 'prompt_file';

export interface CliDialectModelOption {
  readonly id: string;
  readonly label: string;
  readonly label_zh: string;
}

export interface CliDialectEnvContext {
  readonly base_env: NodeJS.ProcessEnv;
  readonly scratch_dir: string | null;
  readonly overlay_config_path: string | null;
  readonly observed_version_line?: string | null;
  readonly help_output?: string | null;
  readonly probe_only?: boolean;
}

export interface CliDialectLaunchContext {
  readonly safe_workspace: string;
  readonly session_id: string;
  readonly help_output: string;
  readonly prompt_file_path: string | null;
  readonly default_model: string | undefined;
}

export interface CliDialectParsedOutput {
  readonly ok: boolean;
  readonly output_text: string;
  readonly usage: ObservedUsage | null;
  readonly native_session_id: string | null;
  readonly native_turn_id: string | null;
  readonly observed_models: string[];
  readonly safety_violation: string | null;
  readonly parse_error: string | null;
}

export interface CliDialectSurfaceDiscovery {
  readonly version_line: string | null;
  readonly help_output: string;
  readonly help_ok: boolean;
  readonly missing_help_tokens: string[];
  readonly version_assessment: AutonomousVersionAssessment | null;
  readonly surface_ok: boolean;
}

export interface CliReviewerDialect {
  readonly id: string;
  readonly default_adapter_id: string;
  readonly family: string;
  readonly display_name: string;
  readonly display_name_zh: string;
  readonly default_model: string;
  readonly models: readonly CliDialectModelOption[];
  readonly binary_names: readonly string[];
  readonly extra_search_paths?: () => readonly string[];
  readonly version_argv: readonly string[];
  readonly fallback_version_argv?: readonly string[];
  readonly help_argv: readonly string[];
  readonly required_help_tokens: readonly string[];
  readonly isolation_mode?: CrossOsReviewerIsolationMode;
  readonly spawn_cwd_mode?: 'workspace' | 'scratch';
  readonly prompt_delivery: CliDialectPromptDelivery;
  readonly needs_empty_overlay_config?: boolean;
  readonly usage_mode: CliDialectUsageMode;
  readonly assess_version?: (raw: string | null) => AutonomousVersionAssessment;
  readonly build_env: (ctx: CliDialectEnvContext) => NodeJS.ProcessEnv;
  readonly build_argv: (packet: ReviewPacket, ctx: CliDialectLaunchContext) => string[];
  readonly parse_output: (rawStdout: string, rawStderr: string, ctx: CliDialectLaunchContext) => CliDialectParsedOutput;
}

const BUILTIN_FIRST_PARTY_DIALECT_IDS = new Set(['claude', 'grok', 'opencode']);

export function resolveEffectiveDialectIsolationMode(dialect: CliReviewerDialect): CrossOsReviewerIsolationMode {
  if (dialect.isolation_mode === 'generic_sandboxed') return 'generic_sandboxed';
  if (dialect.isolation_mode === 'toolless_first_party') return 'toolless_first_party';
  return BUILTIN_FIRST_PARTY_DIALECT_IDS.has(dialect.id) ? 'toolless_first_party' : 'generic_sandboxed';
}

const FORBIDDEN_RECORD_TYPES = new Set([
  'tool_use',
  'tool_result',
  'server_tool_use',
  'server_tool_result',
  'web_search_tool_use',
  'web_search_tool_result',
  'code_execution_tool_use',
  'code_execution_tool_result',
  'mcp_tool_use',
  'mcp_tool_result',
  'tool_request',
]);

const FORBIDDEN_NON_EMPTY_KEYS = new Set([
  'tools',
  'tool_calls',
  'mcp_servers',
  'mcp',
  'server_tool_requests',
  'tool_requests',
]);

function isNonEmptyCollection(val: unknown): boolean {
  if (val === null || val === undefined) return false;
  if (Array.isArray(val)) return val.length > 0;
  if (typeof val === 'object') return Object.keys(val as Record<string, unknown>).length > 0;
  return true;
}

/** Recursively audit a parsed stream-json record for ANY exposed tool/MCP activity.
 * Returns a concrete violation reason on first hit, or `null` if strictly tool-less.
 * Fails closed (`forbidden_audit_depth_exceeded`) if nesting exceeds 32 levels. */
export function findForbiddenToolActivity(value: unknown, depth = 0): string | null {
  if (value === null || value === undefined || typeof value !== 'object') {
    return null;
  }
  if (depth > 32) {
    return 'forbidden_audit_depth_exceeded';
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findForbiddenToolActivity(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  const rec = value as Record<string, unknown>;
  if (typeof rec.type === 'string' && FORBIDDEN_RECORD_TYPES.has(rec.type)) {
    return `forbidden_tool_event_type:${rec.type}`;
  }
  if (rec.stop_reason === 'tool_use' || rec.stop_reason === 'tool_calls') {
    return `forbidden_tool_stop_reason:${rec.stop_reason}`;
  }
  for (const [key, child] of Object.entries(rec)) {
    if (FORBIDDEN_NON_EMPTY_KEYS.has(key) && isNonEmptyCollection(child)) {
      return `forbidden_non_empty_${key}`;
    }
    if (key === 'server_tool_use' && child && typeof child === 'object' && !Array.isArray(child)) {
      for (const [sk, sv] of Object.entries(child as Record<string, unknown>)) {
        if (typeof sv !== 'number' || sv !== 0) {
          return `forbidden_server_tool_use:${sk}`;
        }
      }
    }
    const nested = findForbiddenToolActivity(child, depth + 1);
    if (nested) return nested;
  }
  return null;
}

function finiteNonNegInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
}

function extractStreamUsage(
  rawUsage: unknown,
  usageMode: CliDialectUsageMode,
): ObservedUsage | null {
  if (usageMode === 'plain_none' || !rawUsage || typeof rawUsage !== 'object' || Array.isArray(rawUsage)) {
    return null;
  }
  const u = rawUsage as Record<string, unknown>;
  const rawInput = finiteNonNegInt(u.input_tokens);
  const outputTokens = finiteNonNegInt(u.output_tokens);
  const cacheCreate = finiteNonNegInt(u.cache_creation_input_tokens);
  const cacheRead = finiteNonNegInt(u.cache_read_input_tokens);

  if (usageMode === 'anthropic_distinct') {
    // Claude distinct metering (0.9.x verified): total input = uncached + cache_creation + cache_read.
    if (rawInput === null && cacheCreate === null && cacheRead === null && outputTokens === null) {
      return null;
    }
    const inputTokens = (rawInput ?? 0) + (cacheCreate ?? 0) + (cacheRead ?? 0);
    const totalTokens = outputTokens !== null ? inputTokens + outputTokens : null;
    return {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cached_input_tokens: cacheRead,
      total_tokens: totalTokens,
      meter_source: 'native',
    };
  }

  // Grok inclusive metering (0.9.x verified): input_tokens ALREADY includes cache_read_input_tokens.
  if (rawInput === null && outputTokens === null) {
    return null;
  }
  const totalTokens = rawInput !== null && outputTokens !== null ? rawInput + outputTokens : null;
  return {
    input_tokens: rawInput,
    output_tokens: outputTokens,
    cached_input_tokens: cacheRead,
    total_tokens: totalTokens,
    meter_source: 'native',
  };
}

/** Strict fail-closed parser for single-turn tool-less `stream-json` / `streaming-messages-json` reviewers
 * (Claude Code, Grok CLI, and future compatible dialects).
 * - Rejects malformed NDJSON, missing terminal success `result` record, `num_turns !== 1`, or ANY tool/MCP activity. */
export function parseToollessStreamJsonOutput(
  rawStdout: string,
  usageMode: CliDialectUsageMode,
): CliDialectParsedOutput {
  const lines = rawStdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    return {
      ok: false,
      output_text: '',
      usage: null,
      native_session_id: null,
      native_turn_id: null,
      observed_models: [],
      safety_violation: null,
      parse_error: 'Empty stream-json output from reviewer CLI.',
    };
  }

  const records: Record<string, unknown>[] = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {
          ok: false,
          output_text: '',
          usage: null,
          native_session_id: null,
          native_turn_id: null,
          observed_models: [],
          safety_violation: null,
          parse_error: 'Non-object JSON line in reviewer stream-json output.',
        };
      }
      records.push(parsed as Record<string, unknown>);
    } catch {
      return {
        ok: false,
        output_text: '',
        usage: null,
        native_session_id: null,
        native_turn_id: null,
        observed_models: [],
        safety_violation: null,
        parse_error: 'Malformed JSON line in reviewer stream-json output.',
      };
    }
  }

  for (const rec of records) {
    const violation = findForbiddenToolActivity(rec);
    if (violation) {
      return {
        ok: false,
        output_text: '',
        usage: null,
        native_session_id: null,
        native_turn_id: null,
        observed_models: [],
        safety_violation: violation,
        parse_error: `Safety violation: reviewer exposed forbidden tool/MCP activity (${violation}).`,
      };
    }
  }

  const observedModels = new Set<string>();
  let nativeSessionId: string | null = null;
  let nativeTurnId: string | null = null;

  for (const rec of records) {
    if (typeof rec.session_id === 'string' && rec.session_id.trim()) {
      nativeSessionId = rec.session_id.trim();
    }
    if (typeof rec.model === 'string' && rec.model.trim()) {
      observedModels.add(rec.model.trim());
    }
    if (rec.message && typeof rec.message === 'object' && !Array.isArray(rec.message)) {
      const msg = rec.message as Record<string, unknown>;
      if (typeof msg.model === 'string' && msg.model.trim()) {
        observedModels.add(msg.model.trim());
      }
      if (typeof msg.id === 'string' && msg.id.trim()) {
        nativeTurnId = msg.id.trim();
      }
    }
    if (rec.modelUsage && typeof rec.modelUsage === 'object' && !Array.isArray(rec.modelUsage)) {
      for (const k of Object.keys(rec.modelUsage as Record<string, unknown>)) {
        if (k.trim()) observedModels.add(k.trim());
      }
    }
  }

  const terminal = records[records.length - 1]!;
  if (
    terminal.type !== 'result' ||
    terminal.subtype !== 'success' ||
    terminal.is_error !== false ||
    typeof terminal.result !== 'string' ||
    !terminal.result.trim()
  ) {
    return {
      ok: false,
      output_text: '',
      usage: extractStreamUsage(terminal.usage, usageMode),
      native_session_id: nativeSessionId,
      native_turn_id: nativeTurnId,
      observed_models: [...observedModels],
      safety_violation: null,
      parse_error: 'Reviewer stream-json lacked a clean terminal success result envelope.',
    };
  }
  if (terminal.num_turns !== undefined && terminal.num_turns !== 1) {
    return {
      ok: false,
      output_text: '',
      usage: extractStreamUsage(terminal.usage, usageMode),
      native_session_id: nativeSessionId,
      native_turn_id: nativeTurnId,
      observed_models: [...observedModels],
      safety_violation: `unexpected_num_turns:${String(terminal.num_turns)}`,
      parse_error: `Reviewer executed unexpected turn count (${String(terminal.num_turns)} !== 1).`,
    };
  }

  return {
    ok: true,
    output_text: terminal.result,
    usage: extractStreamUsage(terminal.usage, usageMode),
    native_session_id: nativeSessionId,
    native_turn_id: nativeTurnId,
    observed_models: [...observedModels],
    safety_violation: null,
    parse_error: null,
  };
}

const OPENCODE_FORBIDDEN_PART_TYPES = new Set([
  'tool',
  'tool-call',
  'tool_call',
  'tool-result',
  'tool_result',
  'tool-invocation',
  'tool_invocation',
  'subtask',
  'patch',
]);

const OPENCODE_FORBIDDEN_EVENT_TYPES = new Set([
  'tool',
  'tool_use',
  'tool_call',
  'tool_result',
  'subtask',
  'patch',
]);

/** Strict fail-closed parser for single-step tool-less `opencode run --format json` JSONL streams.
 * Rejects malformed JSONL, error events, any tool/subtask/patch activity, multi-step execution,
 * non-stop finish reasons, or missing assistant text output. */
export function parseOpenCodeToollessJsonOutput(rawStdout: string): CliDialectParsedOutput {
  const lines = rawStdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    return {
      ok: false,
      output_text: '',
      usage: null,
      native_session_id: null,
      native_turn_id: null,
      observed_models: [],
      safety_violation: null,
      parse_error: 'Empty JSON event output from OpenCode reviewer CLI.',
    };
  }

  const records: Record<string, unknown>[] = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {
          ok: false,
          output_text: '',
          usage: null,
          native_session_id: null,
          native_turn_id: null,
          observed_models: [],
          safety_violation: null,
          parse_error: 'Non-object JSON line in OpenCode reviewer output.',
        };
      }
      records.push(parsed as Record<string, unknown>);
    } catch {
      return {
        ok: false,
        output_text: '',
        usage: null,
        native_session_id: null,
        native_turn_id: null,
        observed_models: [],
        safety_violation: null,
        parse_error: 'Malformed JSON line in OpenCode reviewer output.',
      };
    }
  }

  const textChunks: string[] = [];
  const observedModels = new Set<string>();
  let nativeSessionId: string | null = null;
  let nativeTurnId: string | null = null;
  let stepStartCount = 0;
  let stepFinishCount = 0;
  let finishReason: string | null = null;
  let usage: ObservedUsage | null = null;

  for (const rec of records) {
    const violation = findForbiddenToolActivity(rec);
    if (violation) {
      return {
        ok: false,
        output_text: '',
        usage: null,
        native_session_id: nativeSessionId,
        native_turn_id: nativeTurnId,
        observed_models: [...observedModels],
        safety_violation: violation,
        parse_error: `Safety violation: OpenCode reviewer exposed forbidden tool/MCP activity (${violation}).`,
      };
    }

    if (typeof rec.type === 'string' && OPENCODE_FORBIDDEN_EVENT_TYPES.has(rec.type)) {
      return {
        ok: false,
        output_text: '',
        usage: null,
        native_session_id: nativeSessionId,
        native_turn_id: nativeTurnId,
        observed_models: [...observedModels],
        safety_violation: `forbidden_opencode_event_type:${rec.type}`,
        parse_error: `Safety violation: OpenCode reviewer emitted forbidden event type (${rec.type}).`,
      };
    }

    const part =
      rec.part && typeof rec.part === 'object' && !Array.isArray(rec.part)
        ? (rec.part as Record<string, unknown>)
        : null;

    const recSessionId = typeof rec.sessionID === 'string' && rec.sessionID.trim() ? rec.sessionID.trim() : null;
    const partSessionId = part && typeof part.sessionID === 'string' && part.sessionID.trim() ? part.sessionID.trim() : null;
    if (recSessionId && partSessionId && recSessionId !== partSessionId) {
      return {
        ok: false,
        output_text: '',
        usage: null,
        native_session_id: nativeSessionId,
        native_turn_id: nativeTurnId,
        observed_models: [...observedModels],
        safety_violation: 'conflicting_session_id',
        parse_error: 'OpenCode reviewer event contained conflicting top-level and part sessionID values.',
      };
    }
    const evSessionId = recSessionId ?? partSessionId;
    if (evSessionId) {
      if (nativeSessionId === null) {
        nativeSessionId = evSessionId;
      } else if (evSessionId !== nativeSessionId) {
        return {
          ok: false,
          output_text: '',
          usage: null,
          native_session_id: nativeSessionId,
          native_turn_id: nativeTurnId,
          observed_models: [...observedModels],
          safety_violation: 'conflicting_session_id',
          parse_error: `OpenCode reviewer stream spliced multiple sessionIDs (${nativeSessionId} vs ${evSessionId}).`,
        };
      }
    }

    const recMessageId = typeof rec.messageID === 'string' && rec.messageID.trim() ? rec.messageID.trim() : null;
    const partMessageId = part && typeof part.messageID === 'string' && part.messageID.trim() ? part.messageID.trim() : null;
    if (recMessageId && partMessageId && recMessageId !== partMessageId) {
      return {
        ok: false,
        output_text: '',
        usage: null,
        native_session_id: nativeSessionId,
        native_turn_id: nativeTurnId,
        observed_models: [...observedModels],
        safety_violation: 'conflicting_message_id',
        parse_error: 'OpenCode reviewer event contained conflicting top-level and part messageID values.',
      };
    }
    const evMessageId = recMessageId ?? partMessageId;
    if (evMessageId) {
      if (nativeTurnId === null) {
        nativeTurnId = evMessageId;
      } else if (evMessageId !== nativeTurnId) {
        return {
          ok: false,
          output_text: '',
          usage: null,
          native_session_id: nativeSessionId,
          native_turn_id: nativeTurnId,
          observed_models: [...observedModels],
          safety_violation: 'conflicting_message_id',
          parse_error: `OpenCode reviewer stream spliced multiple messageIDs (${nativeTurnId} vs ${evMessageId}).`,
        };
      }
    }

    if (typeof rec.model === 'string' && rec.model.trim()) {
      observedModels.add(rec.model.trim());
    }
    if (part && typeof part.model === 'string' && part.model.trim()) {
      observedModels.add(part.model.trim());
    }

    if (part && typeof part.type === 'string' && OPENCODE_FORBIDDEN_PART_TYPES.has(part.type)) {
      return {
        ok: false,
        output_text: '',
        usage: null,
        native_session_id: nativeSessionId,
        native_turn_id: nativeTurnId,
        observed_models: [...observedModels],
        safety_violation: `forbidden_opencode_part_type:${part.type}`,
        parse_error: `Safety violation: OpenCode reviewer emitted forbidden part type (${part.type}).`,
      };
    }
    if (part && (part.reason === 'tool-calls' || part.reason === 'tool_calls')) {
      return {
        ok: false,
        output_text: '',
        usage: null,
        native_session_id: nativeSessionId,
        native_turn_id: nativeTurnId,
        observed_models: [...observedModels],
        safety_violation: `forbidden_tool_finish_reason:${String(part.reason)}`,
        parse_error: `Safety violation: OpenCode reviewer terminated with tool-calls reason.`,
      };
    }
    if (rec.type === 'error') {
      return {
        ok: false,
        output_text: '',
        usage: null,
        native_session_id: nativeSessionId,
        native_turn_id: nativeTurnId,
        observed_models: [...observedModels],
        safety_violation: null,
        parse_error: 'OpenCode reviewer stream emitted an error event.',
      };
    }

    if (rec.type === 'step_start' || rec.type === 'text' || rec.type === 'step_finish') {
      if (!evSessionId || !evMessageId) {
        return {
          ok: false,
          output_text: '',
          usage,
          native_session_id: nativeSessionId,
          native_turn_id: nativeTurnId,
          observed_models: [...observedModels],
          safety_violation: 'missing_step_identity',
          parse_error: `OpenCode reviewer ${String(rec.type)} event lacked required sessionID or messageID.`,
        };
      }
    }

    if (rec.type === 'step_start') {
      stepStartCount += 1;
      if (stepFinishCount > 0 || stepStartCount > 1) {
        return {
          ok: false,
          output_text: '',
          usage,
          native_session_id: nativeSessionId,
          native_turn_id: nativeTurnId,
          observed_models: [...observedModels],
          safety_violation: `unexpected_step_count:${Math.max(stepStartCount, stepFinishCount)}`,
          parse_error: 'OpenCode reviewer started more than one execution step.',
        };
      }
    }

    if (rec.type === 'text' && part && typeof part.text === 'string') {
      if (stepStartCount === 0) {
        return {
          ok: false,
          output_text: '',
          usage,
          native_session_id: nativeSessionId,
          native_turn_id: nativeTurnId,
          observed_models: [...observedModels],
          safety_violation: 'text_before_step_start',
          parse_error: 'OpenCode reviewer emitted assistant text before step_start.',
        };
      }
      if (stepFinishCount > 0) {
        return {
          ok: false,
          output_text: '',
          usage,
          native_session_id: nativeSessionId,
          native_turn_id: nativeTurnId,
          observed_models: [...observedModels],
          safety_violation: 'post_finish_text_event',
          parse_error: 'OpenCode reviewer emitted assistant text after step_finish.',
        };
      }
      textChunks.push(part.text);
    }

    if (rec.type === 'step_finish') {
      if (stepStartCount !== 1) {
        return {
          ok: false,
          output_text: '',
          usage,
          native_session_id: nativeSessionId,
          native_turn_id: nativeTurnId,
          observed_models: [...observedModels],
          safety_violation: 'step_finish_without_step_start',
          parse_error: 'OpenCode reviewer emitted step_finish without a matching step_start.',
        };
      }
      stepFinishCount += 1;
      if (part && typeof part.reason === 'string') {
        finishReason = part.reason;
      }
      if (part && part.tokens && typeof part.tokens === 'object' && !Array.isArray(part.tokens)) {
        const tok = part.tokens as Record<string, unknown>;
        const rawIn = finiteNonNegInt(tok.input);
        const rawOut = finiteNonNegInt(tok.output);
        const rawReas = finiteNonNegInt(tok.reasoning) ?? 0;
        const cache =
          tok.cache && typeof tok.cache === 'object' && !Array.isArray(tok.cache)
            ? (tok.cache as Record<string, unknown>)
            : null;
        const cacheRead = cache ? finiteNonNegInt(cache.read) : null;
        const cacheWrite = cache ? finiteNonNegInt(cache.write) : null;
        if (rawIn !== null || rawOut !== null || cacheRead !== null || cacheWrite !== null) {
          const inputTokens = (rawIn ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
          const outputTokens = rawOut !== null ? rawOut + rawReas : rawReas > 0 ? rawReas : null;
          const totalTokens = outputTokens !== null ? inputTokens + outputTokens : null;
          usage = {
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            cached_input_tokens: cacheRead,
            total_tokens: totalTokens,
            meter_source: 'native',
          };
        }
      }
    }
  }

  if (stepStartCount !== 1) {
    return {
      ok: false,
      output_text: '',
      usage,
      native_session_id: nativeSessionId,
      native_turn_id: nativeTurnId,
      observed_models: [...observedModels],
      safety_violation: stepStartCount === 0 ? 'missing_step_start' : `unexpected_step_count:${stepStartCount}`,
      parse_error: 'OpenCode reviewer stream lacked a single valid step_start event.',
    };
  }
  if (stepFinishCount === 0) {
    return {
      ok: false,
      output_text: '',
      usage,
      native_session_id: nativeSessionId,
      native_turn_id: nativeTurnId,
      observed_models: [...observedModels],
      safety_violation: null,
      parse_error: 'OpenCode reviewer stream lacked a terminal step_finish event.',
    };
  }
  if (stepFinishCount !== 1) {
    return {
      ok: false,
      output_text: '',
      usage,
      native_session_id: nativeSessionId,
      native_turn_id: nativeTurnId,
      observed_models: [...observedModels],
      safety_violation: `unexpected_step_count:${stepFinishCount}`,
      parse_error: `OpenCode reviewer executed unexpected step count (${stepFinishCount} !== 1).`,
    };
  }
  if (finishReason !== 'stop' && finishReason !== 'end_turn') {
    return {
      ok: false,
      output_text: '',
      usage,
      native_session_id: nativeSessionId,
      native_turn_id: nativeTurnId,
      observed_models: [...observedModels],
      safety_violation: null,
      parse_error: `OpenCode reviewer ended with non-stop reason (${String(finishReason)}).`,
    };
  }

  const combined = textChunks.join('');
  if (!combined.trim()) {
    return {
      ok: false,
      output_text: '',
      usage,
      native_session_id: nativeSessionId,
      native_turn_id: nativeTurnId,
      observed_models: [...observedModels],
      safety_violation: null,
      parse_error: 'OpenCode reviewer stream contained no assistant text.',
    };
  }

  return {
    ok: true,
    output_text: combined,
    usage,
    native_session_id: nativeSessionId,
    native_turn_id: nativeTurnId,
    observed_models: [...observedModels],
    safety_violation: null,
    parse_error: null,
  };
}

export interface WindowsBatchWrappedCommand {
  readonly command: string;
  readonly argv: string[];
  readonly windowsVerbatimArguments: boolean;
}

const WINDOWS_BATCH_EXT_RE = /\.(?:cmd|bat)$/i;
const WINDOWS_SAFE_BARE_ARG_RE = /^[A-Za-z0-9._:/-]+$/;
const WINDOWS_SAFE_JSON_QUOTED_ARG_RE = /^[A-Za-z0-9_{}:."/-]+$/;
const WINDOWS_VALID_COMSPEC_RE = /^[A-Za-z]:\\[^"\0\r\n%!]+\\cmd\.exe$/i;

function lookupEnvCaseInsensitive(env: NodeJS.ProcessEnv, target: string): string | undefined {
  const direct = env[target];
  if (typeof direct === 'string' && direct.trim().length > 0) return direct;
  const lower = target.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && typeof v === 'string' && v.trim().length > 0) return v;
  }
  return undefined;
}

/** Wrap `.cmd`/`.bat` invocations on Windows through absolute `cmd.exe /d /v:off /s /c` with strict
 * metacharacter and balanced-quote validation plus `windowsVerbatimArguments: true` (Node 22/24
 * CVE-2024-27980 rejects direct `spawn(..., { shell: false })` on batch files with `EINVAL`). */
export function wrapWindowsBatchCommand(
  command: string,
  argv: readonly string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): WindowsBatchWrappedCommand {
  if (platform !== 'win32' || !WINDOWS_BATCH_EXT_RE.test(command)) {
    return { command, argv: [...argv], windowsVerbatimArguments: false };
  }
  if (/[\x00-\x1f\x7f"%!]/.test(command) || command.endsWith('\\')) {
    throw new ProtocolError('INVALID_ARGUMENT', 'Refusing Windows batch executable path containing unsafe characters.');
  }
  const encodedArgs: string[] = [];
  for (const arg of argv) {
    if (/[\x00-\x1f\x7f%!]/.test(arg)) {
      throw new ProtocolError('INVALID_ARGUMENT', 'Refusing Windows batch argument containing unsafe control or expansion characters.');
    }
    if (arg.length === 0) {
      encodedArgs.push('""');
    } else if (WINDOWS_SAFE_BARE_ARG_RE.test(arg)) {
      encodedArgs.push(arg);
    } else if (arg.includes('"')) {
      let quoteCount = 0;
      for (let i = 0; i < arg.length; i += 1) {
        if (arg[i] === '"') quoteCount += 1;
      }
      if (quoteCount % 2 !== 0 || !WINDOWS_SAFE_JSON_QUOTED_ARG_RE.test(arg)) {
        throw new ProtocolError(
          'INVALID_ARGUMENT',
          'Refusing Windows batch argument containing unbalanced quotes or unsafe characters.',
        );
      }
      const escaped = arg.replaceAll('"', '\\"');
      encodedArgs.push(`"${escaped}"`);
    } else {
      const escaped = arg.replace(/(\\+)$/, '$1$1');
      encodedArgs.push(`"${escaped}"`);
    }
  }
  const rawComspec = lookupEnvCaseInsensitive(env, 'ComSpec');
  let comspec: string;
  if (typeof rawComspec === 'string') {
    const trimmed = rawComspec.trim();
    if (!WINDOWS_VALID_COMSPEC_RE.test(trimmed) || trimmed.split(/[\\/]/).includes('..')) {
      throw new ProtocolError('INVALID_ARGUMENT', `Refusing invalid Windows ComSpec path: ${trimmed}`);
    }
    comspec = trimmed;
  } else {
    comspec = resolveWindowsSystem32Exe('cmd.exe', env);
  }
  const cmdLine = encodedArgs.length > 0 ? `"${command}" ${encodedArgs.join(' ')}` : `"${command}"`;
  return {
    command: comspec,
    argv: ['/d', '/v:off', '/s', '/c', `"${cmdLine}"`],
    windowsVerbatimArguments: true,
  };
}

/** Zero-model-call offline CLI surface discovery for any declarative reviewer dialect. */
export function discoverDialectCliSurface(
  executable: string,
  dialect: CliReviewerDialect,
  env: NodeJS.ProcessEnv,
  wrapSpawn?: (argv: readonly string[]) => { command: string; argv: string[] },
  cwd?: string,
): CliDialectSurfaceDiscovery {
  const execOffline = (argv: readonly string[]): { ok: boolean; output: string } => {
    const rawPlan = wrapSpawn ? wrapSpawn(argv) : { command: executable, argv: [...argv] };
    try {
      const plan = wrapWindowsBatchCommand(rawPlan.command, rawPlan.argv, process.platform, env);
      const r = spawnSync(plan.command, plan.argv, {
        ...(cwd ? { cwd } : {}),
        encoding: 'utf8',
        timeout: 5000,
        env,
        shell: false,
        ...(plan.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        ...(process.platform === 'win32' ? { windowsHide: true } : {}),
      });
      const combined = `${r.stdout ?? ''}\n${r.stderr ?? ''}`.trim();
      return { ok: !r.error && r.status === 0, output: combined };
    } catch {
      return { ok: false, output: '' };
    }
  };

  const firstCleanLine = (text: string): string | null => {
    for (const rawLine of text.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      if (trimmed.toUpperCase().startsWith('WARNING:')) continue;
      return trimmed;
    }
    return null;
  };

  let verRes = execOffline(dialect.version_argv);
  let versionLine = verRes.ok ? firstCleanLine(verRes.output) : null;
  if (!versionLine && dialect.fallback_version_argv) {
    verRes = execOffline(dialect.fallback_version_argv);
    versionLine = verRes.ok ? firstCleanLine(verRes.output) : null;
  }

  const helpRes = execOffline(dialect.help_argv);
  const helpOutput = helpRes.output;
  const missingTokens = dialect.required_help_tokens.filter((tok) => !hasHelpOptionToken(helpOutput, tok));
  const versionAssessment = dialect.assess_version ? dialect.assess_version(versionLine) : null;
  const versionOk = versionAssessment ? versionAssessment.status === 'supported' : versionLine !== null;
  const surfaceOk = Boolean(versionLine && versionOk && helpRes.ok && missingTokens.length === 0);

  return {
    version_line: versionLine,
    help_output: helpOutput,
    help_ok: helpRes.ok,
    missing_help_tokens: missingTokens,
    version_assessment: versionAssessment,
    surface_ok: surfaceOk,
  };
}

const CLAUDE_STRIPPED_AUTH_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
] as const;

export const CLAUDE_REVIEWER_DIALECT: CliReviewerDialect = {
  id: 'claude',
  default_adapter_id: 'claude-cli-reviewer',
  family: 'claude',
  display_name: 'Claude Code CLI Independent Read-Only Reviewer',
  display_name_zh: 'Claude Code 独立只读审核器',
  default_model: 'claude-sonnet-4-6',
  models: [
    { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', label_zh: 'Claude Opus 4.6（深度架构 / 复杂审阅）' },
    { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', label_zh: 'Claude Sonnet 4.6（日常常规外审）' },
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', label_zh: 'Claude Opus 5.5' },
    { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', label_zh: 'Claude Sonnet 5.5' },
  ],
  binary_names: ['claude'],
  extra_search_paths: () => claudeExtraSearchPaths(),
  version_argv: ['--version'],
  help_argv: ['--help'],
  required_help_tokens: [
    '--safe-mode',
    '--restricted',
    '--strict-mcp-config',
    '--tools',
    '--output-format',
    '--permission-mode',
    '--no-session-persistence',
    '--disable-slash-commands',
    '--setting-sources',
  ],
  isolation_mode: 'toolless_first_party',
  prompt_delivery: 'stdin',
  usage_mode: 'anthropic_distinct',
  assess_version: assessClaudeAutonomousVersion,
  build_env: (ctx) => {
    const out: NodeJS.ProcessEnv = { ...ctx.base_env, DISABLE_AUTOUPDATER: '1' };
    for (const k of CLAUDE_STRIPPED_AUTH_ENV_KEYS) {
      delete out[k];
    }
    return out;
  },
  build_argv: (packet, ctx) => {
    const argv: string[] = [
      '-p',
      '--safe-mode',
      '--restricted',
      '--strict-mcp-config',
      '--mcp-config',
      '{"mcpServers":{}}',
      '--tools',
      '',
      '--permission-mode',
      'dontAsk',
      '--permission-prompts',
      'none',
      '--no-chrome',
      '--no-session-persistence',
      '--disable-slash-commands',
      '--setting-sources',
      '',
      '--output-format',
      'stream-json',
      '--verbose',
      '--session-id',
      ctx.session_id,
    ];
    if (hasHelpOptionToken(ctx.help_output, '--max-turns')) {
      argv.push('--max-turns', '1');
    }
    const model = packet.model ?? ctx.default_model;
    if (model && model !== 'default' && model !== 'auto') {
      argv.push('--model', model);
    }
    if (packet.reasoning_effort) {
      argv.push('--effort', packet.reasoning_effort);
    }
    return argv;
  },
  parse_output: (rawStdout) => parseToollessStreamJsonOutput(rawStdout, 'anthropic_distinct'),
};

const GROK_DISABLED_FEATURE_SUFFIXES = [
  'MEMORY',
  'SUBAGENTS',
  'GOAL',
  'WORKFLOWS',
  'WRITE_FILE',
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

export const GROK_REVIEWER_DIALECT: CliReviewerDialect = {
  id: 'grok',
  default_adapter_id: 'grok-cli-reviewer',
  family: 'grok',
  display_name: 'Grok CLI Independent Read-Only Reviewer',
  display_name_zh: 'Grok CLI 独立只读审核器',
  default_model: 'grok-4.7',
  models: [
    { id: 'grok-4.7', label: 'Grok 4.7', label_zh: 'Grok 4.7（跨家族独立外审）' },
  ],
  binary_names: ['grok'],
  extra_search_paths: () => grokExtraSearchPaths(),
  version_argv: ['version'],
  fallback_version_argv: ['--version'],
  help_argv: ['--help'],
  required_help_tokens: [
    '--permission-mode',
    '--sandbox',
    '--tools',
    '--disallowed-tools',
    '--deny',
    '--no-plan',
    '--no-subagents',
    '--disable-web-search',
    '--max-turns',
    '--output-format',
    '--prompt-file',
    '--cwd',
  ],
  isolation_mode: 'toolless_first_party',
  prompt_delivery: 'prompt_file',
  needs_empty_overlay_config: true,
  usage_mode: 'inclusive_input',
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
    for (const suffix of GROK_DISABLED_FEATURE_SUFFIXES) {
      out[`GROK_${suffix}`] = '0';
    }
    for (const host of GROK_DISABLED_HOST_IMPORTS) {
      for (const part of GROK_DISABLED_HOST_PARTS) {
        out[`GROK_${host}_${part}_ENABLED`] = '0';
      }
    }
    return out;
  },
  build_argv: (packet, ctx) => {
    if (!ctx.prompt_file_path) {
      throw new ProtocolError('INVALID_ARGUMENT', 'Grok reviewer dialect requires a materialized prompt_file_path.');
    }
    const argv: string[] = [];
    if (hasHelpOptionToken(ctx.help_output, '--no-auto-update')) {
      argv.push('--no-auto-update');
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
      '--no-plan',
      '--no-subagents',
      '--disable-web-search',
      '--max-turns',
      '1',
      '--output-format',
      'streaming-messages-json',
      '--verbatim',
    );
    const model = packet.model ?? ctx.default_model;
    if (model && model !== 'default' && model !== 'auto') {
      argv.push('--model', model);
    }
    if (packet.reasoning_effort) {
      argv.push('--reasoning-effort', packet.reasoning_effort);
    }
    argv.push('--session-id', ctx.session_id, '--cwd', ctx.safe_workspace, '--prompt-file', ctx.prompt_file_path);
    return argv;
  },
  parse_output: (rawStdout) => parseToollessStreamJsonOutput(rawStdout, 'inclusive_input'),
};

export const OPENCODE_REVIEWER_DIALECT: CliReviewerDialect = {
  id: 'opencode',
  default_adapter_id: 'opencode-cli-reviewer',
  family: 'opencode',
  display_name: 'OpenCode CLI Independent Read-Only Reviewer',
  display_name_zh: 'OpenCode CLI 独立只读审核器',
  default_model: 'anthropic/claude-sonnet-4-6',
  models: [
    { id: 'anthropic/claude-sonnet-4-6', label: 'Anthropic Claude Sonnet 4.6 (via OpenCode)', label_zh: 'Anthropic Claude Sonnet 4.6（via OpenCode）' },
    { id: 'openai/gpt-5', label: 'OpenAI GPT-5 (via OpenCode)', label_zh: 'OpenAI GPT-5（via OpenCode）' },
    { id: 'google/gemini-2.5-pro', label: 'Google Gemini 2.5 Pro (via OpenCode)', label_zh: 'Google Gemini 2.5 Pro（via OpenCode）' },
  ],
  binary_names: ['opencode', 'opencode-cli'],
  extra_search_paths: () => opencodeExtraSearchPaths(),
  version_argv: ['--version'],
  help_argv: ['run', '--help'],
  required_help_tokens: ['--format', '--model'],
  isolation_mode: 'toolless_first_party',
  spawn_cwd_mode: 'scratch',
  prompt_delivery: 'stdin',
  usage_mode: 'anthropic_distinct',
  assess_version: assessOpenCodeAutonomousVersion,
  build_env: (ctx) => {
    const parsedVer = ctx.observed_version_line ? parseOpenCodeAutonomousVersion(ctx.observed_version_line) : null;
    const isV2 =
      (parsedVer !== null && parsedVer.major >= 2) ||
      (typeof ctx.help_output === 'string' && hasHelpOptionToken(ctx.help_output, '--standalone'));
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
        ? {
            OPENCODE_CONFIG_CONTENT: JSON.stringify({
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
            }),
          }
        : {
            OPENCODE_PURE: '1',
            OPENCODE_PERMISSION: '{"*":"deny"}',
            OPENCODE_CONFIG_CONTENT: JSON.stringify({
              $schema: 'https://opencode.ai/config.json',
              permission: { '*': 'deny' },
              mcp: {},
              plugin: [],
              autoupdate: false,
            }),
          }),
    };
    delete out.OPENCODE_CONFIG;
    delete out.OPENCODE_TUI_CONFIG;
    if (isV2) {
      delete out.OPENCODE_PURE;
      delete out.OPENCODE_PERMISSION;
    }
    // Preserve XDG_DATA_HOME / XDG_CACHE_HOME for auth.json while isolating config directories
    // so global or candidate plugins/MCPs/AGENTS.md cannot execute or merge into the reviewer.
    for (const key of ['XDG_DATA_HOME', 'XDG_CACHE_HOME'] as const) {
      const v = process.env[key];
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
  build_argv: (packet, ctx) => {
    const argv: string[] = ['run', '--format', 'json'];
    if (hasHelpOptionToken(ctx.help_output, '--standalone')) {
      argv.push('--standalone');
    }
    if (hasHelpOptionToken(ctx.help_output, '--archived')) {
      argv.push('--archived');
    }
    const model = packet.model ?? ctx.default_model;
    const hasInlineVariantSyntax =
      !hasHelpOptionToken(ctx.help_output, '--variant') &&
      hasHelpOptionToken(ctx.help_output, 'provider/model#variant');
    if (model && model !== 'default' && model !== 'auto') {
      const effectiveModel =
        packet.reasoning_effort && hasInlineVariantSyntax && !model.includes('#')
          ? `${model}#${packet.reasoning_effort}`
          : model;
      argv.push('--model', effectiveModel);
    }
    if (packet.reasoning_effort && hasHelpOptionToken(ctx.help_output, '--variant')) {
      argv.push('--variant', packet.reasoning_effort);
    }
    return argv;
  },
  parse_output: (rawStdout) => parseOpenCodeToollessJsonOutput(rawStdout),
};

const DIALECT_REGISTRY = new Map<string, CliReviewerDialect>([
  [CLAUDE_REVIEWER_DIALECT.id, CLAUDE_REVIEWER_DIALECT],
  [GROK_REVIEWER_DIALECT.id, GROK_REVIEWER_DIALECT],
  [OPENCODE_REVIEWER_DIALECT.id, OPENCODE_REVIEWER_DIALECT],
]);

/** Register a custom CLI reviewer dialect (e.g., `dsh`, `zcode`) dynamically at startup without editing core code.
 * Third-party dialects default to `generic_sandboxed` (deny-network read-only sandbox) unless explicitly configured. */
export function registerCliReviewerDialect(dialect: CliReviewerDialect): void {
  if (!dialect || typeof dialect.id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,31}$/.test(dialect.id)) {
    throw new ProtocolError('INVALID_ARGUMENT', `Invalid CLI reviewer dialect id: ${String(dialect?.id)}`);
  }
  const normalized: CliReviewerDialect = {
    ...dialect,
    isolation_mode: resolveEffectiveDialectIsolationMode(dialect),
  };
  DIALECT_REGISTRY.set(normalized.id, normalized);
}

export function getCliReviewerDialect(id: string): CliReviewerDialect | null {
  return DIALECT_REGISTRY.get(id) ?? null;
}

export function listCliReviewerDialects(): CliReviewerDialect[] {
  return [...DIALECT_REGISTRY.values()];
}
