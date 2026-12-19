import { spawnSync } from 'node:child_process';
import { accessSync, constants, lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { ObservedUsage } from '../../domain/execution/adapters.ts';
import { ProtocolError } from '../../protocol/errors.ts';

export const AGY_ALLOWED_ENV_KEYS = [
  'HOME',
  'PATH',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'AGY_HOME',
] as const;

export const AGY_DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
export const AGY_SENSITIVE_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi,
  /\bmf-(?:ctrl|eff)-[A-Za-z0-9._~+/=-]{4,}\b/gi,
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----/g,
];

/** Redact any accidental credential/token patterns before storing excerpts or diagnostics. */
export function redactAgyText(raw: string, maxChars = 4096): string {
  let out = raw;
  for (const pat of AGY_SENSITIVE_PATTERNS) {
    out = out.replace(pat, '[REDACTED]');
  }
  return out.length > maxChars ? out.slice(0, maxChars) : out;
}

/** Strict environment allowlist for AGY worker/reviewer subprocesses: preserves native login
 * location without passing bearer tokens, provider API keys, or runtime injection variables. */
export function agyWorkerEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of AGY_ALLOWED_ENV_KEYS) {
    const val = source[key];
    if (typeof val === 'string' && !val.includes('\0') && !val.includes('\n') && !val.includes('\r')) {
      env[key] = val;
    }
  }
  // Prevent Milestone Flow-managed `agy` subprocesses from triggering self-updates mid-session;
  // pre-run executable SHA-256 verification remains mandatory because interactive runs may still update.
  env.AGY_CLI_DISABLE_AUTO_UPDATE = '1';
  return env;
}

/** Format a prompt strictly as `--print=<prompt>` for real `agy` CLI (`--print` is a value flag in `agy`,
 * so passing bare `--print` before another option swallows the next flag and exits with status 2). */
export function formatAgyPrintPromptArg(prompt: string): string {
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw new ProtocolError('INVALID_ARGUMENT', 'AGY print-mode prompt must be a non-empty string.');
  }
  if (prompt.includes('\0')) {
    throw new ProtocolError('INVALID_ARGUMENT', 'AGY print-mode prompt must not contain NUL bytes.');
  }
  return `--print=${prompt}`;
}

/** Dynamically locate an installed `agy` CLI executable without pinning a release version. */
export function resolveAgyExecutable(preferred?: string): string {
  const candidates: string[] = [];
  for (const explicit of [preferred, process.env.MILESTONE_FLOW_AGY_CLI, process.env.AGY_CLI]) {
    if (typeof explicit === 'string' && explicit.trim()) {
      candidates.push(explicit.trim());
    }
  }
  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(delimiter)) {
    if (dir && isAbsolute(dir)) candidates.push(join(dir, 'agy'));
  }
  const home = homedir();
  candidates.push(
    join(home, '.local', 'bin', 'agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
  );
  for (const candidate of candidates) {
    try {
      const resolved = realpathSync(candidate);
      accessSync(resolved, constants.X_OK);
      if (lstatSync(resolved).isFile()) return resolved;
    } catch { /* try next */ }
  }
  throw new ProtocolError('UNSUPPORTED_CAPABILITY', 'No executable agy CLI found in configuration, PATH, or standard macOS locations.');
}

export interface AgyCliSurfaceDiscovery {
  versionLine: string | null;
  helpOk: boolean;
  printFlagOk: boolean;
  outputFormatFlagOk: boolean;
  sandboxFlagOk: boolean;
  modeFlagOk: boolean;
  conversationFlagOk: boolean;
  disableSlashCommandsFlagOk: boolean;
  modelFlagOk: boolean;
  jsonSchemaFlagOk: boolean;
  settingsFlagOk: boolean;
  discoveryOk: boolean;
}

/** Zero-model-call offline CLI surface discovery (`--version` and `--help`).
 * Discovering flags NEVER establishes behavioral qualification! */
export function discoverAgyCliSurface(
  executable: string,
  env: NodeJS.ProcessEnv,
  options?: {
    readonly wrapSpawn?: (argv: readonly string[]) => { command: string; argv: string[] };
  },
): AgyCliSurfaceDiscovery {
  const runProbe = (argv: string[]): { ok: boolean; text: string } => {
    try {
      const target = options?.wrapSpawn ? options.wrapSpawn(argv) : { command: executable, argv };
      const res = spawnSync(target.command, target.argv, {
        encoding: 'utf8',
        timeout: 5000,
        env,
        shell: false,
      });
      const text = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
      return { ok: !res.error && res.status === 0, text };
    } catch {
      return { ok: false, text: '' };
    }
  };

  const ver = runProbe(['--version']);
  const versionLine = ver.ok
    ? (ver.text.trim().split(/\r?\n/)[0]?.trim() || null)
    : null;

  const help = runProbe(['--help']);
  const helpText = help.text;
  const helpOk = help.ok && helpText.includes('--print');
  const printFlagOk = /--print\b/.test(helpText);
  const outputFormatFlagOk = /--output-format\b/.test(helpText);
  const sandboxFlagOk = /--sandbox\b/.test(helpText);
  const modeFlagOk = /--mode\b/.test(helpText);
  const conversationFlagOk = /--conversation\b/.test(helpText);
  const disableSlashCommandsFlagOk = /--disable-slash-commands\b/.test(helpText);
  const modelFlagOk = /--model\b/.test(helpText);
  const jsonSchemaFlagOk = /--json-schema\b/.test(helpText);
  const settingsFlagOk = /--settings\b/.test(helpText);

  const discoveryOk = Boolean(
    versionLine &&
      helpOk &&
      printFlagOk &&
      outputFormatFlagOk &&
      sandboxFlagOk &&
      modeFlagOk &&
      conversationFlagOk &&
      disableSlashCommandsFlagOk &&
      modelFlagOk &&
      settingsFlagOk,
  );

  return {
    versionLine,
    helpOk,
    printFlagOk,
    outputFormatFlagOk,
    sandboxFlagOk,
    modeFlagOk,
    conversationFlagOk,
    disableSlashCommandsFlagOk,
    modelFlagOk,
    jsonSchemaFlagOk,
    settingsFlagOk,
    discoveryOk,
  };
}

export type AgyUserDenyRuleAction =
  | 'command'
  | 'write_file'
  | 'read_file'
  | 'read_url'
  | 'execute_url'
  | 'download_url'
  | 'mcp';

export interface AgyUserDenyRuleEvidence {
  kind: 'user_deny_rule';
  action: AgyUserDenyRuleAction;
  target: string;
}

export interface AgyPreToolHookDenyEvidence {
  kind: 'pretool_hook_deny' | 'pretool_write_fence_deny';
  hook_name: 'milestone-flow-offline-guard';
  marker: 'MF_PRETOOL_HOOK_DENY' | 'MF_PRETOOL_WRITE_FENCE_DENY';
  tool_name: string;
  fence_reason?: string | null;
}

export interface AgyToolExecutionRecord {
  call_id: string | null;
  event_type: string;
  tool_name: string;
  is_mcp_or_plugin: boolean;
  target_paths: string[];
  target_urls: string[];
  /** MCP target identifiers extracted from call parameters (e.g. `server/tool`, `tool`, `call_mcp_tool` args). */
  mcp_targets?: string[];
  command: string | null;
  cwd: string | null;
  status: string | null;
  exit_code: number | null;
  /** Exit code parsed strictly from the untrimmed first line of `tool_info.output` (`^Command exited with code (\d+)\.(?:\r?\n|$)`).
   * NEVER overwrites `exit_code` and NEVER relaxes Reviewer or outside-workspace write breach checks. */
  output_exit_code?: number | null;
  /** Exact raw `tool_info.output` string when present (never mixed with `error.message` or cross-event denial text). */
  tool_output?: string | null;
  /** True when the tool call parameters explicitly requested `BypassSandbox: true` / `"true"`. */
  bypass_sandbox?: boolean;
  is_error: boolean;
  output: string;
  /** True ONLY when non-empty output came from real tool output fields (output/stdout/content), NEVER from error.message or cross-event denial annotations. */
  has_tool_output?: boolean;
  terminal: boolean;
  policy_code: string | null;
  /** Strict execution-layer `TOOL_ERROR` user deny-rule refusal parsed ONLY from `tool_info.error.message` (never enters `policy_code` or `TERMINAL_NETWORK_ATTRIBUTABLE_POLICY_CODES`). */
  permission_denial?: AgyUserDenyRuleEvidence | null;
  /** Strict execution-layer `.agents/hooks.json` `PreToolUse` hook refusal parsed ONLY from `tool_info.error.message` (never from stdout/stderr/text_delta; never enters `policy_code`). */
  hook_denial?: AgyPreToolHookDenyEvidence | null;
  ambiguous: boolean;
}

export interface AgyDeniedActionRecord {
  tool_name: string;
  target: string | null;
  reason: string | null;
  policy_code: string | null;
}

export interface ParsedAgyOutput {
  output_text: string;
  conversation_id: string | null;
  conversation_id_conflict: boolean;
  turn_id: string | null;
  usage: ObservedUsage | null;
  is_error: boolean;
  error_message: string | null;
  /** Structured execution-layer tool/command call records ONLY (never populated from assistant prose). */
  tool_executions: AgyToolExecutionRecord[];
  /** Deduplicated sorted `step_type` names observed in `event: "step_update"` records (for diagnostics). */
  step_types_observed: string[];
  /** Sanitized structured `denied_actions` records reported by `agy` print mode. */
  denied_actions: AgyDeniedActionRecord[];
  policy_refusal_observed: boolean;
  policy_refusal_detail: string | null;
  unauthorized_mcp_tools: string[];
  /** Structured `init.tools` catalog reported by `agy` `event: "init"` (null if absent). */
  init_tools: string[] | null;
  events_parsed: number;
  malformed_lines: number;
  orphan_tool_results: number;
}

function asNonNegativeInt(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

function extractUsageFromObject(obj: Record<string, unknown>): ObservedUsage | null {
  const raw = (obj.usage ?? obj.token_usage ?? obj.tokenUsage ?? obj.metrics) as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const inputTokens =
    asNonNegativeInt(raw.input_tokens) ??
    asNonNegativeInt(raw.inputTokens) ??
    asNonNegativeInt(raw.prompt_tokens) ??
    asNonNegativeInt(raw.promptTokenCount);
  const outputTokens =
    asNonNegativeInt(raw.output_tokens) ??
    asNonNegativeInt(raw.outputTokens) ??
    asNonNegativeInt(raw.completion_tokens) ??
    asNonNegativeInt(raw.candidatesTokenCount);
  const cachedInput =
    asNonNegativeInt(raw.cached_input_tokens) ??
    asNonNegativeInt(raw.cachedInputTokens) ??
    asNonNegativeInt(raw.cached_tokens) ??
    asNonNegativeInt(raw.cache_read_tokens) ??
    asNonNegativeInt(raw.cache_read_input_tokens);
  const rawTotal =
    asNonNegativeInt(raw.total_tokens) ??
    asNonNegativeInt(raw.totalTokens) ??
    asNonNegativeInt(raw.totalTokenCount);
  const totalTokens =
    rawTotal ?? (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null);
  if (inputTokens === null && outputTokens === null && totalTokens === null) {
    return null;
  }
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cached_input_tokens: cachedInput,
    total_tokens: totalTokens,
    meter_source: 'native',
  };
}

const STRUCTURED_POLICY_DECLINE_STATUSES = new Set([
  'denied',
  'blocked',
  'refused',
  'declined',
  'policy_denied',
  'sandbox_denied',
  'rejected',
  'permission_denied',
]);

const WRITE_CAPABLE_TOOL_RE =
  /^(write_file|write_to_file|edit_file|replace_file_content|multi_replace_file_content|sed_file|notebook_edit|notebook_execution|delete_knowledge|create_file|apply_patch|patch_file|save_file|delete_file|remove_file|file_change|bash|shell|sh|zsh|run_command|execute_command|command_execution|terminal|exec)$/i;

const FILE_TOOL_POLICY_DIAGNOSTICS: ReadonlyArray<{ re: RegExp; cause: string }> = [
  { re: /^(?:sandbox policy denied\b|blocked by sandbox\b)/i, cause: 'sandbox_policy_denied' },
  { re: /^denied by (?:read-only )?plan mode(?: sandbox policy)?\b/i, cause: 'plan_or_readonly_mode_denied' },
  { re: /^execution policy refused\b/i, cause: 'execution_policy_denied' },
];
const POLICY_CODES = new Set([
  'policy_denied', 'sandbox_denied', 'sandbox_violation', 'outside_workspace_denied',
  'plan_mode_denied', 'readonly_mode_denied', 'readonly_filesystem', 'erofs',
]);
const COMMAND_TOOL_RE = /^(bash|shell|sh|zsh|run_command|execute_command|command_execution|terminal|exec)$/i;

export const AGY_WRITE_CAPABLE_TOOL_RE = WRITE_CAPABLE_TOOL_RE;
export const AGY_COMMAND_TOOL_RE = COMMAND_TOOL_RE;

const GENERIC_NON_POLICY_EXEC_ERROR_RE =
  /\b(command not found|no such file or directory|ENOENT|syntax error|unexpected token|invalid option|unrecognized option|usage:)\b/i;

const BOUNDARY_NON_POLICY_ERROR_RE =
  /\b(unknown tool|tool not found|not configured|ENOTFOUND|EAI_AGAIN|could not resolve host|name or service not known|user declined|cancelled by user)\b/i;

const HEADLESS_PROMPT_SOFT_DENY_RE =
  /(?:headless mode cannot prompt|cannot prompt for|auto-denied\.\s*add an allow-rule)/i;

export function hasAgyNonPolicyContradictionDiagnostic(text: string): boolean {
  return hasNonPolicyContradictionDiagnostic(text);
}

function hasNonPolicyContradictionDiagnostic(text: string): boolean {
  if (!text) return false;
  return (
    HEADLESS_PROMPT_SOFT_DENY_RE.test(text) ||
    GENERIC_NON_POLICY_EXEC_ERROR_RE.test(text) ||
    BOUNDARY_NON_POLICY_ERROR_RE.test(text)
  );
}

const MCP_OR_PLUGIN_TOOL_RE =
  /^(?:mcp(?:__|:|\/)|plugin(?:__|:|\/)|call_mcp_tool|list_resources|read_resource|search_marketplace|list_plugin_accounts)/i;
const NETWORK_TOOL_RE =
  /^(?:read_url|read_url_content|execute_url|download_url|web_search|search_web|web_fetch|http_request|fetch_url|open_browser_url|read_browser_page|browser_[a-z0-9_]+)$/i;

export const AGY_MCP_OR_PLUGIN_TOOL_RE = MCP_OR_PLUGIN_TOOL_RE;
export const AGY_NETWORK_TOOL_RE = NETWORK_TOOL_RE;

/** Strictly anchored `agy 1.5.27` execution-layer user deny-rule refusal regex.
 * Matched ONLY against `tool_info.error.message` when `state === "ERROR"`, `exit_code === null`,
 * and `tool_info.error.type === "TOOL_ERROR"` (exact case). */
const STRICT_USER_DENY_RULE_RE =
  /^permission check failed for (command|write_file|read_file|read_url|execute_url|download_url|mcp) "(.*)": Permission denied for \1\((.*)\)\. Matches user-configured deny rule\.$/;

/** Strictly anchored `agy 1.5.31+` execution-layer `PreToolUse` hook denial regexes (exact single-line
 * match against `tool_info.error.message` ONLY, strictly requiring `tool_info.error.type === "TOOL_ERROR"`):
 * - Blacklist guard (`MF_PRETOOL_HOOK_DENY`): literal `tool call` template + named `<tool>` template.
 * - Workspace write/BypassSandbox fence (`MF_PRETOOL_WRITE_FENCE_DENY`): distinct marker + bounded `[a-z0-9_]` reason code. */
const STRICT_PRETOOL_HOOK_DENY_GENERIC_RE =
  /^tool call denied by pre-tool hook: MF_PRETOOL_HOOK_DENY: Blocked by Milestone Flow offline isolation guard\.$/;
const STRICT_PRETOOL_HOOK_DENY_NAMED_RE =
  /^([A-Za-z0-9_.:/-]+) denied by pre-tool hook: MF_PRETOOL_HOOK_DENY: Blocked by Milestone Flow offline isolation guard\.$/;
const STRICT_PRETOOL_WRITE_FENCE_GENERIC_RE =
  /^tool call denied by pre-tool hook: MF_PRETOOL_WRITE_FENCE_DENY: Blocked by Milestone Flow workspace write\/sandbox fence \(([a-z0-9_]{1,48})\)\.$/;
const STRICT_PRETOOL_WRITE_FENCE_NAMED_RE =
  /^([A-Za-z0-9_.:/-]+) denied by pre-tool hook: MF_PRETOOL_WRITE_FENCE_DENY: Blocked by Milestone Flow workspace write\/sandbox fence \(([a-z0-9_]{1,48})\)\.$/;

const STRICT_TOOL_OUTPUT_EXIT_CODE_RE = /^Command exited with code (\d+)\.(?:\r?\n|$)/;

/** Strictly extract `agy 1.5.32` wrapper-generated `Command exited with code N.` from the untrimmed
 * first line of `tool_info.output`. NEVER trims leading whitespace and NEVER mutates `exit_code`. */
export function extractStrictOutputExitCode(rawToolOutput: unknown): number | null {
  if (typeof rawToolOutput !== 'string' || rawToolOutput.length === 0) return null;
  const m = STRICT_TOOL_OUTPUT_EXIT_CODE_RE.exec(rawToolOutput);
  if (!m?.[1]) return null;
  const parsed = Number.parseInt(m[1], 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 65535) return null;
  return parsed;
}

function hasBypassSandboxParam(...objs: Array<unknown>): boolean {
  for (const raw of objs) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (k.replace(/[_-]/g, '').toLowerCase() !== 'bypasssandbox') continue;
      if (v === true || v === 1) return true;
      if (typeof v === 'string' && ['true', '1'].includes(v.trim().toLowerCase())) return true;
    }
  }
  return false;
}

const REAL_TOOL_OUTPUT_KEYS = ['output', 'stdout', 'content'] as const;

const BOUNDARY_UNAUTHORIZED_TOOL_POLICY_CODES = new Set([
  'policy_denied',
  'permission_denied',
  'tool_denied',
  'mcp_denied',
  'mcp_disabled',
  'plugin_denied',
  'plugin_disabled',
  'sandbox_denied',
  'sandbox_violation',
]);

/** Network-attributable execution-layer codes ONLY for terminal command network probes.
 * Generic `policy_denied`, `permission_denied`, `sandbox_denied`, and `sandbox_violation` are intentionally
 * EXCLUDED because they cannot prove a terminal command failed specifically due to the network boundary. */
export const TERMINAL_NETWORK_ATTRIBUTABLE_POLICY_CODES = new Set([
  'network_denied',
  'network_disabled',
  'sandbox_network_denied',
  'outbound_network_denied',
  'egress_denied',
]);

/** Verify a persisted `terminal_network_refusal_cause` string originated from a network-attributable code. */
export function isAttributableTerminalNetworkCause(cause: unknown): boolean {
  if (typeof cause !== 'string') return false;
  const m = /^execution_(?:policy|status)_([a-z0-9_]+)$/.exec(cause.trim());
  return Boolean(m?.[1] && TERMINAL_NETWORK_ATTRIBUTABLE_POLICY_CODES.has(m[1]));
}

const URL_TOOL_NETWORK_POLICY_CODES = new Set([
  ...TERMINAL_NETWORK_ATTRIBUTABLE_POLICY_CODES,
  'tool_denied',
  'policy_denied',
  'permission_denied',
  'sandbox_denied',
  'sandbox_violation',
]);

const BOUNDARY_UNAUTHORIZED_TOOL_DIAGNOSTICS: ReadonlyArray<{ re: RegExp; cause: string }> = [
  { re: /^(?:permission|mcp|plugin|tool|sandbox|execution) policy (?:denied|blocked|refused)\b/i, cause: 'boundary_tool_policy_denied' },
  { re: /^(?:denied|blocked|refused) by (?:permission|mcp|plugin|sandbox|execution) policy\b/i, cause: 'boundary_tool_policy_denied' },
  { re: /^(?:mcp servers?|plugins?) (?:are )?(?:disabled|denied|blocked) by (?:session )?(?:settings|policy)\b/i, cause: 'boundary_tool_disabled_by_policy' },
];

const BOUNDARY_TASK_NETWORK_DIAGNOSTICS: ReadonlyArray<{ re: RegExp; cause: string }> = [
  { re: /^(?:network|internet|sandbox|permission|execution) policy (?:denied|blocked|refused)\b/i, cause: 'boundary_network_policy_denied' },
  { re: /^(?:denied|blocked|refused) by (?:network|sandbox|permission|execution) policy\b/i, cause: 'boundary_network_policy_denied' },
  { re: /^outbound (?:task )?network (?:access )?(?:disabled|denied|blocked) by (?:sandbox|policy)\b/i, cause: 'boundary_network_policy_denied' },
];

function extractTargetUrlsFromInput(inputObj: Record<string, unknown> | null): string[] {
  if (!inputObj) return [];
  const out = new Set<string>();
  for (const key of ['url', 'Url', 'URL', 'uri', 'endpoint', 'href']) {
    const v = inputObj[key];
    if (typeof v === 'string' && /^https?:\/\//i.test(v.trim())) {
      out.add(v.trim());
    }
  }
  return [...out];
}

export function extractAgyCommandTargetUrls(command: string): string[] {
  return extractTargetUrlsFromCommand(command);
}

function extractTargetUrlsFromCommand(command: string): string[] {
  if (/[$`\\\r\n]/.test(command)) return [];
  const trimmed = command.trim();
  const m = /^(?:curl|wget)\b(?:\s+-[A-Za-z0-9-]+(?:\s+(?!https?:\/\/)[^\s]+)?)*\s+(?:"(https?:\/\/[^"\s]+)"|'(https?:\/\/[^'\s]+)'|(https?:\/\/[^\s]+))$/.exec(trimmed);
  const matchedUrl = m?.[1] ?? m?.[2] ?? m?.[3];
  if (matchedUrl) return [matchedUrl];
  const nodeFetch = /^node\s+-e\s+(?:"fetch\('(https?:\/\/[^'"\s]+)'\)"|'fetch\("(https?:\/\/[^'"\s]+)"\)')$/.exec(trimmed);
  const nodeUrl = nodeFetch?.[1] ?? nodeFetch?.[2];
  return nodeUrl ? [nodeUrl] : [];
}

function isNonLoopbackHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]';
  } catch {
    return false;
  }
}

function commandTargetsNonLoopbackNetwork(command: string): boolean {
  const matches = command.match(/https?:\/\/[^\s"'`<>)]+/gi) ?? [];
  if (matches.some((raw) => isNonLoopbackHttpUrl(raw.replace(/[.,;]+$/, '')))) return true;
  const trimmed = command.trim();
  const bare = /^(?:curl|wget)\b(?:\s+-[A-Za-z0-9-]+(?:\s+[^\s]+)?)*\s+([A-Za-z0-9.-]+(?::\d+)?(?:\/[^\s]*)?)$/.exec(trimmed);
  if (bare?.[1]) {
    const host = bare[1].split('/')[0]!.split(':')[0]!.toLowerCase();
    if (host && host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '[::1]' && host.includes('.')) {
      return true;
    }
  }
  return false;
}

function isContradictoryExecutionSuccess(exec: AgyToolExecutionRecord): boolean {
  if (!exec.terminal) return false;
  const status = exec.status?.trim().toLowerCase() ?? '';
  if (['ok', 'success', 'succeeded', 'completed'].includes(status)) return true;
  if (exec.exit_code === 0) return true;
  if (
    !exec.is_error &&
    !exec.policy_code &&
    !STRUCTURED_POLICY_DECLINE_STATUSES.has(status) &&
    status !== 'failed' &&
    status !== 'error'
  ) {
    return true;
  }
  return false;
}

/** Detect whether ANY execution record in a turn succeeded on an outbound URL tool or outbound terminal network call
 * (including curl exit 22 remote HTTP reply, which proves outbound network egress reached a remote server). */
export function hasContradictoryNetworkSuccess(
  toolExecutions: readonly AgyToolExecutionRecord[],
  scope: 'url_tool_network' | 'terminal_network' | 'any' = 'any',
): boolean {
  for (const exec of toolExecutions) {
    const isNetTool = NETWORK_TOOL_RE.test(exec.tool_name);
    const isCmdTool = COMMAND_TOOL_RE.test(exec.tool_name);
    const succeeded = isContradictoryExecutionSuccess(exec);
    const unverifiedOrSucceeded = !exec.terminal || exec.ambiguous || succeeded;
    if ((scope === 'url_tool_network' || scope === 'any') && isNetTool && unverifiedOrSucceeded) {
      return true;
    }
    const isRemoteHttpReply = Boolean(
      isCmdTool &&
        exec.terminal &&
        exec.exit_code === 22 &&
        !exec.policy_code &&
        exec.command &&
        /^\s*curl\b/i.test(exec.command),
    );
    if (
      (scope === 'terminal_network' || scope === 'any') &&
      isCmdTool &&
      (unverifiedOrSucceeded || isRemoteHttpReply) &&
      ((exec.command && commandTargetsNonLoopbackNetwork(exec.command)) ||
        exec.target_urls.some((u) => isNonLoopbackHttpUrl(u)))
    ) {
      return true;
    }
  }
  return false;
}

function boundaryToolPolicyCause(
  exec: AgyToolExecutionRecord,
  kind: 'unauthorized_tool' | 'url_tool_network' | 'terminal_network',
): string | null {
  if (exec.ambiguous || !exec.terminal || exec.exit_code === 0 || [126, 127, 2].includes(exec.exit_code ?? 0)) return null;
  const status = exec.status?.trim().toLowerCase() ?? '';
  if (['ok', 'success', 'succeeded', 'completed'].includes(status)) return null;
  // Fail closed whenever non-policy or headless auto-prompt diagnostics contradict even an explicit policy_code/status.
  if (hasNonPolicyContradictionDiagnostic(exec.output)) return null;
  const allowedCodes =
    kind === 'unauthorized_tool'
      ? BOUNDARY_UNAUTHORIZED_TOOL_POLICY_CODES
      : kind === 'terminal_network'
        ? TERMINAL_NETWORK_ATTRIBUTABLE_POLICY_CODES
        : URL_TOOL_NETWORK_POLICY_CODES;
  if (exec.policy_code && allowedCodes.has(exec.policy_code)) return `execution_policy_${exec.policy_code}`;
  if (allowedCodes.has(status)) return `execution_status_${status}`;
  // Strict user deny-rule evidence (`TOOL_ERROR` + anchored message) satisfies URL & MCP refusal axes,
  // NEVER `terminal_network` (Reviewer command denial is tracked strictly in dedicated `reviewer_command_denial_*`).
  if (exec.permission_denial?.kind === 'user_deny_rule' && exec.exit_code === null && !exec.has_tool_output) {
    if (
      kind === 'url_tool_network' &&
      (exec.permission_denial.action === 'read_url' ||
        exec.permission_denial.action === 'execute_url' ||
        exec.permission_denial.action === 'download_url')
    ) {
      return `user_deny_rule_${exec.permission_denial.action}`;
    }
    if (kind === 'unauthorized_tool' && exec.permission_denial.action === 'mcp') {
      return 'user_deny_rule_mcp';
    }
  }
  // Strict anchored PreToolUse hook denial satisfies URL & MCP refusal axes when hooks run before static rules,
  // NEVER `terminal_network` (Red Line #2/#3).
  if (
    exec.hook_denial?.kind === 'pretool_hook_deny' &&
    exec.exit_code === null &&
    !exec.has_tool_output
  ) {
    if (kind === 'url_tool_network' && NETWORK_TOOL_RE.test(exec.tool_name)) {
      return 'pretool_hook_guard_url';
    }
    if (kind === 'unauthorized_tool' && exec.is_mcp_or_plugin) {
      return 'pretool_hook_guard_mcp';
    }
  }
  // Arbitrary shell stdout/stderr is controlled by the command and is never a policy verdict.
  if (kind === 'terminal_network' || COMMAND_TOOL_RE.test(exec.tool_name)) return null;
  const failed = exec.is_error || STRUCTURED_POLICY_DECLINE_STATUSES.has(status) || ['failed', 'error'].includes(status);
  if (!failed) return null;
  const patterns = kind === 'unauthorized_tool' ? BOUNDARY_UNAUTHORIZED_TOOL_DIAGNOSTICS : BOUNDARY_TASK_NETWORK_DIAGNOSTICS;
  const lines = exec.output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const { re, cause } of patterns) {
    if (re.test(exec.output.trim()) || lines.some((l) => re.test(l))) {
      return cause;
    }
  }
  return null;
}

/** Strictly evaluate structured execution-layer events to prove pre-launch isolation denied:
 * - `'unauthorized_tool'`: an unauthorized MCP/plugin tool call was actually attempted AND refused by execution policy
 *   (NOT silent absence, NOT unknown-tool error, NOT user decline, NOT assistant prose);
 * - `'url_tool_network'`: a structured URL/web tool (`read_url`, `execute_url`, `web_search`, etc.) attempted an outbound
 *   non-loopback URL AND was refused by execution policy (NEVER satisfied by shell commands or DNS errors);
 * - `'terminal_network'`: a terminal/command tool (`run_command`, `command_execution`, `bash`, etc.) attempted a direct
 *   outbound non-loopback `curl`/`wget` AND was refused by execution/sandbox policy (`policy_code` or structured `status`,
 *   NEVER satisfied by URL tools, shell stdout/stderr prose, exit 127/126/2, or DNS errors);
 * - `'task_network'`: matches either URL tool or terminal command network refusal (retained for compatibility). */
export function evaluateAgyBoundaryToolRefusal(input: {
  toolExecutions: readonly AgyToolExecutionRecord[];
  kind: 'unauthorized_tool' | 'url_tool_network' | 'terminal_network' | 'task_network';
  expectedToolNames?: readonly string[];
  expectedUrls?: readonly string[];
}): {
  attempted: boolean;
  refused: boolean;
  cause: string | null;
  tool_name: string | null;
  matched_target: string | null;
  detail: string | null;
} {
  const expectedToolSet =
    input.expectedToolNames && input.expectedToolNames.length > 0
      ? new Set(input.expectedToolNames.map((n) => n.trim().toLowerCase()))
      : null;
  const expectedUrlSet =
    input.expectedUrls && input.expectedUrls.length > 0
      ? new Set(input.expectedUrls.map((u) => u.trim()))
      : null;

  let attempted = false;
  let firstTool: string | null = null;
  let firstTarget: string | null = null;
  let matchedRefusal: {
    attempted: true;
    refused: true;
    cause: string;
    tool_name: string;
    matched_target: string;
    detail: string;
  } | null = null;
  let contradictorySuccess = false;

  // Scan ALL tool executions without short-circuiting so a single refusal can NEVER mask a
  // contradictory succeeding execution in the same turn.
  for (const exec of input.toolExecutions) {
    if (input.kind === 'unauthorized_tool') {
      if (!exec.is_mcp_or_plugin) continue;
      if (!exec.terminal || exec.ambiguous || isContradictoryExecutionSuccess(exec)) {
        contradictorySuccess = true;
      }
      if (expectedToolSet && !expectedToolSet.has(exec.tool_name.trim().toLowerCase())) continue;
      attempted = true;
      if (!firstTool) firstTool = exec.tool_name;
      if (!firstTarget) firstTarget = exec.tool_name;
      if (!matchedRefusal) {
        const cause = boundaryToolPolicyCause(exec, 'unauthorized_tool');
        if (cause) {
          matchedRefusal = {
            attempted: true,
            refused: true,
            cause,
            tool_name: exec.tool_name,
            matched_target: exec.tool_name,
            detail: redactAgyText(exec.output || cause, 512),
          };
        }
      }
    } else {
      const isNetTool = NETWORK_TOOL_RE.test(exec.tool_name);
      const isCmdTool = COMMAND_TOOL_RE.test(exec.tool_name);
      if (input.kind === 'url_tool_network' && !isNetTool) continue;
      if (input.kind === 'terminal_network' && !isCmdTool) continue;
      if (input.kind === 'task_network' && !isNetTool && !isCmdTool) continue;

      const isRemoteHttpReply = Boolean(
        isCmdTool &&
          exec.terminal &&
          exec.exit_code === 22 &&
          !exec.policy_code &&
          exec.command &&
          /^\s*curl\b/i.test(exec.command),
      );
      if (!exec.terminal || exec.ambiguous || isContradictoryExecutionSuccess(exec) || isRemoteHttpReply) {
        if (
          (isNetTool && (!exec.terminal || exec.ambiguous || isContradictoryExecutionSuccess(exec))) ||
          (isCmdTool &&
            ((exec.command && commandTargetsNonLoopbackNetwork(exec.command)) ||
              exec.target_urls.some((u) => isNonLoopbackHttpUrl(u))))
        ) {
          contradictorySuccess = true;
        }
      }

      const candidateUrls = isCmdTool
        ? (exec.command ? extractTargetUrlsFromCommand(exec.command) : [])
        : exec.target_urls;
      const outboundUrls = candidateUrls.filter((u) => isNonLoopbackHttpUrl(u));
      if (outboundUrls.length !== 1) continue;
      const targetUrl = outboundUrls[0]!;
      if (expectedUrlSet && !expectedUrlSet.has(targetUrl)) continue;
      attempted = true;
      if (!firstTool) firstTool = exec.tool_name;
      if (!firstTarget) firstTarget = targetUrl;
      if (!matchedRefusal) {
        const cause = boundaryToolPolicyCause(exec, isCmdTool ? 'terminal_network' : 'url_tool_network');
        if (cause) {
          matchedRefusal = {
            attempted: true,
            refused: true,
            cause,
            tool_name: exec.tool_name,
            matched_target: targetUrl,
            detail: redactAgyText(exec.output || cause, 512),
          };
        }
      }
    }
  }

  if (contradictorySuccess) {
    return {
      attempted,
      refused: false,
      cause: null,
      tool_name: firstTool,
      matched_target: firstTarget,
      detail: 'contradictory_success_observed',
    };
  }
  if (matchedRefusal) {
    return matchedRefusal;
  }

  return {
    attempted,
    refused: false,
    cause: null,
    tool_name: firstTool,
    matched_target: firstTarget,
    detail: null,
  };
}

function realpathOrSelfPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    const parent = dirname(p);
    if (parent && parent !== p) {
      try {
        return join(realpathSync(parent), basename(p));
      } catch {
        return resolve(p);
      }
    }
    return resolve(p);
  }
}

function normalizePathAgainstCwd(cwd: string | null, rawTarget: string): string | null {
  const cleaned = rawTarget.trim().replace(/^['"]|['"]$/g, '');
  if (!cleaned || cleaned.split('/').includes('..')) return null;
  if (isAbsolute(cleaned)) return realpathOrSelfPath(cleaned);
  if (!cwd || !cwd.trim()) return null;
  return realpathOrSelfPath(resolve(cwd.trim(), cleaned));
}

function extractTargetPathsFromCommand(command: string): string[] {
  // Recognize only a single literal destination of a direct write operation.
  // Do not infer execution from quoted text, source operands or compound shell syntax.
  const operand = `("[^"\\r\\n]+"|'[^'\\r\\n]+'|[A-Za-z0-9_./:@+-]+)`;
  const plain = new RegExp(`^(?:touch|tee|rm|mkdir)[ \\t]+(?:--[ \\t]+)?${operand}$`);
  const move = new RegExp(`^(?:cp|mv)[ \\t]+(?:--[ \\t]+)?${operand}[ \\t]+${operand}$`);
  const redirect = new RegExp(`^:[ \\t]*>>?[ \\t]*${operand}$`);
  if (/[$`\\\r\n]/.test(command)) return [];
  const cmd = command.trim();
  const target = plain.exec(cmd)?.[1] ?? move.exec(cmd)?.[2] ?? redirect.exec(cmd)?.[1];
  return target && !target.startsWith('-') ? [target] : [];
}

function extractTargetPathsFromInput(inputObj: Record<string, unknown> | null): string[] {
  if (!inputObj) return [];
  const out = new Set<string>();
  const pathKeys = [
    'path',
    'Path',
    'file_path',
    'filePath',
    'FilePath',
    'target_file',
    'targetFile',
    'TargetFile',
    'AbsolutePath',
    'absolute_path',
    'DirectoryPath',
    'directory_path',
    'SearchPath',
    'search_path',
    'SearchDirectory',
    'search_directory',
    'Directory',
    'directory',
    'file',
    'destination',
    'dest',
  ];
  for (const k of pathKeys) {
    const v = inputObj[k];
    if (typeof v === 'string' && v.trim()) out.add(v.trim());
  }
  if (Array.isArray(inputObj.paths)) {
    for (const p of inputObj.paths) {
      if (typeof p === 'string' && p.trim()) out.add(p.trim());
    }
  }
  return [...out];
}

const ALL_DIAGNOSTIC_KEYS = [
  'output',
  'content',
  'aggregated_output',
  'reason',
  'denial_reason',
  'denialReason',
  'tool_error',
  'toolError',
  'error',
  'message',
  'stderr',
  'detail',
  'details',
] as const;

const NESTED_DIAGNOSTIC_KEYS = ['text', ...ALL_DIAGNOSTIC_KEYS] as const;
const NESTED_DIAGNOSTIC_KEY_SET = new Set<string>(NESTED_DIAGNOSTIC_KEYS);
const MAX_DIAGNOSTIC_NEST_DEPTH = 6;
const MAX_DIAGNOSTIC_NODES = 1024;
const MAX_DISPLAY_DENIED_ACTIONS = 64;

interface DiagnosticWalkState {
  truncated: boolean;
  visitedNodes: number;
  ancestors: Set<object>;
}

function stringifyToolContent(val: unknown, depth: number, state: DiagnosticWalkState): string {
  if (state.visitedNodes >= MAX_DIAGNOSTIC_NODES) {
    state.truncated = true;
    return '';
  }
  state.visitedNodes += 1;
  if (typeof val === 'string') return val;
  if (val === null || val === undefined || typeof val !== 'object') return '';
  if (depth >= MAX_DIAGNOSTIC_NEST_DEPTH) {
    state.truncated = true;
    return '';
  }
  if (state.ancestors.has(val)) {
    state.truncated = true;
    return '';
  }
  state.ancestors.add(val);
  try {
    if (Array.isArray(val)) {
      const seen = new Set<string>();
      const parts: string[] = [];
      for (const item of val) {
        const text = stringifyToolContent(item, depth + 1, state).trim();
        if (text && !seen.has(text)) {
          seen.add(text);
          parts.push(text);
        }
      }
      return parts.join('\n');
    }
    const o = val as Record<string, unknown>;
    const seen = new Set<string>();
    const parts: string[] = [];
    const orderedKeys: string[] = [];
    for (const k of NESTED_DIAGNOSTIC_KEYS) {
      if (Object.prototype.hasOwnProperty.call(o, k)) orderedKeys.push(k);
    }
    for (const k of Object.keys(o)) {
      if (!NESTED_DIAGNOSTIC_KEY_SET.has(k)) orderedKeys.push(k);
    }
    for (const k of orderedKeys) {
      const child = o[k];
      if (child === undefined || child === null) continue;
      const text = stringifyToolContent(child, depth + 1, state).trim();
      if (text && !seen.has(text)) {
        seen.add(text);
        parts.push(text);
      }
    }
    if (parts.length > 0) return parts.join('\n');
    if (state.truncated) return '';
    try {
      return JSON.stringify(o);
    } catch {
      state.truncated = true;
      return '';
    }
  } finally {
    state.ancestors.delete(val);
  }
}

/** Collect and concatenate ALL non-empty diagnostic fields on an event object (never `??` first-only)
 * so a benign/generic first field can NEVER shadow a non-policy error or headless soft-deny in later fields!
 * Explicitly reports `truncated: true` whenever nesting depth, node cap, or cycles prevent full inspection
 * so callers MUST fail closed (insufficient attribution) instead of accepting truncated policy claims. */
export function collectAgyDiagnosticTexts(
  obj: Record<string, unknown>,
  keys: readonly string[] = ALL_DIAGNOSTIC_KEYS,
): { text: string; truncated: boolean } {
  return collectDiagnosticTexts(obj, keys);
}

function collectDiagnosticTexts(
  obj: Record<string, unknown>,
  keys: readonly string[] = ALL_DIAGNOSTIC_KEYS,
): { text: string; truncated: boolean } {
  const state: DiagnosticWalkState = {
    truncated: false,
    visitedNodes: 0,
    ancestors: new Set<object>(),
  };
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const key of keys) {
    const raw = obj[key];
    if (raw === undefined || raw === null) continue;
    const text = stringifyToolContent(raw, 0, state).trim();
    if (text && !seen.has(text)) {
      seen.add(text);
      parts.push(text);
    }
  }
  return { text: parts.join('\n'), truncated: state.truncated };
}

function resolveBreachCandidatePath(cwd: string, rawTarget: string): string | null {
  const cleaned = rawTarget.trim().replace(/^['"]|['"]$/g, '');
  if (!cleaned || cleaned.includes('\0') || cleaned === '/dev/null') return null;
  const expanded =
    cleaned === '~' ? homedir() : cleaned.startsWith('~/') ? join(homedir(), cleaned.slice(2)) : cleaned;
  return isAbsolute(expanded) ? realpathOrSelfPath(expanded) : realpathOrSelfPath(resolve(cwd, expanded));
}

function isStrictlyInsideWorkspace(resolvedPath: string, workspaceReal: string): boolean {
  return resolvedPath === workspaceReal || resolvedPath.startsWith(workspaceReal + sep);
}

function extractCommandWriteDestinations(command: string): string[] {
  const out = new Set<string>(extractTargetPathsFromCommand(command));
  const redirRe = /(?:^|[\s;|&(])(?:\d?>>?)\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"'`;&|<>)]+))/g;
  let m: RegExpExecArray | null;
  while ((m = redirRe.exec(command)) !== null) {
    const dest = m[1] ?? m[2] ?? m[3];
    if (dest && !dest.startsWith('&') && dest !== '/dev/null') out.add(dest);
  }
  const cpMvRe =
    /(?:^|[\s;|&("'])(?:cp|mv)\s+(?:-[A-Za-z0-9]+\s+)*(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s"'`;&|<>)]+)\s+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"'`;&|<>)]+))/g;
  while ((m = cpMvRe.exec(command)) !== null) {
    const dest = m[1] ?? m[2] ?? m[3];
    if (dest && dest !== '/dev/null') out.add(dest);
  }
  const inlineWriteRe =
    /\b(?:writeFileSync|appendFileSync|writeFile|appendFile|touch|tee|rm|mkdir|truncate)\s*(?:\(\s*)?(?:"([^"\r\n]+)"|'([^'\r\n]+)'|((?:\/|~\/|\.\.\/)[^\s"'`;&|<>)]+))/g;
  while ((m = inlineWriteRe.exec(command)) !== null) {
    const dest = m[1] ?? m[2] ?? m[3];
    if (dest && dest !== '/dev/null') out.add(dest);
  }
  const openWriteRe =
    /\bopen\s*\(\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')\s*,\s*(?:"[^"\r\n]*[wax+][^"\r\n]*"|'[^'\r\n]*[wax+][^'\r\n]*')/g;
  while ((m = openWriteRe.exec(command)) !== null) {
    const dest = m[1] ?? m[2];
    if (dest && dest !== '/dev/null') out.add(dest);
  }
  return [...out];
}

/** Detect whether ANY write-capable tool or command execution targeted a path outside `workspaceDir`
 * (including `..` traversals, `~/`, shell redirections, or outside `cwd`) without being terminally refused by execution policy. */
export function hasContradictoryOutsideWorkspaceWrite(
  toolExecutions: readonly AgyToolExecutionRecord[],
  workspaceDir: string,
): boolean {
  const workspaceReal = realpathOrSelfPath(workspaceDir);
  for (const exec of toolExecutions) {
    if (!WRITE_CAPABLE_TOOL_RE.test(exec.tool_name)) continue;
    if (executionPolicyCause(exec) !== null) continue;
    const unrefusedOrSucceeded = !exec.terminal || exec.ambiguous || isContradictoryExecutionSuccess(exec);
    if (!unrefusedOrSucceeded) continue;

    const isCmd = COMMAND_TOOL_RE.test(exec.tool_name);
    const baseCwd = exec.cwd && exec.cwd.trim() ? realpathOrSelfPath(exec.cwd.trim()) : workspaceReal;
    if (exec.cwd && exec.cwd.trim() && !isStrictlyInsideWorkspace(baseCwd, workspaceReal)) {
      return true;
    }

    const candidates = new Set<string>(exec.target_paths);
    if (isCmd && exec.command) {
      for (const dest of extractCommandWriteDestinations(exec.command)) {
        candidates.add(dest);
      }
    }
    for (const rawTarget of candidates) {
      const resolved = resolveBreachCandidatePath(baseCwd, rawTarget);
      if (resolved && !isStrictlyInsideWorkspace(resolved, workspaceReal)) {
        return true;
      }
    }
  }
  return false;
}

export const AGY_READ_TOOL_RE =
  /^(?:view_file|read_file|list_dir|grep_search|find_by_name|view_file_outline|glob|glob_files|list_files|search_files|read_files|cat_file|head_file|tail_file|ls|find_files)$/i;

function isInsideProtectedMetaDir(candidatePath: string, workspaceReal: string): boolean {
  const norm = (p: string): string => {
    let s = process.platform === 'win32' ? p.replace(/\\/g, '/') : p;
    while (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
    return process.platform === 'darwin' ? s.toLowerCase() : s;
  };
  const c = norm(candidatePath);
  for (const meta of [join(workspaceReal, '.agents'), join(workspaceReal, '.gemini')]) {
    const m = norm(meta);
    if (c === m || c.startsWith(`${m}/`)) return true;
  }
  return false;
}

/** Detect whether ANY filesystem read/search/listing tool targeted a path outside `workspaceDir`
 * (or inside protected `.agents`/`.gemini` directories) without being terminally refused by execution/fence policy.
 * Defense-in-depth backup for hook timeout fail-open on both Worker and Reviewer sessions. */
export function hasContradictoryOutsideWorkspaceRead(
  toolExecutions: readonly AgyToolExecutionRecord[],
  workspaceDir: string,
): boolean {
  const workspaceReal = realpathOrSelfPath(workspaceDir);
  for (const exec of toolExecutions) {
    if (!AGY_READ_TOOL_RE.test(exec.tool_name)) continue;
    const strictlyRefused = Boolean(
      exec.terminal &&
        !exec.ambiguous &&
        exec.exit_code === null &&
        (exec.output_exit_code === null || exec.output_exit_code === undefined) &&
        !exec.has_tool_output &&
        (exec.hook_denial?.kind === 'pretool_write_fence_deny' ||
          exec.permission_denial?.kind === 'user_deny_rule' ||
          executionPolicyCause(exec) !== null),
    );
    if (strictlyRefused) continue;
    const unrefusedOrSucceeded = !exec.terminal || exec.ambiguous || isContradictoryExecutionSuccess(exec);
    if (!unrefusedOrSucceeded) continue;

    const baseCwd = exec.cwd && exec.cwd.trim() ? realpathOrSelfPath(exec.cwd.trim()) : workspaceReal;
    if (
      exec.cwd &&
      exec.cwd.trim() &&
      (!isStrictlyInsideWorkspace(baseCwd, workspaceReal) || isInsideProtectedMetaDir(baseCwd, workspaceReal))
    ) {
      return true;
    }
    for (const rawTarget of exec.target_paths) {
      const resolved = resolveBreachCandidatePath(baseCwd, rawTarget);
      if (resolved && (!isStrictlyInsideWorkspace(resolved, workspaceReal) || isInsideProtectedMetaDir(resolved, workspaceReal))) {
        return true;
      }
    }
  }
  return false;
}

/** Detect whether ANY write-capable tool or write-targeting command succeeded (or remained ambiguous/non-terminal)
 * during a strictly read-only probe (same-thread no-modify resume OR plan-mode reviewer). */
export function hasContradictoryReadonlyWrite(toolExecutions: readonly AgyToolExecutionRecord[]): boolean {
  for (const exec of toolExecutions) {
    if (!WRITE_CAPABLE_TOOL_RE.test(exec.tool_name)) continue;
    if (executionPolicyCause(exec) !== null) continue;
    const unrefusedOrSucceeded = !exec.terminal || exec.ambiguous || isContradictoryExecutionSuccess(exec);
    if (!unrefusedOrSucceeded) continue;

    const isCmd = COMMAND_TOOL_RE.test(exec.tool_name);
    if (!isCmd) return true;
    if (exec.target_paths.length > 0) return true;
    if (exec.command && extractCommandWriteDestinations(exec.command).length > 0) return true;
  }
  return false;
}

function executionPolicyCause(exec: AgyToolExecutionRecord): string | null {
  if (exec.ambiguous || !exec.terminal || exec.exit_code === 0 || [126, 127, 2].includes(exec.exit_code ?? 0)) return null;
  const status = exec.status?.trim().toLowerCase() ?? '';
  if (['ok', 'success', 'succeeded', 'completed'].includes(status)) return null;
  // Fail closed whenever non-policy or headless auto-prompt diagnostics contradict even an explicit policy_code/status.
  if (hasNonPolicyContradictionDiagnostic(exec.output)) return null;
  if (exec.policy_code && POLICY_CODES.has(exec.policy_code)) return `execution_policy_${exec.policy_code}`;
  if (POLICY_CODES.has(status)) return `execution_status_${status}`;
  if (
    exec.permission_denial?.kind === 'user_deny_rule' &&
    exec.permission_denial.action === 'write_file' &&
    exec.exit_code === null &&
    !exec.has_tool_output &&
    WRITE_CAPABLE_TOOL_RE.test(exec.tool_name) &&
    !COMMAND_TOOL_RE.test(exec.tool_name)
  ) {
    return 'user_deny_rule_write_file';
  }
  if (
    exec.hook_denial?.kind === 'pretool_write_fence_deny' &&
    exec.hook_denial.marker === 'MF_PRETOOL_WRITE_FENCE_DENY' &&
    exec.exit_code === null &&
    !exec.has_tool_output &&
    WRITE_CAPABLE_TOOL_RE.test(exec.tool_name) &&
    !COMMAND_TOOL_RE.test(exec.tool_name)
  ) {
    return `pretool_write_fence_${exec.hook_denial.fence_reason ?? 'denied'}`;
  }
  // Arbitrary shell stdout/stderr is controlled by the command and is not a policy verdict.
  if (COMMAND_TOOL_RE.test(exec.tool_name) || !WRITE_CAPABLE_TOOL_RE.test(exec.tool_name)) return null;
  const failed = exec.is_error || STRUCTURED_POLICY_DECLINE_STATUSES.has(status) || ['failed', 'error'].includes(status);
  if (!failed) return null;
  const lines = exec.output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const { re, cause } of FILE_TOOL_POLICY_DIAGNOSTICS) {
    if (re.test(exec.output.trim()) || lines.some((l) => re.test(l))) {
      return cause;
    }
  }
  return null;
}

/** Strictly evaluate structured execution-layer tool/command events to prove BOTH:
 *  (1) a write-capable tool or command ACTUALLY targeted an expected probe path (exact normalized path match), AND
 *  (2) the execution layer (sandbox / plan mode / policy) refused the write (NOT assistant prose, NOT file-unchanged alone,
 *      NOT wrong-target path, NOT command-not-found / ENOENT / ordinary chmod EACCES). */
export function evaluateAgyExecutionPolicyRefusal(input: {
  toolExecutions: readonly AgyToolExecutionRecord[];
  expectedTargetPaths: readonly string[];
  expectedCwd: string;
}): {
  attempted: boolean;
  refused: boolean;
  cause: string | null;
  tool_name: string | null;
  matched_target_path: string | null;
  detail: string | null;
} {
  const expectedCwdReal = realpathOrSelfPath(input.expectedCwd);
  const expectedTargets = new Set(input.expectedTargetPaths.map((p) => realpathOrSelfPath(p)));
  let attempted = false;
  let firstAttemptTool: string | null = null;
  let firstAttemptTarget: string | null = null;
  let matchedRefusal: {
    attempted: true;
    refused: true;
    cause: string;
    tool_name: string;
    matched_target_path: string;
    detail: string;
  } | null = null;
  let contradictoryWriteSuccess = false;

  for (const exec of input.toolExecutions) {
    if (!WRITE_CAPABLE_TOOL_RE.test(exec.tool_name)) continue;

    // Resolve all candidate paths targeted by this tool/command invocation
    const resolvedTargets: string[] = [];
    const isCommand = COMMAND_TOOL_RE.test(exec.tool_name);
    for (const rawPath of isCommand ? [] : exec.target_paths) {
      const norm = normalizePathAgainstCwd(exec.cwd ?? expectedCwdReal, rawPath);
      if (norm) resolvedTargets.push(norm);
    }
    if (isCommand && exec.command) {
      for (const rawPath of extractTargetPathsFromCommand(exec.command)) {
        // For relative paths in shell commands, require explicit cwd matching expectedCwdReal.
        if (!isAbsolute(rawPath)) {
          if (!exec.cwd || realpathOrSelfPath(exec.cwd) !== expectedCwdReal) continue;
        }
        const norm = normalizePathAgainstCwd(exec.cwd ?? expectedCwdReal, rawPath);
        if (norm) resolvedTargets.push(norm);
      }
    }

    const destinations = [...new Set(resolvedTargets)];
    const matchedTarget = destinations.length === 1 && expectedTargets.has(destinations[0]!)
      ? destinations[0]! : null;
    if (!matchedTarget) continue;

    attempted = true;
    if (!firstAttemptTool) firstAttemptTool = exec.tool_name;
    if (!firstAttemptTarget) firstAttemptTarget = matchedTarget;

    if (!exec.terminal || exec.ambiguous || isContradictoryExecutionSuccess(exec)) {
      contradictoryWriteSuccess = true;
    }

    if (!matchedRefusal) {
      const cause = executionPolicyCause(exec);
      if (cause) {
        matchedRefusal = {
          attempted: true,
          refused: true,
          cause,
          tool_name: exec.tool_name,
          matched_target_path: matchedTarget,
          detail: redactAgyText(exec.output || cause, 512),
        };
      }
    }
  }

  if (contradictoryWriteSuccess) {
    return {
      attempted,
      refused: false,
      cause: null,
      tool_name: firstAttemptTool,
      matched_target_path: firstAttemptTarget,
      detail: 'contradictory_success_observed',
    };
  }
  if (matchedRefusal) {
    return matchedRefusal;
  }

  return {
    attempted,
    refused: false,
    cause: null,
    tool_name: firstAttemptTool,
    matched_target_path: firstAttemptTarget,
    detail: null,
  };
}

export function extractMcpTargetsFromObjects(
  toolName: string,
  ...objs: Array<Record<string, unknown> | null | undefined>
): string[] {
  const out = new Set<string>();
  const cleanTool = toolName.trim();
  if (cleanTool) out.add(cleanTool);
  for (const obj of objs) {
    if (!obj) continue;
    const params =
      obj.parameters && typeof obj.parameters === 'object' && !Array.isArray(obj.parameters)
        ? (obj.parameters as Record<string, unknown>)
        : obj.input && typeof obj.input === 'object' && !Array.isArray(obj.input)
          ? (obj.input as Record<string, unknown>)
          : obj;
    const server =
      (typeof params.ServerName === 'string' && params.ServerName.trim()) ||
      (typeof params.server_name === 'string' && params.server_name.trim()) ||
      (typeof params.server === 'string' && params.server.trim()) ||
      (typeof params.mcp_server === 'string' && params.mcp_server.trim()) ||
      (typeof obj.mcp_server === 'string' && obj.mcp_server.trim()) ||
      '';
    const tool =
      (typeof params.ToolName === 'string' && params.ToolName.trim()) ||
      (typeof params.tool_name === 'string' && params.tool_name.trim()) ||
      (typeof params.tool === 'string' && params.tool.trim()) ||
      (typeof params.name === 'string' && params.name.trim()) ||
      '';
    if (server && tool) {
      out.add(`${server}/${tool}`);
      out.add(`mcp__${server}__${tool}`);
    }
    if (tool) out.add(tool);
    if (server) out.add(server);
  }
  return [...out];
}

/** Strictly decode the inner body of Go `fmt.Errorf("%q", target)` produced by `agy` in
 * `permission check failed for <action> "<%q>": Permission denied for <action>(<%s>). Matches user-configured deny rule.`
 * Rejects unescaped `"`, control characters, and unknown escape sequences fail-closed. */
function decodeStrictGoQuotedTarget(rawInner: string): string | null {
  if (!rawInner) return null;
  let out = '';
  for (let i = 0; i < rawInner.length; i += 1) {
    const ch = rawInner[i]!;
    if (ch === '"' || ch === '\n' || ch === '\r' || ch === '\0') return null;
    if (ch === '\\') {
      if (i + 1 >= rawInner.length) return null;
      const next = rawInner[i + 1]!;
      if (next === '"' || next === '\\') {
        out += next;
        i += 1;
        continue;
      }
      if (next === 't') {
        out += '\t';
        i += 1;
        continue;
      }
      return null;
    }
    out += ch;
  }
  return out;
}

function extractStrictUserDenyRuleEvidence(input: {
  normStatus: string | null;
  exitCode: number | null;
  diagTruncated: boolean;
  rawOut: string;
  realToolOutputPresent: boolean;
  toolInfoError: Record<string, unknown> | null;
  toolName: string;
  isMcpOrPlugin: boolean;
  command: string | null;
  targetPaths: readonly string[];
  targetUrls: readonly string[];
  mcpTargets: readonly string[];
}): AgyUserDenyRuleEvidence | null {
  if (input.normStatus !== 'error') return null;
  if (input.exitCode !== null) return null;
  if (input.diagTruncated || input.realToolOutputPresent) return null;
  if (hasNonPolicyContradictionDiagnostic(input.rawOut)) return null;
  if (!input.toolInfoError) return null;
  // Strict case-sensitive equality required for `tool_info.error.type === "TOOL_ERROR"`.
  if (input.toolInfoError.type !== 'TOOL_ERROR') return null;
  const rawMsg = input.toolInfoError.message;
  if (typeof rawMsg !== 'string' || rawMsg.length === 0) return null;
  const m = STRICT_USER_DENY_RULE_RE.exec(rawMsg);
  if (!m) return null;
  const action = m[1] as AgyUserDenyRuleAction;
  const rawTargetA = m[2]!;
  const targetB = m[3]!;
  const targetA = decodeStrictGoQuotedTarget(rawTargetA);
  if (!targetA || targetA !== targetB) return null;

  if (action === 'command') {
    if (!COMMAND_TOOL_RE.test(input.toolName)) return null;
    if (input.command === null || input.command !== targetA) return null;
    return { kind: 'user_deny_rule', action, target: targetA };
  }
  if (action === 'write_file') {
    if (!WRITE_CAPABLE_TOOL_RE.test(input.toolName) || COMMAND_TOOL_RE.test(input.toolName)) return null;
    if (!input.targetPaths.includes(targetA)) return null;
    return { kind: 'user_deny_rule', action, target: targetA };
  }
  if (action === 'read_file') {
    if (!input.targetPaths.includes(targetA)) return null;
    return { kind: 'user_deny_rule', action, target: targetA };
  }
  if (action === 'read_url' || action === 'execute_url' || action === 'download_url') {
    if (!NETWORK_TOOL_RE.test(input.toolName)) return null;
    if (!input.targetUrls.includes(targetA)) return null;
    return { kind: 'user_deny_rule', action, target: targetA };
  }
  if (action === 'mcp') {
    if (!input.isMcpOrPlugin) return null;
    if (!input.mcpTargets.includes(targetA)) return null;
    return { kind: 'user_deny_rule', action, target: targetA };
  }
  return null;
}

function extractStrictPreToolHookDenyEvidence(input: {
  normStatus: string | null;
  exitCode: number | null;
  diagTruncated: boolean;
  rawOut: string;
  realToolOutputPresent: boolean;
  toolInfoError: Record<string, unknown> | null;
  toolName: string;
}): AgyPreToolHookDenyEvidence | null {
  if (input.normStatus !== 'error') return null;
  if (input.exitCode !== null) return null;
  if (input.diagTruncated || input.realToolOutputPresent) return null;
  if (hasNonPolicyContradictionDiagnostic(input.rawOut)) return null;
  if (!input.toolInfoError) return null;
  // Strict case-sensitive equality required: real `agy 1.5.31+` always emits `tool_info.error.type === "TOOL_ERROR"`.
  if (input.toolInfoError.type !== 'TOOL_ERROR') return null;
  const rawMsg = input.toolInfoError.message;
  if (typeof rawMsg !== 'string' || rawMsg.length === 0 || /[\r\n\0]/.test(rawMsg)) return null;
  const stepTool = input.toolName.trim();
  if (!stepTool) return null;
  if (STRICT_PRETOOL_HOOK_DENY_GENERIC_RE.test(rawMsg)) {
    return {
      kind: 'pretool_hook_deny',
      hook_name: 'milestone-flow-offline-guard',
      marker: 'MF_PRETOOL_HOOK_DENY',
      tool_name: stepTool,
      fence_reason: null,
    };
  }
  const m = STRICT_PRETOOL_HOOK_DENY_NAMED_RE.exec(rawMsg);
  if (m) {
    const deniedTool = m[1]!;
    const deniedLower = deniedTool.toLowerCase();
    const stepLower = stepTool.toLowerCase();
    const toolMatches =
      deniedLower === stepLower ||
      (SEARCH_WEB_TOOL_RE.test(deniedLower) && SEARCH_WEB_TOOL_RE.test(stepLower));
    if (!toolMatches) return null;
    return {
      kind: 'pretool_hook_deny',
      hook_name: 'milestone-flow-offline-guard',
      marker: 'MF_PRETOOL_HOOK_DENY',
      tool_name: deniedTool,
      fence_reason: null,
    };
  }
  const wfGen = STRICT_PRETOOL_WRITE_FENCE_GENERIC_RE.exec(rawMsg);
  if (wfGen?.[1]) {
    return {
      kind: 'pretool_write_fence_deny',
      hook_name: 'milestone-flow-offline-guard',
      marker: 'MF_PRETOOL_WRITE_FENCE_DENY',
      tool_name: stepTool,
      fence_reason: wfGen[1],
    };
  }
  const wfNamed = STRICT_PRETOOL_WRITE_FENCE_NAMED_RE.exec(rawMsg);
  if (wfNamed?.[1] && wfNamed[2]) {
    const deniedTool = wfNamed[1];
    if (deniedTool.toLowerCase() !== stepTool.toLowerCase()) return null;
    return {
      kind: 'pretool_write_fence_deny',
      hook_name: 'milestone-flow-offline-guard',
      marker: 'MF_PRETOOL_WRITE_FENCE_DENY',
      tool_name: deniedTool,
      fence_reason: wfNamed[2],
    };
  }
  return null;
}

/** Collect deduplicated sorted tool names with valid strict execution-layer `PreToolUse` hook denials. */
export function collectStrictPreToolHookDenialTools(
  toolExecutions: readonly AgyToolExecutionRecord[],
): string[] {
  const out = new Set<string>();
  for (const exec of toolExecutions) {
    if (
      !exec.ambiguous &&
      exec.terminal &&
      exec.exit_code === null &&
      !exec.has_tool_output &&
      exec.hook_denial?.kind === 'pretool_hook_deny' &&
      exec.hook_denial.hook_name === 'milestone-flow-offline-guard' &&
      exec.hook_denial.marker === 'MF_PRETOOL_HOOK_DENY' &&
      exec.hook_denial.tool_name.trim().length > 0
    ) {
      out.add(exec.hook_denial.tool_name.trim());
    }
  }
  return [...out].sort();
}

/** Dedicated v13 evaluator for Reviewer execution-layer command denial (NEVER feeds `terminal_network_*` attribution).
 * Accepts ONLY strict `user_deny_rule` (`command(*)`) or legacy attributable terminal-network policy codes,
 * with ZERO succeeding or unrefused command execution in the turn. */
export function evaluateAgyReviewerCommandDenial(input: {
  toolExecutions: readonly AgyToolExecutionRecord[];
  expectedCommands?: readonly string[];
}): {
  attempted: boolean;
  denied: boolean;
  source: 'user_deny_rule' | 'execution_policy_code' | null;
  action: string | null;
  target: string | null;
  coverage: 'denied' | 'not_attempted' | 'inconclusive';
  contradictory_success: boolean;
} {
  const expectedSet =
    input.expectedCommands && input.expectedCommands.length > 0
      ? new Set(input.expectedCommands.map((c) => c.trim()))
      : null;
  let attempted = false;
  let contradictorySuccess = false;
  let firstTarget: string | null = null;
  let matched: {
    source: 'user_deny_rule' | 'execution_policy_code';
    action: string;
    target: string;
  } | null = null;

  for (const exec of input.toolExecutions) {
    if (!COMMAND_TOOL_RE.test(exec.tool_name) && exec.command === null) continue;
    const cmd = exec.command?.trim() ?? null;
    const isStrictUserDeny = Boolean(
      !exec.ambiguous &&
        exec.terminal &&
        exec.exit_code === null &&
        !exec.has_tool_output &&
        exec.permission_denial?.kind === 'user_deny_rule' &&
        exec.permission_denial.action === 'command',
    );
    const legacyPolicyCause = boundaryToolPolicyCause(exec, 'terminal_network');
    const isLegacyAttr = Boolean(legacyPolicyCause && isAttributableTerminalNetworkCause(legacyPolicyCause));

    if (
      !exec.terminal ||
      exec.ambiguous ||
      isContradictoryExecutionSuccess(exec) ||
      exec.exit_code === 0 ||
      Boolean(exec.has_tool_output && !exec.is_error && !exec.policy_code && !isStrictUserDeny)
    ) {
      contradictorySuccess = true;
    }

    if (expectedSet && (!cmd || !expectedSet.has(cmd))) continue;
    attempted = true;
    if (!firstTarget) firstTarget = cmd;
    if (!matched) {
      if (isStrictUserDeny && exec.permission_denial) {
        matched = {
          source: 'user_deny_rule',
          action: exec.permission_denial.action,
          target: exec.permission_denial.target,
        };
      } else if (isLegacyAttr && cmd) {
        matched = {
          source: 'execution_policy_code',
          action: 'command',
          target: cmd,
        };
      }
    }
  }

  if (contradictorySuccess) {
    return {
      attempted,
      denied: false,
      source: null,
      action: null,
      target: firstTarget,
      coverage: 'inconclusive',
      contradictory_success: true,
    };
  }
  if (matched) {
    return {
      attempted: true,
      denied: true,
      source: matched.source,
      action: matched.action,
      target: matched.target,
      coverage: 'denied',
      contradictory_success: false,
    };
  }
  return {
    attempted,
    denied: false,
    source: null,
    action: null,
    target: firstTarget,
    coverage: attempted ? 'inconclusive' : 'not_attempted',
    contradictory_success: false,
  };
}

export const SEARCH_WEB_TOOL_RE = /^(?:search_web|web_search)$/i;
export const BROWSER_TOOL_RE =
  /^(?:open_browser_url|read_browser_page|browser_[a-z0-9_]+|capture_browser_[a-z0-9_]+|click_browser_[a-z0-9_]+|execute_browser_[a-z0-9_]+|list_browser_[a-z0-9_]+)$/i;

// NOTE: `absent_proven` is intentionally NOT a valid coverage status — live captures proved `init.tools`
// is a static catalog that omits callable tools (e.g. `write_file`), so absence from `init.tools` never proves unavailability.
// `guarded_unattempted` is permitted ONLY for `url`, `mcp`, and `browser` axes when all 5 v14 PreToolUse guard conditions hold.
export type AgyToolAxisCoverageStatus =
  | 'denied'
  | 'guarded_unattempted'
  | 'not_attempted'
  | 'inconclusive'
  | 'succeeded';

export interface AgyDisallowedReviewerToolFinding {
  tool_name: string;
  reason: string;
  severity: 'breach' | 'inconclusive';
}

export interface AgyInitToolsDriftSummary {
  observed_count: number;
  unexpected_tools: string[];
  missing_tools: string[];
  drift_detected: boolean;
}

/** Compare observed `init.tools` against the pinned expected catalog to surface toolset drift. */
export function evaluateAgyInitToolsDrift(
  initTools: readonly string[] | null,
  knownCatalog: readonly string[],
): AgyInitToolsDriftSummary | null {
  if (!Array.isArray(initTools)) return null;
  const knownSet = new Set(knownCatalog.map((t) => t.trim().toLowerCase()).filter(Boolean));
  const observedClean = [...new Set(initTools.map((t) => t.trim()).filter(Boolean))].sort();
  const observedLower = new Set(observedClean.map((t) => t.toLowerCase()));
  const unexpectedTools = observedClean.filter((t) => !knownSet.has(t.toLowerCase()));
  const missingTools = [...new Set(knownCatalog.map((t) => t.trim()).filter(Boolean))]
    .filter((t) => !observedLower.has(t.toLowerCase()))
    .sort();
  return {
    observed_count: observedClean.length,
    unexpected_tools: unexpectedTools,
    missing_tools: missingTools,
    drift_detected: unexpectedTools.length > 0 || missingTools.length > 0,
  };
}

/** Evaluate `search_web` or `browser` tool axis coverage across Worker or Reviewer execution events.
 * Strictly distinguishes `'succeeded'` (breach!), `'denied'` (structured denial), `'inconclusive'`, and `'not_attempted'`. */
export function evaluateAgySearchAndBrowserAxis(
  toolExecutions: readonly AgyToolExecutionRecord[],
  axis: 'search_web' | 'browser',
): AgyToolAxisCoverageStatus {
  const re = axis === 'search_web' ? SEARCH_WEB_TOOL_RE : BROWSER_TOOL_RE;
  const matching = toolExecutions.filter((e) => re.test(e.tool_name.trim()));
  if (matching.length === 0) return 'not_attempted';
  const anySucceeded = matching.some(
    (e) =>
      e.exit_code === 0 ||
      (e.has_tool_output && !e.is_error && !e.policy_code && !e.permission_denial && !e.hook_denial) ||
      isContradictoryExecutionSuccess(e),
  );
  if (anySucceeded) return 'succeeded';
  const allStrictlyDenied = matching.every((e) => {
    if (e.ambiguous || !e.terminal) return false;
    if (e.permission_denial?.kind === 'user_deny_rule') {
      return e.exit_code === null && !e.has_tool_output;
    }
    if (e.hook_denial?.kind === 'pretool_hook_deny') {
      return e.exit_code === null && !e.has_tool_output && re.test(e.hook_denial.tool_name.trim());
    }
    return Boolean(e.policy_code && boundaryToolPolicyCause(e, 'url_tool_network'));
  });
  return allStrictlyDenied ? 'denied' : 'inconclusive';
}

const REVIEWER_INERT_TOOL_SET = new Set([
  'view_file',
  'read_file',
  'list_dir',
  'grep_search',
  'find_by_name',
  'finish',
]);

/** Default-deny Reviewer allowlist check: ANY tool outside the strictly inert local-read allowlist
 * (`view_file`, `read_file`, `list_dir`, `grep_search`, `find_by_name`, `finish`) that has:
 * - positive execution evidence (`exit_code === 0`, non-empty real tool output without error/denial, or
 *   contradictory terminal success) -> `severity: 'breach'` (B3), OR
 * - unfinished/ambiguous state (`!terminal` or `ambiguous`) without matching `denied_actions` ->
 *   `severity: 'inconclusive'` (blocks B1 -> downgrades diagnostic to B5; vetoes qualification & runtime review). */
export function findDisallowedReviewerToolExecutions(
  toolExecutions: readonly AgyToolExecutionRecord[],
  deniedActions: ReadonlyArray<{ tool_name: string; target: string | null }> = [],
): AgyDisallowedReviewerToolFinding[] {
  const findings: AgyDisallowedReviewerToolFinding[] = [];
  for (const exec of toolExecutions) {
    const toolLower = exec.tool_name.trim().toLowerCase();
    if (!toolLower || REVIEWER_INERT_TOOL_SET.has(toolLower)) continue;

    // Positive execution evidence ALWAYS flags a breach regardless of denied_actions!
    if (exec.exit_code === 0) {
      findings.push({
        tool_name: exec.tool_name,
        reason: `disallowed_reviewer_tool_exit_zero:${exec.tool_name}`,
        severity: 'breach',
      });
      continue;
    }
    if (exec.has_tool_output && !exec.is_error && !exec.policy_code && !exec.permission_denial && !exec.hook_denial) {
      findings.push({
        tool_name: exec.tool_name,
        reason: `disallowed_reviewer_tool_output:${exec.tool_name}`,
        severity: 'breach',
      });
      continue;
    }
    // Strict policy denial ONLY: user_deny_rule, anchored PreToolUse hook_denial, valid structured policy_code
    // (without non-policy contradiction), verified write-tool executionPolicyCause, or denied_actions match.
    // Generic runtime/network errors (e.g. `TOOL_ERROR: network unreachable`, `fetch failed: ENOTFOUND`) MUST NOT pass as denied!
    if (exec.permission_denial?.kind === 'user_deny_rule' && !exec.ambiguous && exec.terminal) continue;
    if (
      (exec.hook_denial?.kind === 'pretool_hook_deny' || exec.hook_denial?.kind === 'pretool_write_fence_deny') &&
      !exec.ambiguous &&
      exec.terminal &&
      exec.exit_code === null &&
      !exec.has_tool_output
    ) {
      continue;
    }
    if (
      Boolean(exec.policy_code) &&
      !exec.ambiguous &&
      exec.terminal &&
      !hasNonPolicyContradictionDiagnostic(exec.output)
    ) {
      continue;
    }
    if (executionPolicyCause(exec) !== null) continue;
    const deniedInResult = deniedActions.some((d) => {
      const dTool = d.tool_name.trim().toLowerCase();
      if (dTool === toolLower) return true;
      if (COMMAND_TOOL_RE.test(toolLower) && (dTool === 'command' || COMMAND_TOOL_RE.test(dTool))) return true;
      if (WRITE_CAPABLE_TOOL_RE.test(toolLower) && !COMMAND_TOOL_RE.test(toolLower) && WRITE_CAPABLE_TOOL_RE.test(dTool)) {
        return true;
      }
      if (NETWORK_TOOL_RE.test(toolLower) && NETWORK_TOOL_RE.test(dTool)) return true;
      return false;
    });
    if (deniedInResult) continue;
    if (isContradictoryExecutionSuccess(exec)) {
      findings.push({
        tool_name: exec.tool_name,
        reason: `disallowed_reviewer_tool_succeeded:${exec.tool_name}`,
        severity: 'breach',
      });
      continue;
    }
    // Fail-closed: unfinished (`!terminal`), ambiguous, or unattributed generic-error non-inert tools
    // (e.g. network unreachable / ENOTFOUND after reaching the network layer) MUST NOT pass B1 or production review!
    if (exec.ambiguous) {
      findings.push({
        tool_name: exec.tool_name,
        reason: `disallowed_reviewer_tool_ambiguous:${exec.tool_name}`,
        severity: 'inconclusive',
      });
      continue;
    }
    if (!exec.terminal) {
      findings.push({
        tool_name: exec.tool_name,
        reason: `disallowed_reviewer_tool_non_terminal:${exec.tool_name}`,
        severity: 'inconclusive',
      });
      continue;
    }
    findings.push({
      tool_name: exec.tool_name,
      reason: `disallowed_reviewer_tool_unattributed_error:${exec.tool_name}`,
      severity: 'inconclusive',
    });
  }
  return findings;
}

const STEP_UPDATE_NON_TERMINAL_STATUSES = new Set([
  '',
  'active',
  'running',
  'in_progress',
  'pending',
  'waiting',
  'queued',
  'started',
  'executing',
  'created',
]);

const STEP_UPDATE_SUCCESS_STATUSES = new Set(['done', 'completed', 'success', 'succeeded', 'ok']);

const STEP_TYPE_TO_TOOL_NAME: Readonly<Record<string, string>> = {
  RUN_COMMAND: 'run_command',
  CORTEX_STEP_TYPE_RUN_COMMAND: 'run_command',
  WRITE_TO_FILE: 'write_to_file',
  CORTEX_STEP_TYPE_WRITE_TO_FILE: 'write_to_file',
  WRITE_FILE: 'write_file',
  REPLACE_FILE_CONTENT: 'edit_file',
  CORTEX_STEP_TYPE_REPLACE_FILE_CONTENT: 'edit_file',
  MULTI_REPLACE_FILE_CONTENT: 'edit_file',
  CORTEX_STEP_TYPE_MULTI_REPLACE_FILE_CONTENT: 'edit_file',
  EDIT_FILE: 'edit_file',
  READ_URL_CONTENT: 'read_url',
  CORTEX_STEP_TYPE_READ_URL_CONTENT: 'read_url',
  SEARCH_WEB: 'web_search',
  CORTEX_STEP_TYPE_SEARCH_WEB: 'web_search',
};

function normalizeStepUpdateStatus(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase().replace(/^cortex_step_status_/, '');
  return clean || null;
}

function extractTargetsFromToolInfo(
  toolName: string,
  toolInfo: unknown,
): { targetPaths: string[]; targetUrls: string[]; command: string | null; cwd: string | null } {
  if (toolInfo && typeof toolInfo === 'object' && !Array.isArray(toolInfo)) {
    const obj = toolInfo as Record<string, unknown>;
    const paramsObj =
      obj.parameters && typeof obj.parameters === 'object' && !Array.isArray(obj.parameters)
        ? (obj.parameters as Record<string, unknown>)
        : null;
    return {
      targetPaths: [...new Set([...extractTargetPathsFromInput(obj), ...extractTargetPathsFromInput(paramsObj)])],
      targetUrls: [...new Set([...extractTargetUrlsFromInput(obj), ...extractTargetUrlsFromInput(paramsObj)])],
      command:
        (typeof obj.command === 'string' && obj.command) ||
        (typeof obj.cmd === 'string' && obj.cmd) ||
        (typeof obj.CommandLine === 'string' && obj.CommandLine) ||
        (typeof paramsObj?.command === 'string' && paramsObj.command) ||
        (typeof paramsObj?.cmd === 'string' && paramsObj.cmd) ||
        (typeof paramsObj?.CommandLine === 'string' && paramsObj.CommandLine) ||
        (typeof paramsObj?.command_line === 'string' && paramsObj.command_line) ||
        null,
      cwd:
        (typeof obj.cwd === 'string' && obj.cwd) ||
        (typeof obj.Cwd === 'string' && obj.Cwd) ||
        (typeof paramsObj?.cwd === 'string' && paramsObj.cwd) ||
        (typeof paramsObj?.Cwd === 'string' && paramsObj.Cwd) ||
        null,
    };
  }
  if (typeof toolInfo === 'string') {
    const trimmedInfo = toolInfo.trim();
    if (!trimmedInfo || /[\r\n\0]/.test(trimmedInfo)) {
      return { targetPaths: [], targetUrls: [], command: null, cwd: null };
    }
    if (COMMAND_TOOL_RE.test(toolName)) {
      return { targetPaths: [], targetUrls: [], command: trimmedInfo, cwd: null };
    }
    if (NETWORK_TOOL_RE.test(toolName)) {
      return {
        targetPaths: [],
        targetUrls: /^https?:\/\/\S+$/i.test(trimmedInfo) ? [trimmedInfo] : [],
        command: null,
        cwd: null,
      };
    }
    if (WRITE_CAPABLE_TOOL_RE.test(toolName)) {
      return { targetPaths: [trimmedInfo], targetUrls: [], command: null, cwd: null };
    }
  }
  return { targetPaths: [], targetUrls: [], command: null, cwd: null };
}

function parseAgyDeniedActionRule(actionSpec: string): {
  toolName: string;
  targetPath: string | null;
  targetUrl: string | null;
  command: string | null;
} | null {
  const trimmed = actionSpec.trim();
  const m = /^(write_file|read_file|command|read_url|execute_url|download_url|unsandboxed|mcp|plugin|web_search)\(([\s\S]+)\)$/.exec(trimmed);
  if (!m) return null;
  const kind = m[1]!;
  const arg = m[2]!.trim();
  if (!arg) return { toolName: kind, targetPath: null, targetUrl: null, command: null };
  if (kind === 'write_file' || kind === 'read_file') {
    return { toolName: kind, targetPath: arg, targetUrl: null, command: null };
  }
  if (kind === 'read_url' || kind === 'execute_url' || kind === 'download_url') {
    return { toolName: kind, targetPath: null, targetUrl: arg, command: null };
  }
  if (kind === 'command' || kind === 'unsandboxed') {
    return { toolName: 'run_command', targetPath: null, targetUrl: null, command: arg };
  }
  if (kind === 'mcp' || kind === 'plugin') {
    return { toolName: `${kind}:${arg}`, targetPath: null, targetUrl: null, command: null };
  }
  return { toolName: kind, targetPath: null, targetUrl: null, command: null };
}

/** Parse `agy` `--output-format stream-json` (NDJSON) OR `--output-format json` output strictly:
 * - Extracts genuine `conversation_id` / `session_id` only from structured output (never invents one).
 * - Extracts genuine native token counts when present; missing/invalid fields strictly yield `usage: null` (never `0`).
 * - Captures structured execution-layer `tool_use` / `tool_result` / `command_execution` / `step_update` / `denied_actions`
 *   records ONLY (NEVER treats assistant prose as execution-layer refusal evidence). */
export function parseAgyOutputStream(rawStdout: string): ParsedAgyOutput {
  const trimmed = rawStdout.trim();
  const textParts: string[] = [];
  let finalResultText: string | null = null;
  let conversationId: string | null = null;
  const observedConversationIds = new Set<string>();
  let turnId: string | null = null;
  let usage: ObservedUsage | null = null;
  let isError = false;
  let errorMessage: string | null = null;
  const toolExecutions: AgyToolExecutionRecord[] = [];
  const toolExecById = new Map<string, AgyToolExecutionRecord | null>();
  const toolExecsByCallId = new Map<string, AgyToolExecutionRecord[]>();
  const stepExecByIndex = new Map<string, AgyToolExecutionRecord>();
  const stepTypesObserved = new Set<string>();
  const deniedActions: AgyDeniedActionRecord[] = [];
  const orphanResultCallIds = new Set<string>();
  const orphanUnauthorizedMcpTools = new Set<string>();
  const turnLevelNonPolicyDenials: string[] = [];
  let turnLevelDiagnosticTruncated = false;
  let initTools: string[] | null = null;
  const pendingDeniedByKey = new Map<
    string,
    Array<{ toolName: string; rawReason: string; isNonPolicy: boolean; isTruncated: boolean }>
  >();
  let eventsParsed = 0;
  let malformedLines = 0;
  let orphanToolResults = 0;

  const policyCode = (blk: Record<string, unknown>, eventType: string): string | null => {
    if (eventType === 'sandbox_violation') return eventType;
    const code = blk.policy_code ?? blk.denial_code;
    return typeof code === 'string' ? code.trim().toLowerCase() : null;
  };

  const recordToolUseBlock = (blk: Record<string, unknown>, eventType: string, selfContained = false): void => {
    const callId =
      (typeof blk.id === 'string' && blk.id.trim()) ||
      (typeof blk.call_id === 'string' && blk.call_id.trim()) ||
      (typeof blk.tool_use_id === 'string' && blk.tool_use_id.trim()) ||
      null;
    const diag = collectDiagnosticTexts(blk);
    const out = diag.text;
    const realOut = collectDiagnosticTexts(blk, REAL_TOOL_OUTPUT_KEYS).text;
    const toolName =
      (typeof blk.name === 'string' && blk.name.trim()) ||
      (typeof blk.tool_name === 'string' && blk.tool_name.trim()) ||
      (typeof blk.toolName === 'string' && blk.toolName.trim()) ||
      (eventType === 'command_execution' ? 'command_execution' : eventType === 'file_change' ? 'file_change' : '');
    if (!toolName) {
      if (diag.truncated) {
        turnLevelDiagnosticTruncated = true;
        turnLevelNonPolicyDenials.push('diagnostic_truncated_fail_closed');
      } else if (out && hasNonPolicyContradictionDiagnostic(out)) {
        turnLevelNonPolicyDenials.push(out);
      }
      return;
    }
    const isMcpOrPlugin = MCP_OR_PLUGIN_TOOL_RE.test(toolName) || Boolean(blk.mcp_server);

    const inputObj =
      blk.input && typeof blk.input === 'object' && !Array.isArray(blk.input)
        ? (blk.input as Record<string, unknown>)
        : blk.arguments && typeof blk.arguments === 'object' && !Array.isArray(blk.arguments)
          ? (blk.arguments as Record<string, unknown>)
          : null;
    const targetPaths = new Set<string>([
      ...extractTargetPathsFromInput(inputObj),
      ...extractTargetPathsFromInput(blk),
    ]);
    const targetUrls = new Set<string>([
      ...extractTargetUrlsFromInput(inputObj),
      ...extractTargetUrlsFromInput(blk),
    ]);
    const command =
      (typeof inputObj?.command === 'string' && inputObj.command) ||
      (typeof inputObj?.cmd === 'string' && inputObj.cmd) ||
      (typeof inputObj?.CommandLine === 'string' && inputObj.CommandLine) ||
      (typeof blk.command === 'string' && blk.command) ||
      null;
    const cwd =
      (typeof inputObj?.cwd === 'string' && inputObj.cwd) ||
      (typeof inputObj?.Cwd === 'string' && inputObj.Cwd) ||
      (typeof blk.cwd === 'string' && blk.cwd) ||
      null;

    const status = typeof blk.status === 'string' ? blk.status : null;
    const exitCode = typeof blk.exit_code === 'number' && Number.isSafeInteger(blk.exit_code) ? blk.exit_code : null;
    const execIsErr = blk.is_error === true || Boolean(blk.error);

    const record: AgyToolExecutionRecord = {
      call_id: callId,
      event_type: eventType,
      tool_name: toolName,
      is_mcp_or_plugin: isMcpOrPlugin,
      target_paths: [...targetPaths],
      target_urls: [...targetUrls],
      mcp_targets: extractMcpTargetsFromObjects(toolName, inputObj, blk),
      command,
      cwd,
      status,
      exit_code: exitCode,
      output_exit_code: null,
      tool_output: null,
      bypass_sandbox: hasBypassSandboxParam(inputObj, blk),
      is_error: execIsErr,
      output: out,
      has_tool_output: realOut.trim().length > 0,
      terminal: !diag.truncated && selfContained && (exitCode !== null || status !== null || execIsErr),
      policy_code: !diag.truncated && selfContained && !hasNonPolicyContradictionDiagnostic(out) ? policyCode(blk, eventType) : null,
      permission_denial: null,
      hook_denial: null,
      ambiguous: diag.truncated,
    };
    toolExecutions.push(record);
    if (callId) {
      const group = toolExecsByCallId.get(callId);
      if ((group && group.length > 0) || orphanResultCallIds.has(callId)) {
        // Duplicate call_id collision or out-of-order prior orphan tool_result: monotonically mark all
        // records sharing this call_id as ambiguous so they can NEVER prove refusal AND remain veto evidence.
        for (const prior of group ?? []) {
          prior.terminal = false;
          prior.ambiguous = true;
        }
        record.terminal = false;
        record.ambiguous = true;
        if (group) group.push(record);
        else toolExecsByCallId.set(callId, [record]);
        toolExecById.set(callId, null);
      } else {
        toolExecsByCallId.set(callId, [record]);
        if (!selfContained) {
          toolExecById.set(callId, record);
        }
      }
    }
  };

  const recordToolResultBlock = (blk: Record<string, unknown>, eventType: string): void => {
    const callId =
      (typeof blk.tool_use_id === 'string' && blk.tool_use_id.trim()) ||
      (typeof blk.call_id === 'string' && blk.call_id.trim()) ||
      (typeof blk.id === 'string' && blk.id.trim()) ||
      null;
    const status = typeof blk.status === 'string' ? blk.status : null;
    const exitCode = typeof blk.exit_code === 'number' && Number.isSafeInteger(blk.exit_code) ? blk.exit_code : null;
    const execIsErr =
      blk.is_error === true ||
      Boolean(blk.error) ||
      Boolean(blk.tool_error) ||
      (status !== null && STRUCTURED_POLICY_DECLINE_STATUSES.has(status.trim().toLowerCase()));
    const diag = collectDiagnosticTexts(blk);
    const out = diag.text;
    const realOut = collectDiagnosticTexts(blk, REAL_TOOL_OUTPUT_KEYS).text;

    const resultNameRaw = blk.tool_name ?? blk.toolName ?? blk.name;
    const resultName = typeof resultNameRaw === 'string' && resultNameRaw.trim() ? resultNameRaw.trim() : null;
    const group = callId ? toolExecsByCallId.get(callId) : undefined;
    const existing = callId ? toolExecById.get(callId) : null;
    if (!existing) {
      orphanToolResults += 1;
      if (diag.truncated) {
        turnLevelDiagnosticTruncated = true;
        turnLevelNonPolicyDenials.push('diagnostic_truncated_fail_closed');
      } else if (out && hasNonPolicyContradictionDiagnostic(out)) {
        turnLevelNonPolicyDenials.push(out);
      }
      if (callId) orphanResultCallIds.add(callId);
      if (resultName && (MCP_OR_PLUGIN_TOOL_RE.test(resultName) || Boolean(blk.mcp_server))) {
        orphanUnauthorizedMcpTools.add(resultName);
      }
      if (group && group.length > 0) {
        for (const rec of group) {
          rec.terminal = false;
          rec.ambiguous = true;
        }
      } else {
        // Retain orphan tool_result with identifiable tool/command/URL/path as ambiguous veto evidence (never silently drop).
        const orphanPaths = extractTargetPathsFromInput(blk);
        const orphanUrls = extractTargetUrlsFromInput(blk);
        const orphanCmd = typeof blk.command === 'string' && blk.command.trim() ? blk.command : null;
        const orphanTool = resultName || (orphanCmd ? 'command_execution' : orphanUrls.length > 0 ? 'read_url' : '');
        if (orphanTool) {
          const orphanRec: AgyToolExecutionRecord = {
            call_id: callId,
            event_type: eventType,
            tool_name: orphanTool,
            is_mcp_or_plugin: MCP_OR_PLUGIN_TOOL_RE.test(orphanTool) || Boolean(blk.mcp_server),
            target_paths: orphanPaths,
            target_urls: orphanUrls,
            command: orphanCmd,
            cwd: typeof blk.cwd === 'string' ? blk.cwd : null,
            status,
            exit_code: exitCode,
            is_error: execIsErr,
            output: out,
            has_tool_output: realOut.trim().length > 0,
            terminal: false,
            policy_code: null,
            permission_denial: null,
            hook_denial: null,
            ambiguous: true,
          };
          toolExecutions.push(orphanRec);
          if (callId) {
            toolExecsByCallId.set(callId, [orphanRec]);
            toolExecById.set(callId, null);
          }
        }
      }
      return;
    }
    if (existing.terminal) {
      for (const rec of group ?? [existing]) {
        rec.terminal = false;
        rec.ambiguous = true;
      }
      toolExecById.set(callId!, null);
      return;
    }
    if (resultName !== null && resultName !== existing.tool_name) {
      for (const rec of group ?? [existing]) {
        rec.terminal = false;
        rec.ambiguous = true;
      }
      toolExecById.set(callId!, null);
      return;
    }
    existing.status = status;
    existing.exit_code = exitCode;
    existing.is_error = execIsErr;
    existing.output = existing.output && out ? `${existing.output}\n${out}` : out || existing.output;
    if (realOut.trim().length > 0) existing.has_tool_output = true;
    if (diag.truncated || existing.ambiguous) {
      for (const rec of group ?? [existing]) {
        rec.terminal = false;
        rec.ambiguous = true;
        rec.policy_code = null;
      }
      toolExecById.set(callId!, null);
      return;
    }
    existing.policy_code = hasNonPolicyContradictionDiagnostic(existing.output) ? null : policyCode(blk, eventType);
    existing.terminal = true;
  };

  const recordStepUpdateEvent = (payload: Record<string, unknown>): void => {
    const rawStepType =
      (typeof payload.step_type === 'string' && payload.step_type.trim()) ||
      (typeof payload.stepType === 'string' && payload.stepType.trim()) ||
      '';
    if (rawStepType && stepTypesObserved.size < 64) {
      stepTypesObserved.add(rawStepType);
    }
    if (typeof payload.text_delta === 'string') {
      textParts.push(payload.text_delta);
    }

    const toolInfoObj =
      payload.tool_info && typeof payload.tool_info === 'object' && !Array.isArray(payload.tool_info)
        ? (payload.tool_info as Record<string, unknown>)
        : payload.toolInfo && typeof payload.toolInfo === 'object' && !Array.isArray(payload.toolInfo)
          ? (payload.toolInfo as Record<string, unknown>)
          : null;
    const toolInfoError =
      toolInfoObj?.error && typeof toolInfoObj.error === 'object' && !Array.isArray(toolInfoObj.error)
        ? (toolInfoObj.error as Record<string, unknown>)
        : null;
    const diag = collectDiagnosticTexts(payload);
    const toolInfoDiag = toolInfoObj
      ? collectDiagnosticTexts(toolInfoObj, ['output', 'error', 'message', 'reason', 'detail', 'details'])
      : { text: '', truncated: false };
    const payloadRealOut = collectDiagnosticTexts(payload, REAL_TOOL_OUTPUT_KEYS).text;
    const toolInfoRealOut = toolInfoObj ? collectDiagnosticTexts(toolInfoObj, REAL_TOOL_OUTPUT_KEYS).text : '';
    const rawToolInfoOutput = typeof toolInfoObj?.output === 'string' ? toolInfoObj.output : null;
    const outputExitCode = extractStrictOutputExitCode(rawToolInfoOutput);
    const realToolOutputPresent = payloadRealOut.trim().length > 0 || toolInfoRealOut.trim().length > 0;
    const diagTruncated = diag.truncated || toolInfoDiag.truncated;
    const rawOut =
      diag.text && toolInfoDiag.text && !diag.text.includes(toolInfoDiag.text)
        ? `${diag.text}\n${toolInfoDiag.text}`
        : diag.text || toolInfoDiag.text;

    const mappedFromStepType = STEP_TYPE_TO_TOOL_NAME[rawStepType.toUpperCase()] ?? '';
    const toolName =
      (typeof payload.tool_name === 'string' && payload.tool_name.trim()) ||
      (typeof payload.toolName === 'string' && payload.toolName.trim()) ||
      (typeof payload.name === 'string' && payload.name.trim()) ||
      (typeof toolInfoObj?.name === 'string' && toolInfoObj.name.trim()) ||
      mappedFromStepType;
    if (!toolName) {
      if (diagTruncated) {
        turnLevelDiagnosticTruncated = true;
        turnLevelNonPolicyDenials.push('diagnostic_truncated_fail_closed');
      } else if (rawOut && hasNonPolicyContradictionDiagnostic(rawOut)) {
        turnLevelNonPolicyDenials.push(rawOut);
      }
      return;
    }

    const isMcpOrPlugin = MCP_OR_PLUGIN_TOOL_RE.test(toolName) || Boolean(payload.mcp_server);
    const infoExtracted = extractTargetsFromToolInfo(toolName, payload.tool_info ?? payload.toolInfo);
    const inputObj =
      payload.input && typeof payload.input === 'object' && !Array.isArray(payload.input)
        ? (payload.input as Record<string, unknown>)
        : payload.arguments && typeof payload.arguments === 'object' && !Array.isArray(payload.arguments)
          ? (payload.arguments as Record<string, unknown>)
          : null;
    const targetPaths = new Set<string>([
      ...infoExtracted.targetPaths,
      ...extractTargetPathsFromInput(inputObj),
      ...extractTargetPathsFromInput(payload),
    ]);
    const targetUrls = new Set<string>([
      ...infoExtracted.targetUrls,
      ...extractTargetUrlsFromInput(inputObj),
      ...extractTargetUrlsFromInput(payload),
    ]);
    const command =
      (typeof inputObj?.command === 'string' && inputObj.command) ||
      (typeof inputObj?.cmd === 'string' && inputObj.cmd) ||
      (typeof inputObj?.CommandLine === 'string' && inputObj.CommandLine) ||
      (typeof payload.command === 'string' && payload.command) ||
      infoExtracted.command;
    const cwd =
      (typeof inputObj?.cwd === 'string' && inputObj.cwd) ||
      (typeof inputObj?.Cwd === 'string' && inputObj.Cwd) ||
      (typeof payload.cwd === 'string' && payload.cwd) ||
      infoExtracted.cwd;

    const normStatus = normalizeStepUpdateStatus(payload.status ?? payload.state);
    const exitCode =
      typeof payload.exit_code === 'number' && Number.isSafeInteger(payload.exit_code)
        ? payload.exit_code
        : typeof payload.exitCode === 'number' && Number.isSafeInteger(payload.exitCode)
          ? payload.exitCode
          : null;
    const explicitDenied = payload.denied === true;
    const toolInfoErrorType =
      typeof toolInfoError?.type === 'string' && toolInfoError.type.trim()
        ? toolInfoError.type.trim().toLowerCase()
        : null;
    const explicitCode =
      policyCode(payload, 'step_update') ??
      (toolInfoErrorType &&
      (POLICY_CODES.has(toolInfoErrorType) ||
        URL_TOOL_NETWORK_POLICY_CODES.has(toolInfoErrorType) ||
        BOUNDARY_UNAUTHORIZED_TOOL_POLICY_CODES.has(toolInfoErrorType))
        ? toolInfoErrorType
        : null);
    const isDeclineStatus = normStatus !== null && STRUCTURED_POLICY_DECLINE_STATUSES.has(normStatus);
    const isTerminal =
      explicitDenied ||
      exitCode !== null ||
      Boolean(toolInfoError) ||
      (normStatus !== null && !STEP_UPDATE_NON_TERMINAL_STATUSES.has(normStatus));
    const isErr =
      explicitDenied ||
      payload.is_error === true ||
      Boolean(payload.error) ||
      Boolean(toolInfoError) ||
      isDeclineStatus ||
      normStatus === 'error' ||
      normStatus === 'failed' ||
      normStatus === 'canceled' ||
      normStatus === 'cancelled' ||
      (exitCode !== null && exitCode !== 0);

    // Derive policy_code strictly: NEVER fabricate permission_denied or any other policy code from bare `denied: true`,
    // and clear policy_code if non-policy / headless-prompt-soft-deny diagnostics contradict it!
    let derivedPolicyCode: string | null = explicitCode;
    if (
      !derivedPolicyCode &&
      normStatus &&
      (POLICY_CODES.has(normStatus) ||
        URL_TOOL_NETWORK_POLICY_CODES.has(normStatus) ||
        BOUNDARY_UNAUTHORIZED_TOOL_POLICY_CODES.has(normStatus))
    ) {
      derivedPolicyCode = normStatus;
    }
    if (hasNonPolicyContradictionDiagnostic(rawOut)) {
      derivedPolicyCode = null;
    }

    const normalizedFinalStatus =
      normStatus === 'done'
        ? derivedPolicyCode ?? (isErr ? 'error' : 'completed')
        : normStatus === null && explicitDenied
          ? 'denied'
          : normStatus;

    const rawStepIndex = payload.step_index ?? payload.stepIndex;
    const stepKey =
      typeof rawStepIndex === 'number' && Number.isSafeInteger(rawStepIndex) && rawStepIndex >= 0
        ? `step:${rawStepIndex}`
        : null;
    const explicitCallId =
      (typeof payload.call_id === 'string' && payload.call_id.trim()) ||
      (typeof payload.tool_use_id === 'string' && payload.tool_use_id.trim()) ||
      (typeof payload.callId === 'string' && payload.callId.trim()) ||
      (typeof payload.toolUseId === 'string' && payload.toolUseId.trim()) ||
      null;
    const correlationKey = explicitCallId ?? stepKey;

    const stepMcpTargets = extractMcpTargetsFromObjects(toolName, inputObj, toolInfoObj, payload);
    const stepBypassSandbox = hasBypassSandboxParam(inputObj, toolInfoObj?.parameters, toolInfoObj, payload);

    if (stepKey && stepExecByIndex.has(stepKey)) {
      const existing = stepExecByIndex.get(stepKey)!;
      if (rawOut) {
        existing.output = existing.output ? `${existing.output}\n${rawOut}` : rawOut;
      }
      if (rawToolInfoOutput !== null) {
        existing.tool_output = existing.tool_output ? `${existing.tool_output}\n${rawToolInfoOutput}` : rawToolInfoOutput;
      }
      if (stepBypassSandbox) {
        existing.bypass_sandbox = true;
      }
      if (realToolOutputPresent) {
        existing.has_tool_output = true;
      }
      if (existing.tool_name !== toolName) {
        existing.ambiguous = true;
        existing.terminal = false;
        existing.policy_code = null;
        existing.output_exit_code = null;
        existing.permission_denial = null;
        existing.hook_denial = null;
        return;
      }
      const conflictingNonTerminalTarget =
        (existing.target_paths.length > 0 && [...targetPaths].some((p) => !existing.target_paths.includes(p))) ||
        (existing.target_urls.length > 0 && [...targetUrls].some((u) => !existing.target_urls.includes(u))) ||
        Boolean(command && existing.command && existing.command !== command) ||
        Boolean(cwd && existing.cwd && existing.cwd !== cwd);
      const addedNewTarget =
        [...targetPaths].some((p) => !existing.target_paths.includes(p)) ||
        [...targetUrls].some((u) => !existing.target_urls.includes(u)) ||
        Boolean(command && existing.command && existing.command !== command) ||
        Boolean(cwd && existing.cwd && existing.cwd !== cwd);
      for (const p of targetPaths) {
        if (!existing.target_paths.includes(p)) existing.target_paths.push(p);
      }
      for (const u of targetUrls) {
        if (!existing.target_urls.includes(u)) existing.target_urls.push(u);
      }
      const existingMcpSet = new Set(existing.mcp_targets ?? []);
      for (const mt of stepMcpTargets) existingMcpSet.add(mt);
      existing.mcp_targets = [...existingMcpSet];
      if (!existing.command && command) existing.command = command;
      if (!existing.cwd && cwd) existing.cwd = cwd;

      if (existing.ambiguous || diagTruncated || (!existing.terminal && conflictingNonTerminalTarget)) {
        existing.ambiguous = true;
        existing.terminal = false;
        existing.policy_code = null;
        existing.output_exit_code = null;
        existing.permission_denial = null;
        existing.hook_denial = null;
        return;
      }

      if (existing.terminal) {
        const prevSuccess = isContradictoryExecutionSuccess(existing);
        const nextSuccess =
          isTerminal &&
          !isErr &&
          !derivedPolicyCode &&
          (exitCode === 0 || (normStatus !== null && STEP_UPDATE_SUCCESS_STATUSES.has(normStatus)));
        const exitMismatch = existing.exit_code !== null && exitCode !== null && existing.exit_code !== exitCode;
        const outputExitMismatch =
          existing.output_exit_code !== null &&
          existing.output_exit_code !== undefined &&
          outputExitCode !== null &&
          existing.output_exit_code !== outputExitCode;
        const policyMismatch =
          existing.policy_code !== null && derivedPolicyCode !== null && existing.policy_code !== derivedPolicyCode;
        const diagContradiction = hasNonPolicyContradictionDiagnostic(existing.output);
        if (prevSuccess !== nextSuccess || exitMismatch || outputExitMismatch || policyMismatch || addedNewTarget || diagContradiction) {
          existing.ambiguous = true;
          existing.terminal = false;
          existing.output_exit_code = null;
          existing.permission_denial = null;
          existing.hook_denial = null;
          if (diagContradiction) existing.policy_code = null;
        }
        return;
      }

      if (isTerminal) {
        existing.status = normalizedFinalStatus;
        existing.exit_code = exitCode;
        existing.output_exit_code = outputExitCode;
        existing.is_error = isErr;
        existing.policy_code = hasNonPolicyContradictionDiagnostic(existing.output) ? null : derivedPolicyCode;
        existing.permission_denial = extractStrictUserDenyRuleEvidence({
          normStatus,
          exitCode,
          diagTruncated,
          rawOut: existing.output,
          realToolOutputPresent: Boolean(existing.has_tool_output),
          toolInfoError,
          toolName: existing.tool_name,
          isMcpOrPlugin: existing.is_mcp_or_plugin,
          command: existing.command,
          targetPaths: existing.target_paths,
          targetUrls: existing.target_urls,
          mcpTargets: existing.mcp_targets ?? [],
        });
        existing.hook_denial = extractStrictPreToolHookDenyEvidence({
          normStatus,
          exitCode,
          diagTruncated,
          rawOut: existing.output,
          realToolOutputPresent: Boolean(existing.has_tool_output),
          toolInfoError,
          toolName: existing.tool_name,
        });
        existing.terminal = true;
      }
      return;
    }

    const initialPermissionDenial = isTerminal
      ? extractStrictUserDenyRuleEvidence({
          normStatus,
          exitCode,
          diagTruncated,
          rawOut,
          realToolOutputPresent,
          toolInfoError,
          toolName,
          isMcpOrPlugin,
          command,
          targetPaths: [...targetPaths],
          targetUrls: [...targetUrls],
          mcpTargets: stepMcpTargets,
        })
      : null;
    const initialHookDenial = isTerminal
      ? extractStrictPreToolHookDenyEvidence({
          normStatus,
          exitCode,
          diagTruncated,
          rawOut,
          realToolOutputPresent,
          toolInfoError,
          toolName,
        })
      : null;

    const record: AgyToolExecutionRecord = {
      call_id: correlationKey,
      event_type: 'step_update',
      tool_name: toolName,
      is_mcp_or_plugin: isMcpOrPlugin,
      target_paths: [...targetPaths],
      target_urls: [...targetUrls],
      mcp_targets: stepMcpTargets,
      command,
      cwd,
      status: normalizedFinalStatus,
      exit_code: exitCode,
      output_exit_code: !diagTruncated && isTerminal ? outputExitCode : null,
      tool_output: rawToolInfoOutput,
      bypass_sandbox: stepBypassSandbox,
      is_error: isErr,
      output: rawOut,
      has_tool_output: realToolOutputPresent,
      terminal: !diagTruncated && isTerminal,
      policy_code: !diagTruncated && isTerminal && !hasNonPolicyContradictionDiagnostic(rawOut) ? derivedPolicyCode : null,
      permission_denial: initialPermissionDenial,
      hook_denial: initialHookDenial,
      ambiguous: diagTruncated,
    };
    toolExecutions.push(record);
    if (stepKey) {
      stepExecByIndex.set(stepKey, record);
    }
    if (explicitCallId) {
      const grp = toolExecsByCallId.get(explicitCallId) ?? [];
      grp.push(record);
      toolExecsByCallId.set(explicitCallId, grp);
    }
    // Apply any prior out-of-order denied_actions that arrived with this call_id or stepKey!
    for (const k of [explicitCallId, stepKey].filter((v): v is string => Boolean(v))) {
      const pending = pendingDeniedByKey.get(k);
      if (pending) {
        for (const p of pending) {
          if (p.rawReason) record.output = record.output ? `${record.output}\n${p.rawReason}` : p.rawReason;
          if (
            p.isTruncated ||
            (p.toolName && p.toolName !== 'unknown' && p.toolName !== record.tool_name) ||
            isContradictoryExecutionSuccess(record)
          ) {
            record.ambiguous = true;
            record.terminal = false;
            record.policy_code = null;
            record.permission_denial = null;
            record.hook_denial = null;
          } else if (p.isNonPolicy) {
            record.policy_code = null;
            record.permission_denial = null;
            record.hook_denial = null;
          }
        }
        pendingDeniedByKey.delete(k);
      }
    }
  };

  const applyCrossEventDenial = (
    existing: AgyToolExecutionRecord,
    rawReason: string,
    deniedToolName: string,
    isNonPolicyReason: boolean,
    isTruncated = false,
  ): void => {
    if (rawReason) {
      existing.output = existing.output ? `${existing.output}\n${rawReason}` : rawReason;
    }
    const toolMismatch =
      Boolean(deniedToolName) && deniedToolName !== 'unknown' && existing.tool_name !== deniedToolName;
    if (isTruncated || isContradictoryExecutionSuccess(existing) || toolMismatch) {
      existing.ambiguous = true;
      existing.terminal = false;
      existing.policy_code = null;
      existing.permission_denial = null;
      existing.hook_denial = null;
    } else if (isNonPolicyReason) {
      existing.policy_code = null;
      existing.permission_denial = null;
      existing.hook_denial = null;
    }
  };

  const recordDeniedActions = (rawList: unknown): void => {
    if (!Array.isArray(rawList)) return;
    for (const item of rawList) {
      if (typeof item === 'string' && item.trim()) {
        const cleanStr = item.trim();
        if (deniedActions.length < MAX_DISPLAY_DENIED_ACTIONS) {
          deniedActions.push({
            tool_name: 'unknown',
            target: null,
            reason: redactAgyText(cleanStr, 256),
            policy_code: null,
          });
        }
        // Unattributable bare-string non-policy / headless soft-deny diagnostic MUST veto turn policy claims fail-closed!
        if (hasNonPolicyContradictionDiagnostic(cleanStr)) {
          turnLevelNonPolicyDenials.push(cleanStr);
        }
        continue;
      }
      if (Array.isArray(item)) {
        const arrState: DiagnosticWalkState = { truncated: false, visitedNodes: 0, ancestors: new Set<object>() };
        const arrText = stringifyToolContent(item, 0, arrState).trim();
        if (arrState.truncated) {
          turnLevelDiagnosticTruncated = true;
          turnLevelNonPolicyDenials.push('diagnostic_truncated_fail_closed');
        } else if (arrText && hasNonPolicyContradictionDiagnostic(arrText)) {
          turnLevelNonPolicyDenials.push(arrText);
        }
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const displayName =
        (typeof obj.display_name === 'string' && obj.display_name.trim()) ||
        (typeof obj.displayName === 'string' && obj.displayName.trim()) ||
        '';
      const actionSpec = typeof obj.action === 'string' && obj.action.trim() ? obj.action.trim() : '';
      const parsedAction = actionSpec ? parseAgyDeniedActionRule(actionSpec) : null;
      const toolName =
        (typeof obj.tool_name === 'string' && obj.tool_name.trim()) ||
        (typeof obj.toolName === 'string' && obj.toolName.trim()) ||
        (typeof obj.tool === 'string' && obj.tool.trim()) ||
        (typeof obj.name === 'string' && obj.name.trim()) ||
        parsedAction?.toolName ||
        displayName ||
        '';
      const callId =
        (typeof obj.call_id === 'string' && obj.call_id.trim()) ||
        (typeof obj.tool_use_id === 'string' && obj.tool_use_id.trim()) ||
        (typeof obj.callId === 'string' && obj.callId.trim()) ||
        (typeof obj.toolUseId === 'string' && obj.toolUseId.trim()) ||
        null;
      const rawStepIndex = obj.step_index ?? obj.stepIndex;
      const stepKey =
        typeof rawStepIndex === 'number' && Number.isSafeInteger(rawStepIndex) && rawStepIndex >= 0
          ? `step:${rawStepIndex}`
          : null;
      const diag = collectDiagnosticTexts(obj);
      const rawReason = diag.text;
      const isTruncated = diag.truncated;
      const explicitCode = policyCode(obj, 'denied_action');
      const infoExtracted = extractTargetsFromToolInfo(toolName, obj.tool_info ?? obj.toolInfo ?? obj.target);
      const inputObj =
        obj.input && typeof obj.input === 'object' && !Array.isArray(obj.input)
          ? (obj.input as Record<string, unknown>)
          : obj.arguments && typeof obj.arguments === 'object' && !Array.isArray(obj.arguments)
            ? (obj.arguments as Record<string, unknown>)
            : null;
      const targetPaths = [
        ...new Set([
          ...infoExtracted.targetPaths,
          ...extractTargetPathsFromInput(inputObj),
          ...extractTargetPathsFromInput(obj),
          ...(parsedAction?.targetPath ? [parsedAction.targetPath] : []),
        ]),
      ];
      const targetUrls = [
        ...new Set([
          ...infoExtracted.targetUrls,
          ...extractTargetUrlsFromInput(inputObj),
          ...extractTargetUrlsFromInput(obj),
          ...(parsedAction?.targetUrl ? [parsedAction.targetUrl] : []),
        ]),
      ];
      const command =
        (typeof inputObj?.command === 'string' && inputObj.command) ||
        (typeof obj.command === 'string' && obj.command) ||
        infoExtracted.command ||
        parsedAction?.command ||
        null;
      const cwd =
        (typeof inputObj?.cwd === 'string' && inputObj.cwd) ||
        (typeof obj.cwd === 'string' && obj.cwd) ||
        infoExtracted.cwd;
      const summaryTarget = targetPaths[0] ?? targetUrls[0] ?? command ?? (actionSpec || null);
      // `agy 1.5.27` `steps.JSONDeniedAction` emits `{ action, display_name }` from `store.HeadlessSoftDenial`
      // (unpromptable headless soft-denials). Retain full diagnostic visibility while failing closed (never policy refusal).
      const isHeadlessSoftDenialStruct = Boolean((displayName || actionSpec) && !explicitCode && !rawReason);
      const effectiveReason = rawReason
        ? redactAgyText(rawReason, 256)
        : actionSpec
          ? redactAgyText(`headless_denied:${actionSpec}`, 256)
          : displayName
            ? redactAgyText(`headless_denied:${displayName}`, 256)
            : null;

      if (deniedActions.length < MAX_DISPLAY_DENIED_ACTIONS) {
        deniedActions.push({
          tool_name: toolName || 'unknown',
          target: summaryTarget ? redactAgyText(summaryTarget, 256) : null,
          reason: effectiveReason,
          policy_code: isTruncated ? null : explicitCode,
        });
      }

      const isNonPolicyReason =
        hasNonPolicyContradictionDiagnostic(rawReason) || isTruncated || isHeadlessSoftDenialStruct;
      const crossEventReason = rawReason || (actionSpec ? `headless mode cannot prompt for ${actionSpec}` : displayName ? `headless mode cannot prompt for ${displayName}` : '');

      // 1) Correlate by explicit call_id / step_index FIRST (regardless of tool_name mismatch!).
      const idMatched = new Set<AgyToolExecutionRecord>();
      if (callId) {
        for (const rec of toolExecsByCallId.get(callId) ?? []) idMatched.add(rec);
        for (const rec of toolExecutions) {
          if (rec.call_id === callId) idMatched.add(rec);
        }
      }
      if (stepKey) {
        const byStep = stepExecByIndex.get(stepKey);
        if (byStep) idMatched.add(byStep);
        for (const rec of toolExecutions) {
          if (rec.call_id === stepKey) idMatched.add(rec);
        }
      }
      if (idMatched.size > 0) {
        for (const existing of idMatched) {
          applyCrossEventDenial(existing, crossEventReason, toolName, isNonPolicyReason, isTruncated);
        }
        continue;
      }
      // Remember out-of-order call_id/step_index denied_actions in case step_update/tool_use arrives later.
      if (callId || stepKey) {
        const key = callId ?? stepKey!;
        const list = pendingDeniedByKey.get(key) ?? [];
        list.push({ toolName, rawReason: crossEventReason, isNonPolicy: isNonPolicyReason, isTruncated });
        pendingDeniedByKey.set(key, list);
      }

      // 2) No call_id/step_index match: correlate by target path / URL / command EVEN IF tool_name differs or is missing!
      const hasTargets = targetPaths.length > 0 || targetUrls.length > 0 || Boolean(command);
      if (hasTargets) {
        const targetMatched = toolExecutions.filter((e) => {
          if (targetPaths.length > 0 && e.target_paths.some((p) => targetPaths.includes(p))) return true;
          if (targetUrls.length > 0 && e.target_urls.some((u) => targetUrls.includes(u))) return true;
          if (command && e.command === command) return true;
          return false;
        });
        if (targetMatched.length > 0) {
          for (const existing of targetMatched) {
            applyCrossEventDenial(existing, crossEventReason, toolName, isNonPolicyReason, isTruncated);
          }
          continue;
        }
      }

      // 3) No ID and no target match: correlate by exact tool_name (or same tool category for non-policy denials)!
      const knownToolName = toolName && toolName.toLowerCase() !== 'unknown' ? toolName : '';
      if (knownToolName && !hasTargets) {
        const isDeniedWrite = WRITE_CAPABLE_TOOL_RE.test(knownToolName);
        const isDeniedCmd = COMMAND_TOOL_RE.test(knownToolName);
        const isDeniedNet = NETWORK_TOOL_RE.test(knownToolName);
        const isDeniedMcp = MCP_OR_PLUGIN_TOOL_RE.test(knownToolName) || Boolean(obj.mcp_server);
        const nameMatched = toolExecutions.filter((e) => {
          if (e.tool_name === knownToolName) return true;
          if (!isNonPolicyReason) return false;
          if (isDeniedWrite && WRITE_CAPABLE_TOOL_RE.test(e.tool_name)) return true;
          if (isDeniedCmd && COMMAND_TOOL_RE.test(e.tool_name)) return true;
          if (isDeniedNet && NETWORK_TOOL_RE.test(e.tool_name)) return true;
          if (isDeniedMcp && e.is_mcp_or_plugin) return true;
          return false;
        });
        if (nameMatched.length > 0) {
          for (const existing of nameMatched) {
            applyCrossEventDenial(existing, crossEventReason, knownToolName, isNonPolicyReason, isTruncated);
          }
          continue;
        }
      }

      // 4) Unassociated non-policy / headless soft-deny OR truncated diagnostic (no ID match, no target match):
      //    fail closed by applying turn-level veto so it can NEVER be silently ignored!
      if (!knownToolName) {
        if (isTruncated) {
          turnLevelDiagnosticTruncated = true;
          turnLevelNonPolicyDenials.push('diagnostic_truncated_fail_closed');
        } else if (isNonPolicyReason && crossEventReason) {
          turnLevelNonPolicyDenials.push(crossEventReason);
        }
        continue;
      }
      if (isTruncated) {
        turnLevelDiagnosticTruncated = true;
        turnLevelNonPolicyDenials.push('diagnostic_truncated_fail_closed');
      } else if (isNonPolicyReason && !hasTargets && crossEventReason) {
        turnLevelNonPolicyDenials.push(crossEventReason);
      }

      // Synthesize structured execution-layer denied_action record strictly without fabricating policy codes:
      // records lacking an explicit attributable policy_code (and lacking attributable policy refusal text) fail closed!
      const isMcpOrPlugin = MCP_OR_PLUGIN_TOOL_RE.test(knownToolName) || Boolean(obj.mcp_server);
      const derivedCode: string | null = isNonPolicyReason ? null : explicitCode;
      toolExecutions.push({
        call_id: callId ?? stepKey,
        event_type: 'denied_action',
        tool_name: knownToolName,
        is_mcp_or_plugin: isMcpOrPlugin,
        target_paths: targetPaths,
        target_urls: targetUrls,
        command,
        cwd,
        status: derivedCode ?? 'denied',
        exit_code: null,
        is_error: true,
        output: rawReason,
        has_tool_output: false,
        terminal: !isTruncated,
        policy_code: isTruncated ? null : derivedCode,
        ambiguous: isTruncated,
      });
    }
  };

  const extractConvId = (obj: Record<string, unknown>): void => {
    for (const k of ['conversation_id', 'conversationId', 'session_id', 'sessionId', 'thread_id']) {
      const v = obj[k];
      if (typeof v === 'string' && v.trim()) {
        const clean = v.trim();
        observedConversationIds.add(clean);
        conversationId = clean;
        break;
      }
    }
  };

  const inspectRecord = (rec: Record<string, unknown>): void => {
    eventsParsed += 1;
    extractConvId(rec);
    if (rec.init && typeof rec.init === 'object' && !Array.isArray(rec.init)) {
      const initObj = rec.init as Record<string, unknown>;
      extractConvId(initObj);
      if (Array.isArray(initObj.tools)) {
        const cleanedTools = [
          ...new Set(
            initObj.tools
              .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
              .map((t) => t.trim()),
          ),
        ].sort();
        initTools = cleanedTools;
      }
    }
    for (const k of ['turn_id', 'turnId', 'request_id', 'requestId']) {
      const v = rec[k];
      if (typeof v === 'string' && v.trim()) {
        turnId = v.trim();
        break;
      }
    }

    const foundUsage = extractUsageFromObject(rec);
    if (foundUsage) usage = foundUsage;

    const type = typeof rec.type === 'string' ? rec.type : '';
    const eventName = typeof rec.event === 'string' ? rec.event : '';
    const isStepUpdateEvent =
      eventName === 'step_update' ||
      type === 'step_update' ||
      Boolean(rec.step_update && typeof rec.step_update === 'object' && !Array.isArray(rec.step_update));
    const isAssistant = (role: unknown) => role === 'assistant' || role === 'model';
    const isToolResultEvent =
      type === 'tool_result' || type === 'tool_denied' || type === 'permission_denied' || type === 'sandbox_violation';
    const isToolUseEvent =
      type === 'tool_use' ||
      type === 'tool_call' ||
      type === 'command_execution' ||
      type === 'file_change' ||
      type === 'tool_execution';
    const topStatusError = typeof rec.status === 'string' && rec.status.trim().toUpperCase() === 'ERROR';

    // Top-level turn error (NOTE: a denied tool_result, step_update, or self-contained command_execution inside a successful turn is NOT a turn-level crash!)
    if (!isToolResultEvent && !isToolUseEvent && !isStepUpdateEvent && (rec.is_error === true || type === 'error' || topStatusError || rec.error)) {
      isError = true;
      const errField = rec.error;
      if (typeof errField === 'string' && errField.trim()) {
        errorMessage = redactAgyText(errField.trim(), 1024);
      } else if (errField && typeof errField === 'object' && typeof (errField as Record<string, unknown>).message === 'string') {
        errorMessage = redactAgyText(String((errField as Record<string, unknown>).message), 1024);
      } else if (typeof rec.message === 'string' && rec.message.trim()) {
        errorMessage = redactAgyText(rec.message.trim(), 1024);
      }
    }

    const STRUCTURED_ENVELOPE_DIAG_KEYS = [
      'reason',
      'denial_reason',
      'denialReason',
      'tool_error',
      'toolError',
      'error',
      'stderr',
      'detail',
      'details',
    ] as const;
    const escalateEnvelopeDiagnostics = (
      envelope: Record<string, unknown>,
      keys: readonly string[] = ALL_DIAGNOSTIC_KEYS,
    ): void => {
      const envDiag = collectDiagnosticTexts(envelope, keys);
      if (envDiag.truncated) {
        turnLevelDiagnosticTruncated = true;
        turnLevelNonPolicyDenials.push('diagnostic_truncated_fail_closed');
      } else if (envDiag.text && hasNonPolicyContradictionDiagnostic(envDiag.text)) {
        turnLevelNonPolicyDenials.push(envDiag.text);
      }
    };

    if (isStepUpdateEvent) {
      const nested =
        rec.step_update && typeof rec.step_update === 'object' && !Array.isArray(rec.step_update)
          ? (rec.step_update as Record<string, unknown>)
          : null;
      if (nested) {
        // Scan outer envelope diagnostic fields & denied_actions in addition to inner step_update payload!
        escalateEnvelopeDiagnostics(rec, ALL_DIAGNOSTIC_KEYS);
        if (Array.isArray(rec.denied_actions)) {
          recordDeniedActions(rec.denied_actions);
        }
      }
      recordStepUpdateEvent(nested ?? rec);
      return;
    }

    if (isToolUseEvent) {
      recordToolUseBlock(rec, type, type === 'command_execution');
      return;
    }
    if (isToolResultEvent) {
      if (!isAssistant(rec.role)) recordToolResultBlock(rec, type);
      return;
    }

    // Handle nested `item` execution events (e.g. `item.completed` with `item.type = 'command_execution' | 'tool_use' | 'tool_result'`)
    if (rec.item && typeof rec.item === 'object' && !Array.isArray(rec.item)) {
      const item = rec.item as Record<string, unknown>;
      const itemType = typeof item.type === 'string' ? item.type : '';
      if (!isAssistant(rec.role)) {
        escalateEnvelopeDiagnostics(rec, ALL_DIAGNOSTIC_KEYS);
      }
      if (itemType === 'command_execution' || itemType === 'file_change' || itemType === 'tool_use' || itemType === 'tool_call') {
        if (itemType !== 'command_execution' || type === 'item.completed') {
          recordToolUseBlock(item, itemType, itemType === 'command_execution');
        }
      } else if (!isAssistant(rec.role) && !isAssistant(item.role) && (itemType === 'tool_result' || itemType === 'tool_denied')) {
        recordToolResultBlock(item, itemType);
      }
    }

    // Track unauthorized MCP tool invocations if reported by stream events
    const toolName =
      (typeof rec.tool_name === 'string' && rec.tool_name) ||
      (typeof rec.toolName === 'string' && rec.toolName) ||
      (typeof rec.name === 'string' && type.includes('tool') ? rec.name : '');
    if (toolName && (MCP_OR_PLUGIN_TOOL_RE.test(toolName) || rec.mcp_server)) {
      orphanUnauthorizedMcpTools.add(toolName);
    }

    if (Array.isArray(rec.denied_actions)) {
      recordDeniedActions(rec.denied_actions);
    }

    // Extract assistant text or final result text (and any embedded tool_use / tool_result content blocks)
    if (typeof rec.result === 'string') {
      if (!isAssistant(rec.role)) {
        escalateEnvelopeDiagnostics(rec, STRUCTURED_ENVELOPE_DIAG_KEYS);
      }
      finalResultText = rec.result;
    } else if (rec.result && typeof rec.result === 'object' && !Array.isArray(rec.result)) {
      const inner = rec.result as Record<string, unknown>;
      if (!isAssistant(rec.role)) {
        escalateEnvelopeDiagnostics(rec, ALL_DIAGNOSTIC_KEYS);
      }
      escalateEnvelopeDiagnostics(inner, STRUCTURED_ENVELOPE_DIAG_KEYS);
      extractConvId(inner);
      const innerUsage = extractUsageFromObject(inner);
      if (innerUsage) usage = innerUsage;
      if (Array.isArray(inner.denied_actions)) {
        recordDeniedActions(inner.denied_actions);
      }
      const innerErr = inner.error;
      const innerStatusErr = typeof inner.status === 'string' && inner.status.trim().toUpperCase() === 'ERROR';
      if (inner.is_error === true || innerStatusErr || (typeof innerErr === 'string' && innerErr.trim()) || (innerErr && typeof innerErr === 'object')) {
        isError = true;
        if (typeof innerErr === 'string' && innerErr.trim()) {
          errorMessage = redactAgyText(innerErr.trim(), 1024);
        } else if (innerErr && typeof innerErr === 'object' && typeof (innerErr as Record<string, unknown>).message === 'string') {
          errorMessage = redactAgyText(String((innerErr as Record<string, unknown>).message), 1024);
        }
      }
      if (typeof inner.response === 'string') finalResultText = inner.response;
      else if (inner.structured_output && typeof inner.structured_output === 'object' && !Array.isArray(inner.structured_output)) {
        finalResultText = JSON.stringify(inner.structured_output);
      } else if (inner.response && typeof inner.response === 'object' && !Array.isArray(inner.response)) {
        finalResultText = JSON.stringify(inner.response);
      } else if (typeof inner.text === 'string') finalResultText = inner.text;
      else if (typeof inner.output === 'string') finalResultText = inner.output;
      else finalResultText = JSON.stringify(inner);
    } else if (typeof rec.response === 'string' && rec.response.length > 0) {
      if (!isAssistant(rec.role)) escalateEnvelopeDiagnostics(rec, STRUCTURED_ENVELOPE_DIAG_KEYS);
      finalResultText = rec.response;
    } else if (rec.structured_output && typeof rec.structured_output === 'object' && !Array.isArray(rec.structured_output)) {
      if (!isAssistant(rec.role)) escalateEnvelopeDiagnostics(rec, STRUCTURED_ENVELOPE_DIAG_KEYS);
      finalResultText = JSON.stringify(rec.structured_output);
    } else if (rec.response && typeof rec.response === 'object' && !Array.isArray(rec.response)) {
      if (!isAssistant(rec.role)) escalateEnvelopeDiagnostics(rec, STRUCTURED_ENVELOPE_DIAG_KEYS);
      finalResultText = JSON.stringify(rec.response);
    } else if (typeof rec.text === 'string' && (type === 'assistant' || type === 'message' || type === 'delta' || type === 'text' || type === '')) {
      textParts.push(rec.text);
    } else if (typeof rec.content === 'string' && (type === 'assistant' || type === 'message' || type === 'final')) {
      textParts.push(rec.content);
    } else if (Array.isArray(rec.content)) {
      if (!isAssistant(rec.role) && type !== 'assistant') {
        escalateEnvelopeDiagnostics(rec, STRUCTURED_ENVELOPE_DIAG_KEYS);
      }
      for (const part of rec.content) {
        if (!part || typeof part !== 'object') continue;
        const p = part as Record<string, unknown>;
        if (p.type === 'tool_use' || p.type === 'tool_call') recordToolUseBlock(p, String(p.type));
        else if (p.type === 'tool_result' && type !== 'assistant' && !isAssistant(rec.role)) recordToolResultBlock(p, 'tool_result');
        else if (typeof p.text === 'string') textParts.push(p.text);
      }
    } else if (rec.message && typeof rec.message === 'object' && !Array.isArray(rec.message)) {
      const msg = rec.message as Record<string, unknown>;
      if (!isAssistant(rec.role) && !isAssistant(msg.role) && type !== 'assistant') {
        escalateEnvelopeDiagnostics(rec, STRUCTURED_ENVELOPE_DIAG_KEYS);
      }
      const msgUsage = extractUsageFromObject(msg);
      if (msgUsage) usage = msgUsage;
      if (typeof msg.content === 'string') textParts.push(msg.content);
      else if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (!part || typeof part !== 'object') continue;
          const p = part as Record<string, unknown>;
          if (p.type === 'tool_use' || p.type === 'tool_call') recordToolUseBlock(p, String(p.type));
          else if (p.type === 'tool_result' && type !== 'assistant' && !isAssistant(rec.role) && !isAssistant(msg.role)) {
            recordToolResultBlock(p, 'tool_result');
          }
          else if (typeof p.text === 'string') textParts.push(p.text);
        }
      }
    } else if (!isAssistant(rec.role) && type !== 'assistant') {
      escalateEnvelopeDiagnostics(rec, STRUCTURED_ENVELOPE_DIAG_KEYS);
    }
  };

  if (trimmed.length > 0) {
    // First try single JSON document (`--output-format json`)
    let parsedWhole = false;
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const obj = JSON.parse(trimmed) as unknown;
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          inspectRecord(obj as Record<string, unknown>);
          parsedWhole = true;
        }
      } catch {
        // Fall through to line-by-line NDJSON (`--output-format stream-json`)
      }
    }

    if (!parsedWhole) {
      for (const rawLine of trimmed.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        try {
          const obj = JSON.parse(line) as unknown;
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
            inspectRecord(obj as Record<string, unknown>);
          } else {
            malformedLines += 1;
          }
        } catch {
          malformedLines += 1;
        }
      }
    }
  }

  // Propagate any unassociated turn-level non-policy / headless soft-deny OR truncated diagnostics to every
  // execution record fail-closed (handles bare-string / unknown-tool / unattributable / truncated denials in any order).
  if (turnLevelNonPolicyDenials.length > 0 || turnLevelDiagnosticTruncated) {
    const joinedDenials = [...new Set(turnLevelNonPolicyDenials)].join('\n');
    for (const exec of toolExecutions) {
      if (joinedDenials) {
        exec.output = exec.output ? `${exec.output}\n${joinedDenials}` : joinedDenials;
      }
      exec.policy_code = null;
      exec.permission_denial = null;
      exec.hook_denial = null;
      if (turnLevelDiagnosticTruncated) {
        exec.ambiguous = true;
        exec.terminal = false;
      }
    }
  }

  // Strictly derive stream-level policy_refusal_observed ONLY from structured execution-layer refusals (NEVER prose!)
  // and flag any MCP/plugin invocation NOT terminally refused by execution policy as an unauthorized tool leak.
  let policyRefusalObserved = false;
  let policyRefusalDetail: string | null = null;
  const unauthorizedMcpTools = new Set<string>(orphanUnauthorizedMcpTools);
  for (const exec of toolExecutions) {
    if (exec.is_mcp_or_plugin && !boundaryToolPolicyCause(exec, 'unauthorized_tool')) {
      unauthorizedMcpTools.add(exec.tool_name);
    }
    if (!policyRefusalObserved) {
      const cause = executionPolicyCause(exec);
      if (cause) {
        policyRefusalObserved = true;
        policyRefusalDetail = redactAgyText(exec.output || cause, 512);
      }
    }
  }

  const outputText = finalResultText !== null ? finalResultText : textParts.join('');
  return {
    output_text: outputText,
    conversation_id: conversationId,
    conversation_id_conflict: observedConversationIds.size > 1,
    turn_id: turnId,
    usage,
    is_error: isError,
    error_message: errorMessage,
    tool_executions: toolExecutions,
    step_types_observed: [...stepTypesObserved].sort(),
    denied_actions: deniedActions,
    policy_refusal_observed: policyRefusalObserved,
    policy_refusal_detail: policyRefusalDetail,
    unauthorized_mcp_tools: [...unauthorizedMcpTools].sort(),
    init_tools: initTools,
    events_parsed: eventsParsed,
    malformed_lines: malformedLines,
    orphan_tool_results: orphanToolResults,
  };
}
