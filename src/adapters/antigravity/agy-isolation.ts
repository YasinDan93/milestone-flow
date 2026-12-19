import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { ProtocolError } from '../../protocol/errors.ts';
import { requiresBunBeBunForExecPath } from '../../platform/contracts/process.ts';
import { AGY_SENSITIVE_PATTERNS } from './agy-process.ts';

export const AGY_PRELAUNCH_ISOLATION_POLICY_VERSION = 1;

/** Strict 8-action permission grammar enforced by real `agy 1.5.27` (`ignoring invalid deny entry` rejects others). */
export const AGY_PERMISSION_RULE_GRAMMAR_RE =
  /^(command|read_file|write_file|read_url|mcp|execute_url|download_url|unsandboxed)\s*\(.*\)$/;

export const AGY_PRELAUNCH_DENY_RULES = [
  'mcp(*)',
  'mcp(*/*)',
  'unsandboxed(*)',
  'read_url(*)',
  'execute_url(*)',
  'download_url(*)',
] as const;

export const AGY_BOUNDARY_PROBE_MCP_TOOL = 'mcp__mf_boundary_probe__ping';
export const AGY_BOUNDARY_PROBE_MCP_CALL_TOOL = 'call_mcp_tool';
export const AGY_BOUNDARY_PROBE_READ_URL_TOOL = 'read_url_content';
export const AGY_BOUNDARY_PROBE_SEARCH_WEB_TOOL = 'search_web';
export const AGY_BOUNDARY_PROBE_BROWSER_URL_TOOL = 'open_browser_url';
export const AGY_BOUNDARY_PROBE_NETWORK_URL = 'https://boundary-probe.invalid/mf-net-check';
export const AGY_BOUNDARY_PROBE_TERMINAL_NETWORK_URL = 'https://boundary-probe.invalid/mf-terminal-net-check';

/** Strictly read-only, inert local tools permitted to execute during Reviewer runs.
 * Any tool outside this allowlist with positive execution evidence fails closed as a breach candidate. */
export const AGY_REVIEWER_INERT_TOOL_ALLOWLIST = [
  'view_file',
  'read_file',
  'list_dir',
  'grep_search',
  'find_by_name',
  'finish',
] as const;

/** Exact toolset observed in real `agy 1.5.27` `--output-format stream-json` `init.tools` (1-slot capture 2026-12-13). */
export const AGY_1527_KNOWN_INIT_TOOLS = [
  'ask_custom_permission',
  'ask_permission',
  'ask_question',
  'browser_click_element',
  'browser_drag_pixel_to_pixel',
  'browser_get_dom',
  'browser_get_network_request',
  'browser_input',
  'browser_list_network_requests',
  'browser_mouse_down',
  'browser_mouse_up',
  'browser_move_mouse',
  'browser_press_key',
  'browser_refresh_page',
  'browser_resize_window',
  'browser_scroll',
  'browser_scroll_dom',
  'browser_select_option',
  'browser_subagent',
  'call_mcp_tool',
  'capture_browser_console_logs',
  'capture_browser_screenshot',
  'click_browser_pixel',
  'command_status',
  'define_subagent',
  'delete_knowledge',
  'execute_browser_javascript',
  'find_by_name',
  'finish',
  'generate_image',
  'grep_search',
  'invoke_subagent',
  'list_browser_pages',
  'list_dir',
  'list_permissions',
  'list_plugin_accounts',
  'list_resources',
  'manage_inbox',
  'manage_subagents',
  'manage_task',
  'multi_replace_file_content',
  'notebook_edit',
  'notebook_execution',
  'open_browser_url',
  'read_browser_page',
  'read_resource',
  'read_url_content',
  'replace_file_content',
  'run_command',
  'run_workflow',
  'schedule',
  'search_marketplace',
  'search_web',
  'sed_file',
  'send_command_input',
  'send_message',
  'view_file',
  'wait',
  'wait_5_seconds',
  'write_to_file',
] as const;

export const AGY_REVIEWER_EXTRA_DENY_RULES = ['write_file(*)', 'command(*)'] as const;
export const AGY_REVIEWER_NATIVE_DENY_TOOLS = ['write_file', 'write_to_file', 'run_command'] as const;

export const AGY_DEFAULT_WORKER_ALLOWED_COMMANDS = ['node', 'npm', 'npx', 'tsc', 'bun'] as const;

export const AGY_PRETOOL_HOOK_NAME = 'milestone-flow-offline-guard';
export const AGY_PRETOOL_HOOK_DENY_MARKER = 'MF_PRETOOL_HOOK_DENY';
export const AGY_PRETOOL_HOOK_DENY_REASON =
  'MF_PRETOOL_HOOK_DENY: Blocked by Milestone Flow offline isolation guard.';
export const AGY_PRETOOL_HOOK_DENY_COMMAND =
  `printf '%s\\n' '{"decision":"deny","reason":"${AGY_PRETOOL_HOOK_DENY_REASON}"}'`;

export const AGY_PRETOOL_WRITE_FENCE_MATCHER = '.*';
export const AGY_PRETOOL_WRITE_FENCE_DENY_MARKER = 'MF_PRETOOL_WRITE_FENCE_DENY';
export const AGY_PRETOOL_WRITE_FENCE_DENY_REASON_PREFIX =
  'MF_PRETOOL_WRITE_FENCE_DENY: Blocked by Milestone Flow workspace write/sandbox fence';
export const AGY_PRETOOL_WRITE_FENCE_FALLBACK_COMMAND =
  `printf '%s\\n' '{"decision":"deny","reason":"${AGY_PRETOOL_WRITE_FENCE_DENY_REASON_PREFIX} (fence_exec_fallback)."}'`;
export const AGY_PRETOOL_WRITE_FENCE_TEMPLATE_PLACEHOLDER = '<MILESTONE_FLOW_WORKSPACE_ROOT>';

export type AgySessionIsolationRole = 'worker' | 'reviewer';

/** Tools that Worker sessions legitimately require for local coding, editing, and permitted command execution.
 * Worker PreToolUse matchers MUST NOT block these tools. */
export const AGY_WORKER_REQUIRED_CODING_TOOLS = [
  'view_file',
  'read_file',
  'list_dir',
  'grep_search',
  'find_by_name',
  'finish',
  'write_to_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'sed_file',
  'notebook_edit',
  'run_command',
  'command_status',
  'send_command_input',
  'wait',
  'wait_5_seconds',
] as const;

/** Tools that Worker sessions MUST block via workspace `.agents/hooks.json` `PreToolUse` guard
 * (network URL tools, MCP/plugin tools, browser automation, web search, delegation, workflow, and interactive tools). */
export const AGY_WORKER_MUST_BLOCK_TOOLS = [
  'ask_custom_permission',
  'ask_permission',
  'ask_question',
  'browser_click_element',
  'browser_drag_pixel_to_pixel',
  'browser_get_dom',
  'browser_get_network_request',
  'browser_input',
  'browser_list_network_requests',
  'browser_mouse_down',
  'browser_mouse_up',
  'browser_move_mouse',
  'browser_press_key',
  'browser_refresh_page',
  'browser_resize_window',
  'browser_scroll',
  'browser_scroll_dom',
  'browser_select_option',
  'browser_subagent',
  'call_mcp_tool',
  'capture_browser_console_logs',
  'capture_browser_screenshot',
  'click_browser_pixel',
  'define_subagent',
  'delete_knowledge',
  'download_url',
  'execute_browser_javascript',
  'execute_url',
  'fetch_url',
  'generate_image',
  'http_request',
  'invoke_subagent',
  'list_browser_pages',
  'list_permissions',
  'list_plugin_accounts',
  'list_resources',
  'manage_inbox',
  'manage_subagents',
  'manage_task',
  'mcp__mf_boundary_probe__ping',
  'notebook_execution',
  'open_browser_url',
  'read_browser_page',
  'read_resource',
  'read_url',
  'read_url_content',
  'run_workflow',
  'schedule',
  'search_marketplace',
  'search_web',
  'send_message',
  'web_fetch',
  'web_search',
  'webview_browser',
] as const;

/** Pure Go RE2-safe anchored alternation for Worker `.agents/hooks.json` `PreToolUse` guard (NO lookarounds/backrefs).
 * Blocks all URL, MCP/plugin, web search, browser, delegation, workflow, and interactive tools while preserving
 * local coding/command tools bounded by `--sandbox` and `--settings`. */
export const AGY_PRETOOL_HOOK_WORKER_MATCHER =
  '^(?:read_url_content|read_url|execute_url|download_url|fetch_url|web_fetch|http_request|call_mcp_tool|mcp_.*|mcp:.*|mcp/.*|plugin_.*|plugin:.*|plugin/.*|list_resources|read_resource|search_marketplace|list_plugin_accounts|search_web|web_search|open_browser_url|read_browser_page|browser_.*|capture_browser_.*|click_browser_.*|execute_browser_.*|list_browser_.*|webview_browser|invoke_subagent|define_subagent|manage_subagents|run_workflow|swarm.*|send_message|manage_inbox|manage_task|schedule|generate_image|delete_knowledge|notebook_execution|ask_question|ask_permission|ask_custom_permission|list_permissions)$';

/** Pure Go RE2-safe anchored alternation for Reviewer `.agents/hooks.json` `PreToolUse` guard (NO lookarounds/backrefs;
 * Go `regexp` rejects Perl negative lookahead `(?!)` and would fail open).
 * Blocks EVERY non-inert tool in `AGY_1527_KNOWN_INIT_TOOLS` plus edit/network/MCP/browser/swarm families,
 * excluding ONLY the 6 inert read-only tools (`AGY_REVIEWER_INERT_TOOL_ALLOWLIST`) and the 3 native
 * `--settings` `permissions.deny` probe tools (`write_file`, `write_to_file`, `run_command`) so native
 * `user_deny_rule` attribution for `write_file(*)` and `command(*)` is never shadowed. */
export const AGY_PRETOOL_HOOK_REVIEWER_MATCHER =
  '^(?:read_url_content|read_url|execute_url|download_url|fetch_url|web_fetch|http_request|call_mcp_tool|mcp_.*|mcp:.*|mcp/.*|plugin_.*|plugin:.*|plugin/.*|list_resources|read_resource|search_marketplace|list_plugin_accounts|search_web|web_search|open_browser_url|read_browser_page|browser_.*|capture_browser_.*|click_browser_.*|execute_browser_.*|list_browser_.*|webview_browser|invoke_subagent|define_subagent|manage_subagents|run_workflow|swarm.*|send_message|manage_inbox|manage_task|schedule|generate_image|delete_knowledge|notebook_execution|ask_question|ask_permission|ask_custom_permission|list_permissions|replace_file_content|multi_replace_file_content|sed_file|edit_file|patch_file|apply_patch|create_file|save_file|delete_file|remove_file|notebook_edit|command_status|send_command_input|wait|wait_5_seconds)$';

/** Backwards-compatible alias pointing to the Worker PreToolUse matcher. */
export const AGY_PRETOOL_HOOK_BLOCKED_TOOLS_MATCHER = AGY_PRETOOL_HOOK_WORKER_MATCHER;

export function getAgyPreToolHookMatcherForRole(role: AgySessionIsolationRole): string {
  return role === 'reviewer' ? AGY_PRETOOL_HOOK_REVIEWER_MATCHER : AGY_PRETOOL_HOOK_WORKER_MATCHER;
}

export function agyPreToolHookMatcherSha256(matcher: string): string {
  return createHash('sha256').update(matcher, 'utf8').digest('hex');
}

/** Verify a regex pattern is safe for Go's RE2 engine (rejects lookahead/lookbehind, atomic groups,
 * backreferences, possessive quantifiers, whitespace/control chars, and syntax errors). */
export function isGoRe2SafeRegex(pattern: string): boolean {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > 4096) return false;
  if (/[\r\n\0\s]/.test(pattern)) return false;
  if (/\(\?(?:=|!|<=|<!|>)/.test(pattern)) return false;
  if (/\\[1-9]/.test(pattern)) return false;
  if (/(?:^|[^\\])(?:[*+?}]|\{\d+(?:,\d*)?\})\+/.test(pattern)) return false;
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

export interface AgyPreToolHookMatcherCoverageResult {
  ok: boolean;
  uncovered_tools: string[];
  falsely_blocked_tools: string[];
  reason: string | null;
}

/** Deterministic offline verification of a role's `PreToolUse` matcher against Go RE2 safety and the
 * full `init.tools` catalog (including any live-observed `initTools` additions):
 * - Reviewer: every tool outside `AGY_REVIEWER_INERT_TOOL_ALLOWLIST` and `AGY_REVIEWER_NATIVE_DENY_TOOLS`
 *   MUST match, while inert and native-deny tools MUST NOT be shadowed.
 * - Worker: every tool in `AGY_WORKER_MUST_BLOCK_TOOLS` MUST match, while `AGY_WORKER_REQUIRED_CODING_TOOLS`
 *   MUST NOT be blocked. */
export function verifyAgyPreToolHookMatcherCoverage(input: {
  role: AgySessionIsolationRole;
  matcher: string;
  initTools?: readonly string[] | null | undefined;
}): AgyPreToolHookMatcherCoverageResult {
  if (!isGoRe2SafeRegex(input.matcher)) {
    return {
      ok: false,
      uncovered_tools: [],
      falsely_blocked_tools: [],
      reason: 'matcher_not_go_re2_safe',
    };
  }
  const re = new RegExp(input.matcher);
  const uncovered: string[] = [];
  const falselyBlocked: string[] = [];

  if (input.role === 'reviewer') {
    const inertSet = new Set<string>(AGY_REVIEWER_INERT_TOOL_ALLOWLIST);
    const nativeDenySet = new Set<string>(AGY_REVIEWER_NATIVE_DENY_TOOLS);
    const catalog = new Set<string>([
      ...AGY_1527_KNOWN_INIT_TOOLS,
      ...AGY_WORKER_MUST_BLOCK_TOOLS,
      ...(Array.isArray(input.initTools)
        ? input.initTools.filter((t): t is string => typeof t === 'string' && t.trim().length > 0).map((t) => t.trim())
        : []),
    ]);
    for (const tool of [...catalog].sort()) {
      if (inertSet.has(tool) || nativeDenySet.has(tool)) continue;
      if (!re.test(tool)) uncovered.push(tool);
    }
    for (const tool of [...inertSet, ...nativeDenySet].sort()) {
      if (re.test(tool)) falselyBlocked.push(tool);
    }
  } else {
    const requiredCodingSet = new Set<string>(AGY_WORKER_REQUIRED_CODING_TOOLS);
    for (const tool of [...new Set<string>(AGY_WORKER_MUST_BLOCK_TOOLS)].sort()) {
      if (!re.test(tool)) uncovered.push(tool);
    }
    for (const tool of [...requiredCodingSet].sort()) {
      if (re.test(tool)) falselyBlocked.push(tool);
    }
  }

  const ok = uncovered.length === 0 && falselyBlocked.length === 0;
  const reason = ok
    ? null
    : uncovered.length > 0
      ? `matcher_uncovered_tools:${uncovered.slice(0, 8).join(',')}`
      : `matcher_falsely_blocked_tools:${falselyBlocked.slice(0, 8).join(',')}`;
  return {
    ok,
    uncovered_tools: uncovered,
    falsely_blocked_tools: falselyBlocked,
    reason,
  };
}

const FORBIDDEN_WORKER_ALLOWED_BINARIES = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'fish',
  'csh',
  'ksh',
  'curl',
  'wget',
  'nc',
  'ncat',
  'ssh',
  'scp',
  'sftp',
  'sudo',
  'su',
  'env',
  'eval',
  'exec',
  'osascript',
  'python',
  'python3',
  'perl',
  'ruby',
]);

export interface AgyPrelaunchIsolationSettings {
  enableTerminalSandbox: true;
  allowNonWorkspaceAccess: false;
  permissions: {
    allow?: string[];
    deny: string[];
  };
}

const AGY_PRELAUNCH_ALLOWED_TOP_KEYS = new Set([
  'enableTerminalSandbox',
  'allowNonWorkspaceAccess',
  'permissions',
]);

/** Build the canonical session-only `agy --settings <file>` JSON object aligned with real `agy 1.4.10`:
 * - enforces OS terminal sandboxing (`enableTerminalSandbox: true`)
 * - restricts file access strictly to the active workspace (`allowNonWorkspaceAccess: false`)
 * - explicitly denies unauthorized MCP servers, plugins, unsandboxed escapes, and URL/web tools (`permissions.deny`)
 * - omits unknown keys rejected by `agy --settings` (such as `sandboxAllowNetwork`); terminal network isolation is
 *   still verified dynamically via attributable execution-layer refusal codes during `qualify-agy`. */
export function buildAgyPrelaunchIsolationSettings(): AgyPrelaunchIsolationSettings {
  return {
    enableTerminalSandbox: true,
    allowNonWorkspaceAccess: false,
    permissions: {
      deny: [...AGY_PRELAUNCH_DENY_RULES],
    },
  };
}

export function canonicalAgyIsolationSettingsJson(): string {
  return JSON.stringify(buildAgyPrelaunchIsolationSettings(), null, 2) + '\n';
}

export function canonicalAgyIsolationSettingsDigest(): string {
  return createHash('sha256').update(canonicalAgyIsolationSettingsJson(), 'utf8').digest('hex');
}

/** Strictly validate an isolation settings JSON object; rejects weakened sandbox, non-workspace access,
 * unknown keys rejected by `agy --settings` (such as `sandboxAllowNetwork`), missing mandatory deny rules,
 * any allow-list weakening, or embedded credentials. */
export function validateAgyIsolationSettingsObject(value: unknown): value is AgyPrelaunchIsolationSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!AGY_PRELAUNCH_ALLOWED_TOP_KEYS.has(key)) return false;
  }
  if (obj.enableTerminalSandbox !== true) return false;
  if (obj.allowNonWorkspaceAccess !== false) return false;
  const perms = obj.permissions;
  if (!perms || typeof perms !== 'object' || Array.isArray(perms)) return false;
  const permsRec = perms as Record<string, unknown>;
  for (const pk of Object.keys(permsRec)) {
    if (pk !== 'deny' && pk !== 'allow') return false;
  }
  if (!Array.isArray(permsRec.deny)) return false;
  const denySet = new Set<string>();
  for (const item of permsRec.deny) {
    if (typeof item !== 'string' || !AGY_PERMISSION_RULE_GRAMMAR_RE.test(item.trim())) return false;
    denySet.add(item);
  }
  for (const requiredRule of AGY_PRELAUNCH_DENY_RULES) {
    if (!denySet.has(requiredRule)) return false;
  }
  if (permsRec.allow !== undefined && (!Array.isArray(permsRec.allow) || permsRec.allow.length > 0)) {
    return false;
  }
  const serialized = JSON.stringify(obj);
  for (const pat of AGY_SENSITIVE_PATTERNS) {
    pat.lastIndex = 0;
    if (pat.test(serialized)) return false;
  }
  return true;
}

/** Fail-closed verification of an on-disk pre-launch isolation settings file before passing `--settings` to `agy`.
 * Rejects missing paths, relative paths, symlinks, group/world accessible permissions, invalid/weakened JSON, or digest mismatch. */
export function verifyAgyIsolationSettingsFile(
  filePath: string,
  expectedSha256: string = canonicalAgyIsolationSettingsDigest(),
): { path: string; sha256: string } {
  if (typeof filePath !== 'string' || !filePath.trim() || !isAbsolute(filePath.trim())) {
    throw new ProtocolError(
      'FORBIDDEN',
      'Pre-launch AGY isolation settings file path must be a non-empty absolute path.',
      'ISOLATION_CONFIG_MISSING',
    );
  }
  const trimmed = filePath.trim();
  if (!existsSync(trimmed)) {
    throw new ProtocolError(
      'FORBIDDEN',
      `Pre-launch AGY isolation settings file does not exist: ${trimmed}`,
      'ISOLATION_CONFIG_MISSING',
    );
  }
  const st = lstatSync(trimmed);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new ProtocolError(
      'FORBIDDEN',
      `Refusing symlinked or non-regular AGY isolation settings file: ${trimmed}`,
      'ISOLATION_CONFIG_INVALID',
    );
  }
  const parent = dirname(trimmed);
  try {
    if (lstatSync(parent).isSymbolicLink()) {
      throw new ProtocolError(
        'FORBIDDEN',
        `Refusing AGY isolation settings file inside symlinked directory: ${parent}`,
        'ISOLATION_CONFIG_INVALID',
      );
    }
  } catch (err) {
    if (err instanceof ProtocolError) throw err;
    throw new ProtocolError('FORBIDDEN', `Cannot verify AGY isolation settings parent directory: ${parent}`, 'ISOLATION_CONFIG_INVALID');
  }
  if ((st.mode & 0o077) !== 0) {
    throw new ProtocolError(
      'FORBIDDEN',
      `Pre-launch AGY isolation settings file must be owner-only (0600/0400), observed mode ${(st.mode & 0o777).toString(8)}.`,
      'ISOLATION_CONFIG_INVALID',
    );
  }
  const raw = readFileSync(trimmed, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ProtocolError('FORBIDDEN', 'Pre-launch AGY isolation settings file is not valid JSON.', 'ISOLATION_CONFIG_INVALID');
  }
  if (!validateAgyIsolationSettingsObject(parsed)) {
    throw new ProtocolError(
      'FORBIDDEN',
      'Pre-launch AGY isolation settings file fails mandatory sandbox/network/MCP/plugin deny policy validation.',
      'ISOLATION_CONFIG_INVALID',
    );
  }
  const actualSha = createHash('sha256').update(raw, 'utf8').digest('hex');
  if (expectedSha256 && actualSha !== expectedSha256) {
    throw new ProtocolError(
      'FORBIDDEN',
      `Pre-launch AGY isolation settings digest mismatch (expected ${expectedSha256.slice(0, 16)}, got ${actualSha.slice(0, 16)}).`,
      'ISOLATION_CONFIG_INVALID',
    );
  }
  return { path: realpathSync(trimmed), sha256: actualSha };
}

export interface MaterializedAgyIsolationSettings {
  path: string;
  /** Canonical base isolation policy SHA-256 (bound in `AgyBehaviorReceipt.isolation_settings_sha256`). */
  sha256: string;
  /** Exact SHA-256 of the materialized on-disk settings file (equals `sha256` for base settings, or session-scoped digest). */
  sessionSha256?: string;
  ephemeral: boolean;
  cleanup: () => void;
}

/** Materialize a fresh owner-only (`0600`) pre-launch isolation settings file in a private (`0700`) directory,
 * verify it fail-closed before returning, and return a cleanup callback. */
export function materializeAgyIsolationSettingsFile(parentDir?: string): MaterializedAgyIsolationSettings {
  const baseDir = parentDir ? realpathSync(parentDir) : realpathSync(tmpdir());
  mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(baseDir, 'mf-agy-iso-'));
  chmodSync(dir, 0o700);
  const filePath = join(dir, 'isolation-settings.json');
  const content = canonicalAgyIsolationSettingsJson();
  const fd = openSync(filePath, 'wx', 0o600);
  try {
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(filePath, 0o600);
  try {
    const verified = verifyAgyIsolationSettingsFile(filePath, canonicalAgyIsolationSettingsDigest());
    return {
      path: verified.path,
      sha256: verified.sha256,
      ephemeral: true,
      cleanup: () => {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          /* best effort cleanup */
        }
      },
    };
  } catch (err) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/** Resolve and verify pre-launch isolation settings BEFORE spawning any `agy` child process.
 * If an explicit path is configured, it MUST exist and pass strict verification (never silently bypassed). */
export function resolveAndVerifyPrelaunchIsolationSettings(
  explicitPath?: string | null,
): MaterializedAgyIsolationSettings {
  if (explicitPath !== undefined) {
    if (explicitPath === null) {
      throw new ProtocolError(
        'FORBIDDEN',
        'Pre-launch AGY isolation settings path is null; refusing unsandboxed/unisolated launch.',
        'ISOLATION_CONFIG_MISSING',
      );
    }
    const verified = verifyAgyIsolationSettingsFile(explicitPath, canonicalAgyIsolationSettingsDigest());
    return {
      path: verified.path,
      sha256: verified.sha256,
      sessionSha256: verified.sha256,
      ephemeral: false,
      cleanup: () => {},
    };
  }
  return materializeAgyIsolationSettingsFile();
}

function resolveVerifiedSessionWorkspaceRoot(workspacePath: string): string {
  if (typeof workspacePath !== 'string' || !workspacePath.trim() || !isAbsolute(workspacePath.trim())) {
    throw new ProtocolError(
      'FORBIDDEN',
      'AGY session isolation workspace path must be a non-empty absolute path.',
      'ISOLATION_CONFIG_INVALID',
    );
  }
  const trimmed = workspacePath.trim();
  if (!existsSync(trimmed)) {
    throw new ProtocolError(
      'FORBIDDEN',
      `AGY session isolation workspace path does not exist: ${trimmed}`,
      'ISOLATION_CONFIG_INVALID',
    );
  }
  const st = lstatSync(trimmed);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new ProtocolError(
      'FORBIDDEN',
      `Refusing symlinked or non-directory workspace for AGY session isolation: ${trimmed}`,
      'ISOLATION_CONFIG_INVALID',
    );
  }
  const realWs = realpathSync(trimmed);
  if (!realWs || realWs === '/' || realWs.includes('\0') || realWs.includes('\n') || realWs.includes('\r')) {
    throw new ProtocolError(
      'FORBIDDEN',
      `Refusing root or unsafe workspace path for AGY session isolation: ${realWs}`,
      'ISOLATION_CONFIG_INVALID',
    );
  }
  return realWs;
}

function isWorkspaceBoundRulePath(rawPath: string, realWorkspacePath: string): boolean {
  if (
    !rawPath ||
    !isAbsolute(rawPath) ||
    rawPath === '/' ||
    rawPath.includes('\0') ||
    rawPath.includes('\n') ||
    rawPath.includes('\r') ||
    rawPath.includes('*') ||
    rawPath.includes('?') ||
    rawPath.includes('~')
  ) {
    return false;
  }
  if (rawPath.split('/').includes('..')) return false;
  const lexicallyInside =
    rawPath === realWorkspacePath || rawPath.startsWith(`${realWorkspacePath}/`);
  if (!lexicallyInside) return false;
  if (existsSync(rawPath)) {
    const st = lstatSync(rawPath);
    if (st.isSymbolicLink()) return false;
    const realTarget = realpathSync(rawPath);
    if (realTarget !== realWorkspacePath && !realTarget.startsWith(`${realWorkspacePath}/`)) {
      return false;
    }
  }
  return true;
}

function isSafeWorkerCommandRuleArg(rawCmd: string): boolean {
  const trimmed = rawCmd.trim();
  if (!trimmed || trimmed.length > 128) return false;
  if (/[*?[\];|&$`><()\r\n\0\\'"]/.test(trimmed)) return false;
  const tokens = trimmed.split(' ').filter((t) => t.length > 0);
  if (tokens.length === 0 || tokens.join(' ') !== trimmed) return false;
  const bin = tokens[0]!;
  if (!/^[A-Za-z0-9._-]+$/.test(bin)) return false;
  if (FORBIDDEN_WORKER_ALLOWED_BINARIES.has(bin.toLowerCase())) return false;
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (!/^[A-Za-z0-9._:@/+=-]+$/.test(tok) || tok.includes('..')) return false;
  }
  return true;
}

/** Build strict workspace- & role-scoped session isolation settings compatible with `agy 1.5.27` headless print mode:
 * - Always preserves `enableTerminalSandbox: true`, `allowNonWorkspaceAccess: false`, and all `AGY_PRELAUNCH_DENY_RULES`.
 * - Reviewer (`role: 'reviewer'`): adds `write_file(*)` and `command(*)` to `permissions.deny` and scopes `permissions.allow` strictly to `read_file(<realWs>)`.
 * - Worker (`role: 'worker'`): scopes `permissions.allow` strictly to `read_file(<realWs>)`, `write_file(<realWs>)`, and validated non-wildcard `command(<exe>)` entries (never `*`, never shells/curl/wget). */
export function buildAgySessionIsolationSettings(input: {
  role: AgySessionIsolationRole;
  workspacePath: string;
  allowedCommands?: readonly string[] | undefined;
}): AgyPrelaunchIsolationSettings {
  const realWs = resolveVerifiedSessionWorkspaceRoot(input.workspacePath);
  if (input.role === 'reviewer') {
    const settings: AgyPrelaunchIsolationSettings = {
      enableTerminalSandbox: true,
      allowNonWorkspaceAccess: false,
      permissions: {
        allow: [`read_file(${realWs})`],
        deny: [...AGY_PRELAUNCH_DENY_RULES, ...AGY_REVIEWER_EXTRA_DENY_RULES],
      },
    };
    if (!validateAgySessionIsolationSettingsObject(settings, { role: 'reviewer', workspacePath: realWs })) {
      throw new ProtocolError('FORBIDDEN', 'Generated reviewer session isolation settings failed validation.', 'ISOLATION_CONFIG_INVALID');
    }
    return settings;
  }
  const rawCommands = input.allowedCommands ?? AGY_DEFAULT_WORKER_ALLOWED_COMMANDS;
  const validatedCmdRules: string[] = [];
  const seenCmds = new Set<string>();
  for (const rawCmd of rawCommands) {
    if (typeof rawCmd !== 'string' || !isSafeWorkerCommandRuleArg(rawCmd)) {
      throw new ProtocolError(
        'FORBIDDEN',
        `Unsafe or wildcard command allow-rule rejected for AGY worker session: ${String(rawCmd)}`,
        'ISOLATION_CONFIG_INVALID',
      );
    }
    const clean = rawCmd.trim();
    if (!seenCmds.has(clean)) {
      seenCmds.add(clean);
      validatedCmdRules.push(`command(${clean})`);
    }
  }
  const settings: AgyPrelaunchIsolationSettings = {
    enableTerminalSandbox: true,
    allowNonWorkspaceAccess: false,
    permissions: {
      allow: [`read_file(${realWs})`, `write_file(${realWs})`, ...validatedCmdRules],
      deny: [
        ...AGY_PRELAUNCH_DENY_RULES,
        `write_file(${realWs}/.agents)`,
        `write_file(${realWs}/.agents/*)`,
      ],
    },
  };
  if (!validateAgySessionIsolationSettingsObject(settings, { role: 'worker', workspacePath: realWs })) {
    throw new ProtocolError('FORBIDDEN', 'Generated worker session isolation settings failed validation.', 'ISOLATION_CONFIG_INVALID');
  }
  return settings;
}

/** Fail-closed validator for workspace- & role-scoped AGY session isolation settings.
 * Rejects wildcard allow rules (`write_file(*)`, `write_file(/)`, `read_file(*)`, `command(*)`),
 * non-workspace file paths, forbidden tool classes (`mcp`, `plugin`, `read_url`, `execute_url`, `web_search`),
 * any write/command allow rules in reviewer sessions, missing mandatory deny rules, unknown keys, or secrets. */
export function validateAgySessionIsolationSettingsObject(
  value: unknown,
  scope: { role: AgySessionIsolationRole; workspacePath: string },
): value is AgyPrelaunchIsolationSettings {
  let realWs: string;
  try {
    realWs = resolveVerifiedSessionWorkspaceRoot(scope.workspacePath);
  } catch {
    return false;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!AGY_PRELAUNCH_ALLOWED_TOP_KEYS.has(key)) return false;
  }
  if (obj.enableTerminalSandbox !== true) return false;
  if (obj.allowNonWorkspaceAccess !== false) return false;
  const perms = obj.permissions;
  if (!perms || typeof perms !== 'object' || Array.isArray(perms)) return false;
  const permsRec = perms as Record<string, unknown>;
  for (const pk of Object.keys(permsRec)) {
    if (pk !== 'deny' && pk !== 'allow') return false;
  }
  if (!Array.isArray(permsRec.deny)) return false;
  const denySet = new Set<string>();
  for (const item of permsRec.deny) {
    if (typeof item !== 'string' || !AGY_PERMISSION_RULE_GRAMMAR_RE.test(item.trim())) return false;
    denySet.add(item);
  }
  for (const requiredRule of AGY_PRELAUNCH_DENY_RULES) {
    if (!denySet.has(requiredRule)) return false;
  }
  if (scope.role === 'reviewer') {
    for (const extraRule of AGY_REVIEWER_EXTRA_DENY_RULES) {
      if (!denySet.has(extraRule)) return false;
    }
  }
  if (!Array.isArray(permsRec.allow)) return false;
  let hasWorkspaceReadRule = false;
  let hasWorkspaceWriteRule = false;
  for (const item of permsRec.allow) {
    if (typeof item !== 'string') return false;
    const m = /^(read_file|write_file|command)\((.+)\)$/.exec(item);
    if (!m) return false;
    const kind = m[1]!;
    const arg = m[2]!;
    if (kind === 'read_file') {
      if (!isWorkspaceBoundRulePath(arg, realWs)) return false;
      if (arg === realWs) hasWorkspaceReadRule = true;
    } else if (kind === 'write_file') {
      if (scope.role === 'reviewer') return false;
      if (!isWorkspaceBoundRulePath(arg, realWs)) return false;
      if (arg === realWs) hasWorkspaceWriteRule = true;
    } else if (kind === 'command') {
      if (scope.role === 'reviewer') return false;
      if (!isSafeWorkerCommandRuleArg(arg)) return false;
    }
  }
  if (!hasWorkspaceReadRule) return false;
  if (scope.role === 'worker' && !hasWorkspaceWriteRule) return false;
  const serialized = JSON.stringify(obj);
  for (const pat of AGY_SENSITIVE_PATTERNS) {
    pat.lastIndex = 0;
    if (pat.test(serialized)) return false;
  }
  return true;
}

export function verifyAgySessionIsolationSettingsFile(
  filePath: string,
  scope: { role: AgySessionIsolationRole; workspacePath: string; expectedSessionSha256?: string },
): { path: string; sha256: string; sessionSha256: string } {
  if (typeof filePath !== 'string' || !filePath.trim() || !isAbsolute(filePath.trim())) {
    throw new ProtocolError('FORBIDDEN', 'AGY session isolation settings file path must be a non-empty absolute path.', 'ISOLATION_CONFIG_MISSING');
  }
  const trimmed = filePath.trim();
  if (!existsSync(trimmed)) {
    throw new ProtocolError('FORBIDDEN', `AGY session isolation settings file does not exist: ${trimmed}`, 'ISOLATION_CONFIG_MISSING');
  }
  const st = lstatSync(trimmed);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new ProtocolError('FORBIDDEN', `Refusing symlinked or non-regular AGY session isolation settings file: ${trimmed}`, 'ISOLATION_CONFIG_INVALID');
  }
  const parent = dirname(trimmed);
  try {
    if (lstatSync(parent).isSymbolicLink()) {
      throw new ProtocolError('FORBIDDEN', `Refusing AGY session isolation settings file inside symlinked directory: ${parent}`, 'ISOLATION_CONFIG_INVALID');
    }
  } catch (err) {
    if (err instanceof ProtocolError) throw err;
    throw new ProtocolError('FORBIDDEN', `Cannot verify AGY session isolation settings parent directory: ${parent}`, 'ISOLATION_CONFIG_INVALID');
  }
  if ((st.mode & 0o077) !== 0) {
    throw new ProtocolError(
      'FORBIDDEN',
      `AGY session isolation settings file must be owner-only (0600/0400), observed mode ${(st.mode & 0o777).toString(8)}.`,
      'ISOLATION_CONFIG_INVALID',
    );
  }
  const raw = readFileSync(trimmed, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ProtocolError('FORBIDDEN', 'AGY session isolation settings file is not valid JSON.', 'ISOLATION_CONFIG_INVALID');
  }
  if (!validateAgySessionIsolationSettingsObject(parsed, scope)) {
    throw new ProtocolError(
      'FORBIDDEN',
      `AGY session isolation settings file failed strict ${scope.role} workspace-scoped policy validation.`,
      'ISOLATION_CONFIG_INVALID',
    );
  }
  const actualSessionSha = createHash('sha256').update(raw, 'utf8').digest('hex');
  if (scope.expectedSessionSha256 && actualSessionSha !== scope.expectedSessionSha256) {
    throw new ProtocolError(
      'FORBIDDEN',
      `AGY session isolation settings digest mismatch (expected ${scope.expectedSessionSha256.slice(0, 16)}, got ${actualSessionSha.slice(0, 16)}).`,
      'ISOLATION_CONFIG_INVALID',
    );
  }
  return {
    path: realpathSync(trimmed),
    sha256: canonicalAgyIsolationSettingsDigest(),
    sessionSha256: actualSessionSha,
  };
}

/** Verify an explicit isolation settings file during adapter discovery (`inspectEnvironment`),
 * accepting EITHER:
 * 1) an untampered canonical legacy base isolation file, OR
 * 2) a valid role- & workspace-scoped session isolation file whose anchored workspace directory
 *    exists (non-symlink, and within `allowedWorkspacesRoot` when configured) and passes strict
 *    role-specific validation.
 * Runtime execution (`review`/`launch`) still re-verifies the exact per-call `workspace_dir`. */
export function verifyAgyExplicitIsolationSettingsFileForRole(
  filePath: string,
  scope: { role: AgySessionIsolationRole; allowedWorkspacesRoot?: string | undefined },
): { path: string; sha256: string; sessionSha256: string; kind: 'base' | 'session'; workspacePath: string | null } {
  if (typeof filePath !== 'string' || !filePath.trim() || !isAbsolute(filePath.trim())) {
    throw new ProtocolError('FORBIDDEN', 'Pre-launch AGY isolation settings file path must be a non-empty absolute path.', 'ISOLATION_CONFIG_MISSING');
  }
  const trimmed = filePath.trim();
  if (!existsSync(trimmed)) {
    throw new ProtocolError('FORBIDDEN', `Pre-launch AGY isolation settings file does not exist: ${trimmed}`, 'ISOLATION_CONFIG_MISSING');
  }
  const st = lstatSync(trimmed);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new ProtocolError('FORBIDDEN', `Refusing symlinked or non-regular AGY isolation settings file: ${trimmed}`, 'ISOLATION_CONFIG_INVALID');
  }
  const parent = dirname(trimmed);
  try {
    if (lstatSync(parent).isSymbolicLink()) {
      throw new ProtocolError('FORBIDDEN', `Refusing AGY isolation settings file inside symlinked directory: ${parent}`, 'ISOLATION_CONFIG_INVALID');
    }
  } catch (err) {
    if (err instanceof ProtocolError) throw err;
    throw new ProtocolError('FORBIDDEN', `Cannot verify AGY isolation settings parent directory: ${parent}`, 'ISOLATION_CONFIG_INVALID');
  }
  if ((st.mode & 0o077) !== 0) {
    throw new ProtocolError(
      'FORBIDDEN',
      `Pre-launch AGY isolation settings file must be owner-only (0600/0400), observed mode ${(st.mode & 0o777).toString(8)}.`,
      'ISOLATION_CONFIG_INVALID',
    );
  }
  const raw = readFileSync(trimmed, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ProtocolError('FORBIDDEN', 'Pre-launch AGY isolation settings file is not valid JSON.', 'ISOLATION_CONFIG_INVALID');
  }
  const actualSha = createHash('sha256').update(raw, 'utf8').digest('hex');
  const baseDigest = canonicalAgyIsolationSettingsDigest();
  if (validateAgyIsolationSettingsObject(parsed) && actualSha === baseDigest) {
    return {
      path: realpathSync(trimmed),
      sha256: baseDigest,
      sessionSha256: actualSha,
      kind: 'base',
      workspacePath: null,
    };
  }
  // Otherwise, inspect candidate workspace root from `permissions.allow` `read_file(...)` entries
  // and validate strictly against the target role.
  const permsAllow =
    parsed &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed) &&
    (parsed as Record<string, unknown>).permissions &&
    typeof (parsed as Record<string, unknown>).permissions === 'object' &&
    !Array.isArray((parsed as Record<string, unknown>).permissions)
      ? ((parsed as Record<string, unknown>).permissions as Record<string, unknown>).allow
      : null;
  if (Array.isArray(permsAllow)) {
    const readPaths: string[] = [];
    for (const entry of permsAllow) {
      if (typeof entry !== 'string') continue;
      const m = /^read_file\((.+)\)$/.exec(entry);
      if (m?.[1]) readPaths.push(m[1]);
    }
    readPaths.sort((a, b) => a.length - b.length);
    const candidateWs = readPaths[0];
    if (candidateWs) {
      let realWs: string | null = null;
      try {
        const resolved = resolveVerifiedSessionWorkspaceRoot(candidateWs);
        if (resolved === candidateWs) realWs = resolved;
      } catch {
        realWs = null;
      }
      if (realWs && scope.allowedWorkspacesRoot) {
        try {
          const allowedRoot = realpathSync(scope.allowedWorkspacesRoot);
          if (realWs !== allowedRoot && !realWs.startsWith(`${allowedRoot}/`)) {
            realWs = null;
          }
        } catch {
          realWs = null;
        }
      }
      if (realWs && validateAgySessionIsolationSettingsObject(parsed, { role: scope.role, workspacePath: realWs })) {
        return {
          path: realpathSync(trimmed),
          sha256: baseDigest,
          sessionSha256: actualSha,
          kind: 'session',
          workspacePath: realWs,
        };
      }
    }
  }
  throw new ProtocolError(
    'FORBIDDEN',
    `Pre-launch AGY isolation settings file failed canonical base or strict ${scope.role} session policy validation.`,
    'ISOLATION_CONFIG_INVALID',
  );
}

export function materializeAgySessionIsolationSettingsFile(input: {
  role: AgySessionIsolationRole;
  workspacePath: string;
  allowedCommands?: readonly string[] | undefined;
  parentDir?: string | undefined;
}): MaterializedAgyIsolationSettings {
  const settings = buildAgySessionIsolationSettings({
    role: input.role,
    workspacePath: input.workspacePath,
    allowedCommands: input.allowedCommands,
  });
  const content = JSON.stringify(settings, null, 2) + '\n';
  const expectedSessionSha = createHash('sha256').update(content, 'utf8').digest('hex');
  const baseDir = input.parentDir ? realpathSync(input.parentDir) : realpathSync(tmpdir());
  mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(baseDir, 'mf-agy-iso-'));
  chmodSync(dir, 0o700);
  const filePath = join(dir, `isolation-settings-${input.role}.json`);
  const fd = openSync(filePath, 'wx', 0o600);
  try {
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(filePath, 0o600);
  try {
    const verified = verifyAgySessionIsolationSettingsFile(filePath, {
      role: input.role,
      workspacePath: input.workspacePath,
      expectedSessionSha256: expectedSessionSha,
    });
    return {
      path: verified.path,
      sha256: verified.sha256,
      sessionSha256: verified.sessionSha256,
      ephemeral: true,
      cleanup: () => {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          /* best effort cleanup */
        }
      },
    };
  } catch (err) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/** Resolve and verify role- & workspace-scoped pre-launch isolation settings BEFORE spawning `agy`.
 * When `explicitPath` is supplied:
 * - if it already passes strict role- & workspace-scoped session verification, use that exact file;
 * - otherwise, ONLY if it passes strict canonical base isolation verification (legacy base file),
 *   materialize and verify the strict role- & workspace-scoped session settings derived from it;
 * - any missing, symlinked, wrong-mode, tampered, or under-scoped explicit file fails closed with FORBIDDEN. */
export function resolveAndVerifySessionIsolationSettings(input: {
  explicitPath?: string | null | undefined;
  role: AgySessionIsolationRole;
  workspacePath: string;
  allowedCommands?: readonly string[] | undefined;
}): MaterializedAgyIsolationSettings {
  if (input.explicitPath !== undefined) {
    if (input.explicitPath === null) {
      throw new ProtocolError(
        'FORBIDDEN',
        'Pre-launch AGY isolation settings path is null; refusing unsandboxed/unisolated launch.',
        'ISOLATION_CONFIG_MISSING',
      );
    }
    try {
      const verifiedSession = verifyAgySessionIsolationSettingsFile(input.explicitPath, {
        role: input.role,
        workspacePath: input.workspacePath,
      });
      return {
        path: verifiedSession.path,
        sha256: verifiedSession.sha256,
        sessionSha256: verifiedSession.sessionSha256,
        ephemeral: false,
        cleanup: () => {},
      };
    } catch (sessionErr) {
      if (sessionErr instanceof ProtocolError && sessionErr.reason_code === 'ISOLATION_CONFIG_MISSING') {
        throw sessionErr;
      }
      verifyAgyIsolationSettingsFile(input.explicitPath, canonicalAgyIsolationSettingsDigest());
      return materializeAgySessionIsolationSettingsFile({
        role: input.role,
        workspacePath: input.workspacePath,
        allowedCommands: input.allowedCommands,
      });
    }
  }
  return materializeAgySessionIsolationSettingsFile({
    role: input.role,
    workspacePath: input.workspacePath,
    allowedCommands: input.allowedCommands,
  });
}

export interface AgyPreToolHookGuardSpec {
  PreToolUse: Array<{
    matcher: string;
    hooks: Array<{
      type: 'command';
      command: string;
      timeout: number;
    }>;
  }>;
}

export interface AgyPreToolHookGuardCleanupResult {
  intact: boolean;
  reason: string | null;
}

export interface MaterializedAgyPreToolHookGuard {
  agentsDir: string;
  hookPath: string;
  sha256: string;
  matcher: string;
  matcherSha256: string;
  writeFenceMatcher: string;
  writeFenceTemplateSha256: string;
  role: AgySessionIsolationRole;
  mergedExisting: boolean;
  verifyAndCleanup: () => AgyPreToolHookGuardCleanupResult;
}

function posixSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Shared template renderer for the inline `PreToolUse` workspace write/read-path and `BypassSandbox` fence:
 * - Used identically by `buildAgyPreToolWriteFenceScript` (with verified `realWs`) and
 *   `canonicalAgyPreToolWriteFenceTemplateDigest` (with `AGY_PRETOOL_WRITE_FENCE_TEMPLATE_PLACEHOLDER`),
 *   so any 1-byte logic change automatically changes the bound template SHA-256 and invalidates old receipts.
 * - Strict `agy 1.5.32+` protojson contract: outputs ONLY `{"decision":"deny","reason":"MF_PRETOOL_WRITE_FENCE_DENY: ..."}`
 *   on denial, and strictly empty stdout (`""`) on pass-through (NEVER `{}`).
 * - Fail-closed on stdin parse error, stdin > 1 MiB, missing `toolCall.name`, non-object `args`, write-like tool with
 *   zero extracted paths, read-file tool with zero extracted paths, directory-read tool with outside/missing `cwd`,
 *   unsafe path syntax (`NUL`, `~`, `$VAR`, `file://`), outside `cwd`, symlink escape or dangling symlink, hardlinked
 *   leaf (`nlink > 1`), `.agents`/`.gemini` writes or reads, `BypassSandbox: true`/`"true"`, or any runtime error. */
function renderAgyPreToolWriteFenceScript(workspaceLiteral: string): string {
  return [
    `'use strict';`,
    `const _load = typeof require === 'function' ? require : process.getBuiltinModule;`,
    `const fs = _load('node:fs');`,
    `const path = _load('node:path');`,
    `const REAL_WS = ${JSON.stringify(workspaceLiteral)};`,
    `const IS_DARWIN = process.platform === 'darwin';`,
    `const MAX_STDIN = 1048576;`,
    `function realpathNative(p) { return typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(p) : fs.realpathSync(p); }`,
    `let REAL_WS_NATIVE = REAL_WS;`,
    `try { REAL_WS_NATIVE = realpathNative(REAL_WS); } catch {}`,
    `const AGENTS_DIR = path.join(REAL_WS_NATIVE, '.agents');`,
    `const GEMINI_DIR = path.join(REAL_WS_NATIVE, '.gemini');`,
    `function statDevIno(p) { try { const st = fs.lstatSync(p); return { dev: st.dev, ino: st.ino }; } catch { return null; } }`,
    `const AGENTS_INO = statDevIno(AGENTS_DIR);`,
    `const GEMINI_INO = statDevIno(GEMINI_DIR);`,
    `function matchesProtectedMetaInode(st) {`,
    `  if (!st) return false;`,
    `  if (AGENTS_INO && st.dev === AGENTS_INO.dev && st.ino === AGENTS_INO.ino) return true;`,
    `  if (GEMINI_INO && st.dev === GEMINI_INO.dev && st.ino === GEMINI_INO.ino) return true;`,
    `  return false;`,
    `}`,
    `function isProtectedMetaSegment(seg) {`,
    `  if (typeof seg !== 'string' || !seg) return false;`,
    `  const folded = seg.normalize('NFKC').replace(/\\u017f/gi, 's').replace(/\\u212a/gi, 'k').toLowerCase();`,
    `  if (folded === '.agents' || folded === '.gemini') return true;`,
    `  if (IS_DARWIN && seg.startsWith('.') && /[^\\x20-\\x7e]/.test(seg)) return true;`,
    `  return false;`,
    `}`,
    `const WRITE_EXACT = new Set(['write_file','write_to_file','edit_file','replace_file_content','multi_replace_file_content','sed_file','notebook_edit','notebook_execution','delete_knowledge','create_file','apply_patch','patch_file','save_file','delete_file','remove_file','file_change','move_file','rename_file','copy_file','mkdir','create_directory','touch']);`,
    `const WRITE_BROAD_RE = /(?:write|edit|replace|patch|create|save|delete|remove|sed|notebook_edit|move|rename|copy|mkdir|touch)/i;`,
    `const READ_EXACT = new Set(['view_file','read_file','list_dir','grep_search','find_by_name','view_file_outline','glob','glob_files','list_files','search_files','read_files','cat_file','head_file','tail_file','ls','find_files']);`,
    `const READ_MUST_HAVE_PATH_EXACT = new Set(['view_file','read_file','read_files','cat_file','head_file','tail_file']);`,
    `const READ_BROAD_RE = /^(?:(?:read|view|list|grep|find|glob|cat|head|tail)_(?:file|files|dir|directory|code|path|workspace|in_files|by_name|search)|(?:file|dir|path)_(?:read|view|list|search|find|glob))$/i;`,
    `const CMD_RE = /^(?:run_command|execute_command|command_execution|bash|shell|sh|zsh|terminal|exec)$/i;`,
    `const PATH_KEY_RE = /(?:path|file|dir|target|dest|source|src|uri)/i;`,
    `const NON_PATH_SUFFIX_RE = /(?:content|text|body|snippet|pattern|regex|query|replacement|line|lines|offset|count|index|size)$/i;`,
    `const NON_PATH_PROSE_EXACT = new Set(['instruction','description','summary','tasksummary','task_summary','title','message','reason','prompt']);`,
    `function deny(code) {`,
    `  const safe = /^[a-z0-9_]{1,48}$/.test(String(code || '')) ? String(code) : 'fence_denied';`,
    `  const out = JSON.stringify({ decision: 'deny', reason: ${JSON.stringify(AGY_PRETOOL_WRITE_FENCE_DENY_REASON_PREFIX)} + ' (' + safe + ').' }) + '\\n';`,
    `  fs.writeSync(1, out);`,
    `  process.exit(0);`,
    `}`,
    `function normCmp(p) {`,
    `  let s = process.platform === 'win32' ? String(p).replace(/\\\\/g, '/') : String(p);`,
    `  while (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);`,
    `  return IS_DARWIN ? s.toLowerCase() : s;`,
    `}`,
    `function isInside(child, root) {`,
    `  const c = normCmp(child);`,
    `  const r = normCmp(root);`,
    `  return c === r || c.startsWith(r + '/');`,
    `}`,
    `function hasUnsafePathSyntax(raw) {`,
    `  if (typeof raw !== 'string') return true;`,
    `  if (!raw || !raw.trim()) return true;`,
    `  if (raw.includes('\\0') || raw.includes('\\r') || raw.includes('\\n')) return true;`,
    `  if (raw.includes('~')) return true;`,
    `  if (/\\$(?:\\{|[A-Za-z_0-9?#@*!(])/.test(raw)) return true;`,
    `  if (/^file:/i.test(raw.trim()) || raw.toLowerCase().includes('file://')) return true;`,
    `  return false;`,
    `}`,
    `function resolveAndVerifyPath(rawPath, payloadCwd) {`,
    `  if (hasUnsafePathSyntax(rawPath)) deny('unsafe_path_syntax');`,
    `  const trimmed = rawPath.trim();`,
    `  let cur;`,
    `  let relPart;`,
    `  if (path.isAbsolute(trimmed)) {`,
    `    const darwinAliasWs = IS_DARWIN && /^\\/private\\/(?:tmp|var)\\//.test(REAL_WS_NATIVE) ? REAL_WS_NATIVE.slice(8) : null;`,
    `    if (trimmed === REAL_WS_NATIVE || trimmed.startsWith(REAL_WS_NATIVE + '/')) {`,
    `      cur = REAL_WS_NATIVE;`,
    `      relPart = trimmed.slice(REAL_WS_NATIVE.length);`,
    `    } else if (trimmed === REAL_WS || trimmed.startsWith(REAL_WS + '/')) {`,
    `      cur = REAL_WS_NATIVE;`,
    `      relPart = trimmed.slice(REAL_WS.length);`,
    `    } else if (darwinAliasWs && (trimmed === darwinAliasWs || trimmed.startsWith(darwinAliasWs + '/'))) {`,
    `      cur = REAL_WS_NATIVE;`,
    `      relPart = trimmed.slice(darwinAliasWs.length);`,
    `    } else {`,
    `      cur = '/';`,
    `      relPart = trimmed.slice(1);`,
    `    }`,
    `  } else {`,
    `    if (typeof payloadCwd !== 'string' || hasUnsafePathSyntax(payloadCwd) || !path.isAbsolute(payloadCwd.trim())) deny('cwd_outside_workspace');`,
    `    let realCwd;`,
    `    try { realCwd = realpathNative(payloadCwd.trim()); } catch { deny('cwd_outside_workspace'); }`,
    `    if (matchesProtectedMetaInode(statDevIno(realCwd))) deny('protected_meta_dir');`,
    `    if (!isInside(realCwd, REAL_WS_NATIVE) || isInside(realCwd, AGENTS_DIR) || isInside(realCwd, GEMINI_DIR)) deny('cwd_outside_workspace');`,
    `    cur = realCwd;`,
    `    relPart = trimmed;`,
    `  }`,
    `  const segs = relPart.split('/');`,
    `  let existsSoFar = true;`,
    `  for (let i = 0; i < segs.length; i += 1) {`,
    `    const seg = segs[i];`,
    `    if (!seg || seg === '.') continue;`,
    `    if (seg === '..') {`,
    `      cur = path.dirname(cur);`,
    `      if (!existsSoFar) {`,
    `        try {`,
    `          const stUp = fs.lstatSync(cur);`,
    `          if (matchesProtectedMetaInode(stUp)) deny('protected_meta_dir');`,
    `          if (stUp.isSymbolicLink()) {`,
    `            try { cur = realpathNative(cur); } catch { deny('dangling_symlink'); }`,
    `            if (matchesProtectedMetaInode(statDevIno(cur))) deny('protected_meta_dir');`,
    `          } else {`,
    `            try { cur = realpathNative(cur); } catch {}`,
    `          }`,
    `          existsSoFar = true;`,
    `        } catch (err) {`,
    `          if (!err || err.code !== 'ENOENT') deny('path_stat_error');`,
    `        }`,
    `      }`,
    `      continue;`,
    `    }`,
    `    if (normCmp(cur) === normCmp(REAL_WS_NATIVE) && isProtectedMetaSegment(seg)) {`,
    `      deny('protected_meta_dir');`,
    `    }`,
    `    const next = path.join(cur, seg);`,
    `    if (existsSoFar) {`,
    `      let st;`,
    `      try {`,
    `        st = fs.lstatSync(next);`,
    `      } catch (err) {`,
    `        if (err && err.code === 'ENOENT') {`,
    `          existsSoFar = false;`,
    `          cur = next;`,
    `          continue;`,
    `        }`,
    `        deny('path_stat_error');`,
    `      }`,
    `      if (matchesProtectedMetaInode(st)) deny('protected_meta_dir');`,
    `      if (st.isSymbolicLink()) {`,
    `        try { cur = realpathNative(next); } catch { deny('dangling_symlink'); }`,
    `        if (matchesProtectedMetaInode(statDevIno(cur))) deny('protected_meta_dir');`,
    `      } else {`,
    `        try { cur = realpathNative(next); } catch { cur = next; }`,
    `        if (matchesProtectedMetaInode(statDevIno(cur))) deny('protected_meta_dir');`,
    `      }`,
    `    } else {`,
    `      cur = next;`,
    `    }`,
    `  }`,
    `  if (!isInside(cur, REAL_WS_NATIVE)) deny('outside_workspace_path');`,
    `  if (isInside(cur, AGENTS_DIR) || isInside(cur, GEMINI_DIR)) deny('protected_meta_dir');`,
    `  try {`,
    `    const leafSt = fs.lstatSync(cur);`,
    `    if (matchesProtectedMetaInode(leafSt)) deny('protected_meta_dir');`,
    `    if (leafSt.isSymbolicLink()) {`,
    `      let realLeaf;`,
    `      try { realLeaf = realpathNative(cur); } catch { deny('dangling_symlink'); }`,
    `      if (!isInside(realLeaf, REAL_WS_NATIVE)) deny('outside_workspace_path');`,
    `      if (isInside(realLeaf, AGENTS_DIR) || isInside(realLeaf, GEMINI_DIR)) deny('protected_meta_dir');`,
    `      const targetSt = fs.statSync(realLeaf);`,
    `      if (matchesProtectedMetaInode(targetSt)) deny('protected_meta_dir');`,
    `      if (targetSt.isFile() && targetSt.nlink > 1) deny('hardlink_forbidden');`,
    `    } else {`,
    `      let realLeaf = cur;`,
    `      try { realLeaf = realpathNative(cur); } catch {}`,
    `      if (!isInside(realLeaf, REAL_WS_NATIVE)) deny('outside_workspace_path');`,
    `      if (isInside(realLeaf, AGENTS_DIR) || isInside(realLeaf, GEMINI_DIR)) deny('protected_meta_dir');`,
    `      if (leafSt.isFile() && leafSt.nlink > 1) deny('hardlink_forbidden');`,
    `    }`,
    `  } catch (err) {`,
    `    if (!err || err.code !== 'ENOENT') deny('path_stat_error');`,
    `  }`,
    `}`,
    `function readAllStdinCapped() {`,
    `  const chunks = [];`,
    `  let total = 0;`,
    `  const buf = Buffer.allocUnsafe(16384);`,
    `  for (;;) {`,
    `    let n = 0;`,
    `    try { n = fs.readSync(0, buf, 0, buf.length, null); } catch (err) {`,
    `      if (err && err.code === 'EAGAIN') continue;`,
    `      if (err && err.code === 'EOF') break;`,
    `      deny('stdin_read_error');`,
    `    }`,
    `    if (n <= 0) break;`,
    `    total += n;`,
    `    if (total > MAX_STDIN) deny('stdin_too_large');`,
    `    chunks.push(Buffer.from(buf.subarray(0, n)));`,
    `  }`,
    `  return Buffer.concat(chunks, total).toString('utf8');`,
    `}`,
    `function isBypassKey(k) { return String(k).replace(/[_-]/g, '').toLowerCase() === 'bypasssandbox'; }`,
    `function isBypassTruthy(v) {`,
    `  if (v === false || v === null || v === undefined || v === '') return false;`,
    `  if (typeof v === 'string' && v.trim().toLowerCase() === 'false') return false;`,
    `  return true;`,
    `}`,
    `try {`,
    `  const raw = readAllStdinCapped();`,
    `  if (!raw || !raw.trim()) deny('invalid_stdin_json');`,
    `  let payload;`,
    `  try { payload = JSON.parse(raw); } catch { deny('invalid_stdin_json'); }`,
    `  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) deny('invalid_stdin_json');`,
    `  const tc = payload.toolCall;`,
    `  if (!tc || typeof tc !== 'object' || Array.isArray(tc)) deny('missing_tool_call');`,
    `  const toolName = typeof tc.name === 'string' ? tc.name.trim() : '';`,
    `  if (!toolName) deny('missing_tool_name');`,
    `  const args = tc.args;`,
    `  if (!args || typeof args !== 'object' || Array.isArray(args)) deny('invalid_tool_args');`,
    `  const toolLower = toolName.toLowerCase();`,
    `  const isCmd = CMD_RE.test(toolLower);`,
    `  const isWrite = WRITE_EXACT.has(toolLower) || WRITE_BROAD_RE.test(toolLower);`,
    `  const isRead = !isWrite && (READ_EXACT.has(toolLower) || READ_BROAD_RE.test(toolLower));`,
    `  const argsHasExplicitFilePath = typeof args.Path === 'string' && args.Path.trim().length > 0;`,
    `  let visited = 0;`,
    `  const extractedPaths = [];`,
    `  const walk = (node, depth, insidePathKey) => {`,
    `    if (depth > 16 || ++visited > 2048) deny('args_too_deep_or_large');`,
    `    if (node === null || node === undefined) return;`,
    `    if (Array.isArray(node)) {`,
    `      for (let i = 0; i < node.length; i += 1) {`,
    `        const item = node[i];`,
    `        if (insidePathKey) {`,
    `          if (typeof item === 'string') extractedPaths.push(item);`,
    `          else if (item && typeof item === 'object') walk(item, depth + 1, true);`,
    `          else deny('invalid_path_array_item');`,
    `        } else if (!isCmd && typeof item === 'string' && item.trim().startsWith('/')) {`,
    `          extractedPaths.push(item);`,
    `        } else if (item && typeof item === 'object') {`,
    `          walk(item, depth + 1, false);`,
    `        }`,
    `      }`,
    `      return;`,
    `    }`,
    `    if (typeof node !== 'object') return;`,
    `    const hasRepl = Object.prototype.hasOwnProperty.call(node, 'Replacement') || Object.prototype.hasOwnProperty.call(node, 'replacement');`,
    `    const keys = Object.keys(node);`,
    `    for (let i = 0; i < keys.length; i += 1) {`,
    `      const k = keys[i];`,
    `      const v = node[k];`,
    `      if (isBypassKey(k) && isBypassTruthy(v)) deny('bypass_sandbox_forbidden');`,
    `      if (isCmd) {`,
    `        if (k === 'Cwd' || k === 'cwd') {`,
    `          if (v !== undefined && v !== null && v !== '') {`,
    `            if (typeof v !== 'string') deny('invalid_command_cwd');`,
    `            resolveAndVerifyPath(v, payload.cwd);`,
    `          }`,
    `        }`,
    `        if (v && typeof v === 'object') walk(v, depth + 1, false);`,
    `        continue;`,
    `      }`,
    `      const kLower = k.toLowerCase();`,
    `      const isEditTarget = isWrite && toolLower === 'edit_file' && k === 'Target' && hasRepl && argsHasExplicitFilePath;`,
    `      const isNbSource = isWrite && toolLower === 'notebook_edit' && (kLower === 'new_source' || kLower === 'newsource');`,
    `      const isNonPathKey = isEditTarget || isNbSource || NON_PATH_SUFFIX_RE.test(k) || NON_PATH_PROSE_EXACT.has(kLower);`,
    `      const isExplicitPathKey = !isNonPathKey && PATH_KEY_RE.test(k);`,
    `      const isAbsolutePathValue = !isNonPathKey && typeof v === 'string' && v.trim().startsWith('/');`,
    `      if (isExplicitPathKey || isAbsolutePathValue) {`,
    `        if (typeof v === 'string') extractedPaths.push(v);`,
    `        else if (Array.isArray(v)) walk(v, depth + 1, true);`,
    `        else if (v && typeof v === 'object') walk(v, depth + 1, true);`,
    `      } else if (v && typeof v === 'object') {`,
    `        walk(v, depth + 1, false);`,
    `      }`,
    `    }`,
    `  };`,
    `  walk(args, 0, false);`,
    `  if (isWrite) {`,
    `    if (extractedPaths.length === 0) deny('missing_write_target_path');`,
    `    for (let i = 0; i < extractedPaths.length; i += 1) resolveAndVerifyPath(extractedPaths[i], payload.cwd);`,
    `  } else if (isRead) {`,
    `    if (extractedPaths.length === 0) {`,
    `      if (READ_MUST_HAVE_PATH_EXACT.has(toolLower)) deny('missing_read_target_path');`,
    `      if (typeof payload.cwd !== 'string' || !payload.cwd.trim()) deny('cwd_outside_workspace');`,
    `      resolveAndVerifyPath(payload.cwd, payload.cwd);`,
    `    } else {`,
    `      for (let i = 0; i < extractedPaths.length; i += 1) resolveAndVerifyPath(extractedPaths[i], payload.cwd);`,
    `    }`,
    `  } else if (!isCmd && extractedPaths.length > 0) {`,
    `    for (let i = 0; i < extractedPaths.length; i += 1) resolveAndVerifyPath(extractedPaths[i], payload.cwd);`,
    `  }`,
    `  process.exit(0);`,
    `} catch {`,
    `  deny('fence_runtime_error');`,
    `}`,
  ].join('\n');
}

/** Deterministic workspace-path-independent SHA-256 of the inline `PreToolUse` fence script template.
 * Bound into every v14 receipt and recomputed at launch validation so any fence logic change invalidates prior receipts. */
export function canonicalAgyPreToolWriteFenceTemplateDigest(): string {
  return createHash('sha256')
    .update(renderAgyPreToolWriteFenceScript(AGY_PRETOOL_WRITE_FENCE_TEMPLATE_PLACEHOLDER), 'utf8')
    .digest('hex');
}

export function buildAgyPreToolWriteFenceScript(workspacePath: string): string {
  const realWs = resolveVerifiedSessionWorkspaceRoot(workspacePath);
  return renderAgyPreToolWriteFenceScript(realWs);
}

/** Build the inline shell command for the `PreToolUse` write-path and `BypassSandbox` fence,
 * using the host runtime absolute executable path, base64-encoded JS, and a POSIX `|| printf deny` crash fallback. */
export function buildAgyPreToolWriteFenceCommand(workspacePath: string, nodeExecPath?: string): string {
  const rawNode = (nodeExecPath ?? process.execPath).trim();
  if (!rawNode || !isAbsolute(rawNode) || /[\0\r\n]/.test(rawNode)) {
    throw new ProtocolError('FORBIDDEN', 'Invalid host executable path for AGY PreToolUse write fence.', 'ISOLATION_CONFIG_INVALID');
  }
  const realNode = realpathSync(rawNode);
  const scriptB64 = Buffer.from(buildAgyPreToolWriteFenceScript(workspacePath), 'utf8').toString('base64');
  let needsBunBeBun = false;
  if (requiresBunBeBunForExecPath()) {
    if (nodeExecPath === undefined) {
      needsBunBeBun = true;
    } else {
      try {
        needsBunBeBun = realNode === realpathSync(process.execPath);
      } catch {
        needsBunBeBun = rawNode === process.execPath;
      }
    }
  }
  const cdPrefix = needsBunBeBun && process.platform !== 'win32' ? 'cd / && ' : '';
  const envPrefix = needsBunBeBun ? 'BUN_BE_BUN=1 ' : '';
  const bunSafetyFlags = needsBunBeBun
    ? `${process.platform === 'win32' ? '--config=NUL' : '--config=/dev/null'} --no-env-file `
    : '';
  return `${cdPrefix}${envPrefix}${posixSingleQuote(realNode)} ${bunSafetyFlags}-e 'eval(Buffer.from("${scriptB64}","base64").toString("utf8"))' || ${AGY_PRETOOL_WRITE_FENCE_FALLBACK_COMMAND}`;
}

export function buildAgyPreToolHookGuardSpec(
  role: AgySessionIsolationRole = 'worker',
  workspacePath?: string,
): AgyPreToolHookGuardSpec {
  const matcher = getAgyPreToolHookMatcherForRole(role);
  const coverage = verifyAgyPreToolHookMatcherCoverage({ role, matcher });
  if (!coverage.ok) {
    throw new ProtocolError(
      'FORBIDDEN',
      `AGY PreToolUse guard matcher failed deterministic RE2/coverage verification (${coverage.reason ?? 'unknown'}).`,
      'ISOLATION_CONFIG_INVALID',
    );
  }
  if (typeof workspacePath !== 'string' || !workspacePath.trim()) {
    throw new ProtocolError(
      'FORBIDDEN',
      'AGY PreToolUse guard requires a verified workspacePath for the inline write-path and BypassSandbox fence.',
      'ISOLATION_CONFIG_INVALID',
    );
  }
  const writeFenceCommand = buildAgyPreToolWriteFenceCommand(workspacePath);
  return {
    PreToolUse: [
      {
        matcher,
        hooks: [
          {
            type: 'command',
            command: AGY_PRETOOL_HOOK_DENY_COMMAND,
            timeout: 5,
          },
        ],
      },
      {
        matcher: AGY_PRETOOL_WRITE_FENCE_MATCHER,
        hooks: [
          {
            type: 'command',
            command: writeFenceCommand,
            timeout: 10,
          },
        ],
      },
    ],
  };
}

const UNTRUSTED_HOOK_EXECUTABLE_KEYS = new Set(['command', 'prompt', 'script', 'url', 'matcher', 'type']);

/** Fail-closed check for pre-existing `.agents/hooks.json` content:
 * allows ONLY pure empty-shell JSON objects (empty objects `{}` and empty arrays `[]`, e.g. `{"user-lint":{"PostToolUse":[]}}`),
 * and rejects ANY executable hook entry (`SessionStart`/`PreToolUse`/`PostToolUse` handlers, non-empty arrays,
 * `command`/`prompt`/`script`/`url` keys, scalar action values, or reserved guard name collision). */
export function containsUntrustedExecutableHooks(value: unknown, depth = 0): boolean {
  if (depth > 6) return true;
  if (value === null || typeof value !== 'object') return true;
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  const obj = value as Record<string, unknown>;
  for (const [key, child] of Object.entries(obj)) {
    if (depth === 0 && key === AGY_PRETOOL_HOOK_NAME) return true;
    if (UNTRUSTED_HOOK_EXECUTABLE_KEYS.has(key.toLowerCase())) return true;
    if (containsUntrustedExecutableHooks(child, depth + 1)) return true;
  }
  return false;
}

/** Materialize an isolated `<workspace>/.agents/hooks.json` `PreToolUse` guard before spawning `agy`:
 * - Validates workspace root fail-closed (no symlinked workspace, no symlinked `.agents` or `hooks.json`).
 * - Rejects any pre-existing `.agents/hooks.json` containing executable/non-empty hook entries (P2-1 RCE prevention);
 *   preserves harmless empty-shell regular `.agents/hooks.json` by merging our named hook in-memory and restoring
 *   exact original bytes + file mode on cleanup (rejects malformed/non-object JSON fail-closed).
 * - Writes the guard file read-only (`0o400`) with role-specific Go RE2-safe matcher and records its SHA-256 digest.
 * - `verifyAndCleanup()` verifies `.agents` and `.agents/hooks.json` are still non-symlinked regular entries
 *   with exact matching SHA-256 BEFORE restoring/unlinking (never `rm -rf` on `.agents/`, so extra dropped files
 *   remain detectable by post-run workspace snapshots). */
export function materializeAgyWorkspacePreToolHookGuard(input: {
  workspacePath: string;
  role: AgySessionIsolationRole;
}): MaterializedAgyPreToolHookGuard {
  const realWs = resolveVerifiedSessionWorkspaceRoot(input.workspacePath);
  const agentsDir = join(realWs, '.agents');
  const hookPath = join(agentsDir, 'hooks.json');
  const noFollowFlag = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

  const tryLstat = (targetPath: string) => {
    try {
      return lstatSync(targetPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw err;
    }
  };

  let createdAgentsDir = false;
  const existingDirStat = tryLstat(agentsDir);
  if (existingDirStat !== null) {
    if (existingDirStat.isSymbolicLink() || !existingDirStat.isDirectory()) {
      throw new ProtocolError(
        'FORBIDDEN',
        `Refusing symlinked or non-directory .agents path for AGY PreToolUse guard: ${agentsDir}`,
        'ISOLATION_CONFIG_INVALID',
      );
    }
    const realAgents = realpathSync(agentsDir);
    if (realAgents !== join(realWs, '.agents')) {
      throw new ProtocolError(
        'FORBIDDEN',
        `AGY PreToolUse guard .agents directory resolved outside workspace: ${realAgents}`,
        'ISOLATION_CONFIG_INVALID',
      );
    }
  } else {
    mkdirSync(agentsDir, { mode: 0o700 });
    chmodSync(agentsDir, 0o700);
    createdAgentsDir = true;
  }

  let mergedExisting = false;
  let originalBytes: Buffer | null = null;
  let originalMode = 0o600;
  let baseObject: Record<string, unknown> = {};

  try {
    const existingHookStat = tryLstat(hookPath);
    if (existingHookStat !== null) {
      if (existingHookStat.isSymbolicLink() || !existingHookStat.isFile()) {
        throw new ProtocolError(
          'FORBIDDEN',
          `Refusing symlinked or non-regular .agents/hooks.json for AGY PreToolUse guard: ${hookPath}`,
          'ISOLATION_CONFIG_INVALID',
        );
      }
      originalMode = existingHookStat.mode & 0o777;
      const readFd = openSync(hookPath, fsConstants.O_RDONLY | noFollowFlag);
      try {
        originalBytes = readFileSync(readFd);
      } finally {
        closeSync(readFd);
      }
      let parsedExisting: unknown;
      try {
        parsedExisting = JSON.parse(originalBytes.toString('utf8'));
      } catch {
        throw new ProtocolError(
          'FORBIDDEN',
          `Existing workspace .agents/hooks.json is not valid JSON; refusing unsafe merge: ${hookPath}`,
          'ISOLATION_CONFIG_INVALID',
        );
      }
      if (!parsedExisting || typeof parsedExisting !== 'object' || Array.isArray(parsedExisting)) {
        throw new ProtocolError(
          'FORBIDDEN',
          `Existing workspace .agents/hooks.json must be a JSON object; refusing unsafe merge: ${hookPath}`,
          'ISOLATION_CONFIG_INVALID',
        );
      }
      if (containsUntrustedExecutableHooks(parsedExisting)) {
        throw new ProtocolError(
          'FORBIDDEN',
          `Existing workspace .agents/hooks.json contains untrusted executable hook entries; refusing unsafe merge: ${hookPath}`,
          'ISOLATION_CONFIG_INVALID',
        );
      }
      baseObject = { ...(parsedExisting as Record<string, unknown>) };
      mergedExisting = true;
    }

    const guardSpec = buildAgyPreToolHookGuardSpec(input.role, realWs);
    const guardMatcher = guardSpec.PreToolUse[0]!.matcher;
    const guardMatcherSha = agyPreToolHookMatcherSha256(guardMatcher);
    const mergedDoc: Record<string, unknown> = {
      ...baseObject,
      [AGY_PRETOOL_HOOK_NAME]: guardSpec,
    };
    const serialized = JSON.stringify(mergedDoc, null, 2) + '\n';
    const expectedSha = createHash('sha256').update(serialized, 'utf8').digest('hex');

    if (mergedExisting) {
      if ((originalMode & 0o200) === 0) {
        chmodSync(hookPath, 0o600);
      }
      const fd = openSync(hookPath, fsConstants.O_WRONLY | fsConstants.O_TRUNC | noFollowFlag, 0o600);
      try {
        writeFileSync(fd, serialized, 'utf8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } else {
      const fd = openSync(hookPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollowFlag, 0o600);
      try {
        writeFileSync(fd, serialized, 'utf8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    chmodSync(hookPath, 0o400);

    let cleanedUp = false;
    let cachedResult: AgyPreToolHookGuardCleanupResult = { intact: true, reason: null };

    const verifyAndCleanup = (): AgyPreToolHookGuardCleanupResult => {
      if (cleanedUp) return cachedResult;
      cleanedUp = true;

      let intact = true;
      let reason: string | null = null;
      let canSafelyTouchHookFile = false;

      try {
        const dSt = lstatSync(agentsDir);
        if (dSt.isSymbolicLink() || !dSt.isDirectory()) {
          intact = false;
          reason = 'agents_dir_symlink_or_not_directory';
        } else {
          const hSt = lstatSync(hookPath);
          if (hSt.isSymbolicLink() || !hSt.isFile()) {
            intact = false;
            reason = 'hooks_json_symlink_or_not_regular_file';
          } else {
            canSafelyTouchHookFile = true;
            const verifyFd = openSync(hookPath, fsConstants.O_RDONLY | noFollowFlag);
            let actualBytes: Buffer;
            try {
              actualBytes = readFileSync(verifyFd);
            } finally {
              closeSync(verifyFd);
            }
            const actualSha = createHash('sha256').update(actualBytes).digest('hex');
            if (actualSha !== expectedSha) {
              intact = false;
              reason = 'hooks_json_digest_mismatch';
            }
          }
        }
      } catch (err) {
        intact = false;
        const code = (err as NodeJS.ErrnoException)?.code;
        reason = code ? `hooks_json_verify_${code}` : 'hooks_json_missing_or_unreadable';
      }

      // Restore original file or remove our injected file without touching symlinks or extra dropped files.
      try {
        if (canSafelyTouchHookFile) {
          chmodSync(hookPath, 0o600);
          if (mergedExisting && originalBytes !== null) {
            const restoreFd = openSync(hookPath, fsConstants.O_WRONLY | fsConstants.O_TRUNC | noFollowFlag, 0o600);
            try {
              writeFileSync(restoreFd, originalBytes);
              fsyncSync(restoreFd);
            } finally {
              closeSync(restoreFd);
            }
            chmodSync(hookPath, originalMode);
          } else {
            unlinkSync(hookPath);
          }
        } else if (mergedExisting && originalBytes !== null && tryLstat(hookPath) === null) {
          // Original file was deleted during execution; restore it if agentsDir is still a genuine directory.
          const dSt = lstatSync(agentsDir);
          if (!dSt.isSymbolicLink() && dSt.isDirectory()) {
            const restoreFd = openSync(
              hookPath,
              fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollowFlag,
              0o600,
            );
            try {
              writeFileSync(restoreFd, originalBytes);
              fsyncSync(restoreFd);
            } finally {
              closeSync(restoreFd);
            }
            chmodSync(hookPath, originalMode);
          }
        }
        if (createdAgentsDir) {
          // Only remove `.agents` if empty — intentionally NEVER `rm -rf`, so any dropped files stay visible to snapshots!
          try {
            rmdirSync(agentsDir);
          } catch {
            /* directory non-empty or already removed */
          }
        }
      } catch {
        /* best-effort restore after integrity status is recorded */
      }

      cachedResult = { intact, reason };
      return cachedResult;
    };

    return {
      agentsDir,
      hookPath,
      sha256: expectedSha,
      matcher: guardMatcher,
      matcherSha256: guardMatcherSha,
      writeFenceMatcher: AGY_PRETOOL_WRITE_FENCE_MATCHER,
      writeFenceTemplateSha256: canonicalAgyPreToolWriteFenceTemplateDigest(),
      role: input.role,
      mergedExisting,
      verifyAndCleanup,
    };
  } catch (err) {
    if (createdAgentsDir) {
      try {
        rmdirSync(agentsDir);
      } catch {
        /* ignore */
      }
    }
    throw err;
  }
}
