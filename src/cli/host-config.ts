// Host configuration merge, removal, and registration inspection for milestone-flow.
// Handles Claude Code JSON, Codex line-preserving TOML blocks, AGY workspace hooks JSON,
// OpenCode zero-dependency ESM plugin, and Cursor / Grok Build hooks JSON (default + --legacy-cursor).
// Isolated host config markers so Milestone Flow coexists cleanly with existing third-party hooks and plugins.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import type { SupportedHost } from "./paths.ts";

export type HostConfigChange = "added" | "updated" | "removed" | "unchanged";

export type HostConfigTransformResult =
  | {
      readonly ok: true;
      readonly nextText: string | null;
      readonly change: HostConfigChange;
    }
  | {
      readonly ok: false;
      readonly error: "host_config_unparseable" | "host_config_conflict";
    };

const CLAUDE_EVENTS = ["UserPromptSubmit", "PostToolUse", "PostToolUseFailure"] as const;
// Grok Build discards stdout/additionalContext on allowing UserPromptSubmit hooks, so only register
// observation events (PostToolUse / PostToolUseFailure); clean up stale UserPromptSubmit on upgrade/uninstall.
const GROKBUILD_EVENTS = ["PostToolUse", "PostToolUseFailure"] as const;
const GROKBUILD_CLEANUP_EVENTS = ["UserPromptSubmit", "PostToolUse", "PostToolUseFailure"] as const;
// Cursor supports additional_context on sessionStart (not beforeSubmitPrompt); clean up stale beforeSubmitPrompt too.
const LEGACY_CURSOR_EVENTS = ["sessionStart", "afterShellExecution"] as const;
const LEGACY_CURSOR_CLEANUP_EVENTS = ["sessionStart", "beforeSubmitPrompt", "afterShellExecution"] as const;

export const MILESTONE_FLOW_AGY_GROUP_KEY = "milestone-flow";
export const OPENCODE_PLUGIN_HEADER = "// milestone-flow-opencode-plugin v1";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonObjectOrEmpty(
  rawText: string | null,
):
  | { readonly ok: true; readonly obj: Record<string, unknown> }
  | { readonly ok: false; readonly error: "host_config_unparseable" } {
  if (rawText === null || rawText.trim().length === 0) {
    return { ok: true, obj: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, error: "host_config_unparseable" };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, error: "host_config_unparseable" };
  }
  return { ok: true, obj: parsed };
}

// ---- Claude Code & Grok Build (.grok/hooks/milestone-flow.json) -------------------------------

function stripMarkerFromRuleGroup(
  group: unknown,
  marker: string,
): { readonly hadOurs: boolean; readonly keptGroup: unknown | null } {
  if (!isPlainObject(group)) {
    return { hadOurs: false, keptGroup: group };
  }
  const hasTopLevelOurs = typeof group.command === "string" && group.command.includes(marker);
  if (Array.isArray(group.hooks)) {
    const keptHooks: unknown[] = [];
    let hadHookOurs = false;
    for (let i = 0; i < group.hooks.length; i += 1) {
      const item = group.hooks[i];
      if (isPlainObject(item) && typeof item.command === "string" && item.command.includes(marker)) {
        hadHookOurs = true;
      } else {
        keptHooks.push(item);
      }
    }
    if (!hadHookOurs && !hasTopLevelOurs) {
      return { hadOurs: false, keptGroup: group };
    }
    if (keptHooks.length === 0) {
      return { hadOurs: true, keptGroup: null };
    }
    const nextGroup: Record<string, unknown> = { ...group, hooks: keptHooks };
    if (hasTopLevelOurs) {
      delete nextGroup.command;
    }
    return { hadOurs: true, keptGroup: nextGroup };
  }
  if (hasTopLevelOurs) {
    return { hadOurs: true, keptGroup: null };
  }
  return { hadOurs: false, keptGroup: group };
}

function mergeStructuredHooksJson(
  rawText: string | null,
  command: string,
  marker: string,
  events: readonly string[],
  toolMatcher: string,
  cleanupOnlyEvents: readonly string[] = [],
): HostConfigTransformResult {
  const parsedRes = parseJsonObjectOrEmpty(rawText);
  if (!parsedRes.ok) return parsedRes;
  const parsed = parsedRes.obj;
  if (parsed.hooks !== undefined && !isPlainObject(parsed.hooks)) {
    return { ok: false, error: "host_config_conflict" };
  }

  const existingHooks = isPlainObject(parsed.hooks) ? parsed.hooks : {};
  const nextHooks: Record<string, unknown> = { ...existingHooks };
  let hadOurs = false;

  for (let c = 0; c < cleanupOnlyEvents.length; c += 1) {
    const staleEvent = cleanupOnlyEvents[c]!;
    const rawList = existingHooks[staleEvent];
    if (rawList === undefined) continue;
    if (!Array.isArray(rawList)) {
      return { ok: false, error: "host_config_conflict" };
    }
    const kept: unknown[] = [];
    for (let i = 0; i < rawList.length; i += 1) {
      const stripped = stripMarkerFromRuleGroup(rawList[i], marker);
      if (stripped.hadOurs) {
        hadOurs = true;
      }
      if (stripped.keptGroup !== null) {
        kept.push(stripped.keptGroup);
      }
    }
    if (kept.length === 0) {
      delete nextHooks[staleEvent];
    } else {
      nextHooks[staleEvent] = kept;
    }
  }

  const hookEntry = { type: "command", command, timeout: 10 };
  for (let e = 0; e < events.length; e += 1) {
    const eventName = events[e]!;
    const rawEventList = existingHooks[eventName];
    if (rawEventList !== undefined && !Array.isArray(rawEventList)) {
      return { ok: false, error: "host_config_conflict" };
    }
    const existingList = Array.isArray(rawEventList) ? rawEventList : [];
    const kept: unknown[] = [];
    for (let i = 0; i < existingList.length; i += 1) {
      const stripped = stripMarkerFromRuleGroup(existingList[i], marker);
      if (stripped.hadOurs) {
        hadOurs = true;
      }
      if (stripped.keptGroup !== null) {
        kept.push(stripped.keptGroup);
      }
    }
    const nextGroup =
      eventName === "UserPromptSubmit"
        ? { hooks: [hookEntry] }
        : { matcher: toolMatcher, hooks: [hookEntry] };
    nextHooks[eventName] = [...kept, nextGroup];
  }

  const nextObj: Record<string, unknown> = { ...parsed, hooks: nextHooks };
  const nextText = `${JSON.stringify(nextObj, null, 2)}\n`;
  if (rawText !== null && nextText === rawText) {
    return { ok: true, nextText, change: "unchanged" };
  }
  return { ok: true, nextText, change: hadOurs ? "updated" : "added" };
}

function removeStructuredHooksJson(
  rawText: string | null,
  marker: string,
  events: readonly string[],
): HostConfigTransformResult {
  if (rawText === null) {
    return { ok: true, nextText: null, change: "unchanged" };
  }
  const parsedRes = parseJsonObjectOrEmpty(rawText);
  if (!parsedRes.ok) return parsedRes;
  const parsed = parsedRes.obj;
  if (parsed.hooks === undefined) {
    return { ok: true, nextText: rawText, change: "unchanged" };
  }
  if (!isPlainObject(parsed.hooks)) {
    return { ok: false, error: "host_config_conflict" };
  }

  const existingHooks = parsed.hooks;
  const nextHooks: Record<string, unknown> = { ...existingHooks };
  let hadOurs = false;

  for (let e = 0; e < events.length; e += 1) {
    const eventName = events[e]!;
    const rawEventList = existingHooks[eventName];
    if (rawEventList === undefined) continue;
    if (!Array.isArray(rawEventList)) {
      return { ok: false, error: "host_config_conflict" };
    }
    const kept: unknown[] = [];
    for (let i = 0; i < rawEventList.length; i += 1) {
      const stripped = stripMarkerFromRuleGroup(rawEventList[i], marker);
      if (stripped.hadOurs) {
        hadOurs = true;
      }
      if (stripped.keptGroup !== null) {
        kept.push(stripped.keptGroup);
      }
    }
    if (kept.length === 0) {
      delete nextHooks[eventName];
    } else {
      nextHooks[eventName] = kept;
    }
  }

  if (!hadOurs) {
    return { ok: true, nextText: rawText, change: "unchanged" };
  }

  const nextObj: Record<string, unknown> = { ...parsed };
  if (Object.keys(nextHooks).length === 0) {
    delete nextObj.hooks;
  } else {
    nextObj.hooks = nextHooks;
  }
  const nextText = `${JSON.stringify(nextObj, null, 2)}\n`;
  return { ok: true, nextText, change: "removed" };
}

function findStructuredHooksRegisteredCommand(
  rawText: string,
  marker: string,
  events: readonly string[],
): string | null {
  const parsedRes = parseJsonObjectOrEmpty(rawText);
  if (!parsedRes.ok || !isPlainObject(parsedRes.obj.hooks)) return null;
  const hooks = parsedRes.obj.hooks;
  for (let e = 0; e < events.length; e += 1) {
    const list = hooks[events[e]!];
    if (!Array.isArray(list)) continue;
    for (let i = 0; i < list.length; i += 1) {
      const group = list[i];
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) continue;
      for (let j = 0; j < group.hooks.length; j += 1) {
        const entry = group.hooks[j];
        if (isPlainObject(entry) && typeof entry.command === "string" && entry.command.includes(marker)) {
          return entry.command;
        }
      }
    }
  }
  return null;
}

// ---- Legacy Cursor (.cursor/hooks.json, version: 1, camelCase) --------------------------------

function mergeLegacyCursorHostConfig(
  rawText: string | null,
  command: string,
  marker: string,
): HostConfigTransformResult {
  const parsedRes = parseJsonObjectOrEmpty(rawText);
  if (!parsedRes.ok) return parsedRes;
  const parsed = parsedRes.obj;
  if (parsed.version !== undefined && parsed.version !== 1) {
    return { ok: false, error: "host_config_conflict" };
  }
  if (parsed.hooks !== undefined && !isPlainObject(parsed.hooks)) {
    return { ok: false, error: "host_config_conflict" };
  }

  const existingHooks = isPlainObject(parsed.hooks) ? parsed.hooks : {};
  const nextHooks: Record<string, unknown> = { ...existingHooks };
  let hadOurs = false;

  // Clean up stale Milestone Flow beforeSubmitPrompt entries from pre-R2 installs while keeping third-party hooks.
  const staleRaw = existingHooks.beforeSubmitPrompt;
  if (staleRaw !== undefined) {
    if (!Array.isArray(staleRaw)) {
      return { ok: false, error: "host_config_conflict" };
    }
    const keptStale: unknown[] = [];
    for (let i = 0; i < staleRaw.length; i += 1) {
      const item = staleRaw[i];
      if (isPlainObject(item) && typeof item.command === "string" && item.command.includes(marker)) {
        hadOurs = true;
      } else {
        keptStale.push(item);
      }
    }
    if (keptStale.length === 0) {
      delete nextHooks.beforeSubmitPrompt;
    } else {
      nextHooks.beforeSubmitPrompt = keptStale;
    }
  }

  const hookEntry = { command };
  for (let e = 0; e < LEGACY_CURSOR_EVENTS.length; e += 1) {
    const eventName = LEGACY_CURSOR_EVENTS[e]!;
    const rawEventList = existingHooks[eventName];
    if (rawEventList !== undefined && !Array.isArray(rawEventList)) {
      return { ok: false, error: "host_config_conflict" };
    }
    const existingList = Array.isArray(rawEventList) ? rawEventList : [];
    const kept: unknown[] = [];
    for (let i = 0; i < existingList.length; i += 1) {
      const item = existingList[i];
      if (isPlainObject(item) && typeof item.command === "string" && item.command.includes(marker)) {
        hadOurs = true;
      } else {
        kept.push(item);
      }
    }
    nextHooks[eventName] = [...kept, hookEntry];
  }

  const nextObj: Record<string, unknown> = { ...parsed, version: 1, hooks: nextHooks };
  const nextText = `${JSON.stringify(nextObj, null, 2)}\n`;
  if (rawText !== null && nextText === rawText) {
    return { ok: true, nextText, change: "unchanged" };
  }
  return { ok: true, nextText, change: hadOurs ? "updated" : "added" };
}

function removeLegacyCursorHostConfig(
  rawText: string | null,
  marker: string,
): HostConfigTransformResult {
  if (rawText === null) {
    return { ok: true, nextText: null, change: "unchanged" };
  }
  const parsedRes = parseJsonObjectOrEmpty(rawText);
  if (!parsedRes.ok) return parsedRes;
  const parsed = parsedRes.obj;
  if (parsed.hooks === undefined) {
    return { ok: true, nextText: rawText, change: "unchanged" };
  }
  if (!isPlainObject(parsed.hooks)) {
    return { ok: false, error: "host_config_conflict" };
  }

  const existingHooks = parsed.hooks;
  const nextHooks: Record<string, unknown> = { ...existingHooks };
  let hadOurs = false;

  for (let e = 0; e < LEGACY_CURSOR_CLEANUP_EVENTS.length; e += 1) {
    const eventName = LEGACY_CURSOR_CLEANUP_EVENTS[e]!;
    const rawEventList = existingHooks[eventName];
    if (rawEventList === undefined) continue;
    if (!Array.isArray(rawEventList)) {
      return { ok: false, error: "host_config_conflict" };
    }
    const kept: unknown[] = [];
    for (let i = 0; i < rawEventList.length; i += 1) {
      const item = rawEventList[i];
      if (isPlainObject(item) && typeof item.command === "string" && item.command.includes(marker)) {
        hadOurs = true;
      } else {
        kept.push(item);
      }
    }
    if (kept.length === 0) {
      delete nextHooks[eventName];
    } else {
      nextHooks[eventName] = kept;
    }
  }

  if (!hadOurs) {
    return { ok: true, nextText: rawText, change: "unchanged" };
  }

  const nextObj: Record<string, unknown> = { ...parsed };
  if (Object.keys(nextHooks).length === 0) {
    delete nextObj.hooks;
  } else {
    nextObj.hooks = nextHooks;
  }
  const nextText = `${JSON.stringify(nextObj, null, 2)}\n`;
  return { ok: true, nextText, change: "removed" };
}

function findLegacyCursorRegisteredCommand(rawText: string, marker: string): string | null {
  const parsedRes = parseJsonObjectOrEmpty(rawText);
  if (!parsedRes.ok || !isPlainObject(parsedRes.obj.hooks)) return null;
  const hooks = parsedRes.obj.hooks;
  for (let e = 0; e < LEGACY_CURSOR_CLEANUP_EVENTS.length; e += 1) {
    const list = hooks[LEGACY_CURSOR_CLEANUP_EVENTS[e]!];
    if (!Array.isArray(list)) continue;
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i];
      if (isPlainObject(item) && typeof item.command === "string" && item.command.includes(marker)) {
        return item.command;
      }
    }
  }
  return null;
}

// ---- OpenCode zero-dependency ESM plugin (.opencode/plugins/milestone-flow.js) ----------------

export interface OpenCodePluginRenderInput {
  readonly binPath: string;
  readonly hookConfigPath: string;
  readonly mfHome: string | null;
  readonly apiVersion?: 1 | 2;
}

export function renderOpenCodePluginShim(input: OpenCodePluginRenderInput): string {
  const binLit = JSON.stringify(input.binPath);
  const cfgLit = JSON.stringify(input.hookConfigPath);
  const homeLit = input.mfHome !== null ? JSON.stringify(input.mfHome) : "null";
  return [
    OPENCODE_PLUGIN_HEADER,
    "// Managed by milestone-flow. Re-run `milestone-flow install --host opencode --apply` or `uninstall`.",
    'import { spawn } from "node:child_process";',
    "",
    `const MF_BIN = ${binLit};`,
    `const MF_HOOK_CONFIG = ${cfgLit};`,
    `const MF_HOME = ${homeLit};`,
    "const MF_HOOK_TIMEOUT_MS = 10000;",
    "const MF_HOOK_MAX_STDOUT_BYTES = 256 * 1024;",
    "",
    "function isWinBatchFile(filePath) {",
    "  const low = filePath.toLowerCase();",
    '  return low.endsWith(".cmd") || low.endsWith(".bat");',
    "}",
    "",
    "function hasUnsafeComspecChars(raw) {",
    "  for (let i = 0; i < raw.length; i += 1) {",
    "    const code = raw.charCodeAt(i);",
    "    if (code <= 0x1f || code === 0x7f) return true;",
    '    const ch = raw[i];',
    '    if (ch === \'"\' || ch === "%" || ch === "!") return true;',
    "  }",
    "  return false;",
    "}",
    "",
    "function isDriveRootedWinPath(raw) {",
    "  if (raw.length < 3) return false;",
    "  const c0 = raw.charCodeAt(0);",
    "  const isLetter = (c0 >= 0x41 && c0 <= 0x5a) || (c0 >= 0x61 && c0 <= 0x7a);",
    '  return isLetter && raw[1] === ":" && raw[2] === "\\\\";',
    "}",
    "",
    "function lookupEnvCI(env, keyLower) {",
    "  for (const [k, v] of Object.entries(env)) {",
    '    if (k.toLowerCase() === keyLower && typeof v === "string" && v.trim().length > 0) {',
    "      return v.trim();",
    "    }",
    "  }",
    "  return null;",
    "}",
    "",
    "function resolveWinComspec(env) {",
    '  const raw = lookupEnvCI(env, "comspec");',
    "  if (",
    "    raw !== null &&",
    "    isDriveRootedWinPath(raw) &&",
    '    raw.toLowerCase().endsWith("\\\\cmd.exe") &&',
    "    !hasUnsafeComspecChars(raw) &&",
    '    !raw.split("\\\\").includes("..") &&',
    '    !raw.split("/").includes("..")',
    "  ) {",
    "    return raw;",
    "  }",
    '  const candRoot = lookupEnvCI(env, "systemroot") || lookupEnvCI(env, "windir");',
    "  let sysRoot =",
    "    candRoot !== null &&",
    "    isDriveRootedWinPath(candRoot) &&",
    "    !hasUnsafeComspecChars(candRoot) &&",
    '    !candRoot.split("\\\\").includes("..") &&',
    '    !candRoot.split("/").includes("..")',
    "      ? candRoot",
    '      : "C:\\\\Windows";',
    '  while (sysRoot.length > 3 && sysRoot.endsWith("\\\\")) {',
    "    sysRoot = sysRoot.slice(0, -1);",
    "  }",
    '  return `${sysRoot}\\\\System32\\\\cmd.exe`;',
    "}",
    "",
    "function invokeMilestoneFlowHook(payload) {",
    "  return new Promise((resolve) => {",
    "    let settled = false;",
    "    let exited = false;",
    "    let killTimer = null;",
    "    let forceKillTimer = null;",
    "    const clearForceKill = () => {",
    "      if (forceKillTimer !== null) {",
    "        clearTimeout(forceKillTimer);",
    "        forceKillTimer = null;",
    "      }",
    "    };",
    "    const markExited = () => {",
    "      exited = true;",
    "      clearForceKill();",
    "    };",
    "    const finish = (value) => {",
    "      if (settled) return;",
    "      settled = true;",
    "      if (killTimer !== null) {",
    "        clearTimeout(killTimer);",
    "        killTimer = null;",
    "      }",
    "      resolve(value);",
    "    };",
    "    try {",
    "      const env = MF_HOME !== null ? { ...process.env, MILESTONE_FLOW_HOME: MF_HOME } : process.env;",
    '      const args = ["hook", "opencode", "--config", MF_HOOK_CONFIG];',
    "      const opts = {",
    "        env,",
    "        shell: false,",
    "        windowsHide: true,",
    '        stdio: ["pipe", "pipe", "ignore"],',
    "      };",
    "      let child;",
    '      if (process.platform === "win32" && isWinBatchFile(MF_BIN)) {',
    '        const cmdLine = `"${MF_BIN}" hook opencode --config "${MF_HOOK_CONFIG}"`;',
    '        child = spawn(resolveWinComspec(env), ["/d", "/v:off", "/s", "/c", `"${cmdLine}"`], {',
    "          ...opts,",
    "          windowsVerbatimArguments: true,",
    "        });",
    "      } else {",
    "        child = spawn(MF_BIN, args, opts);",
    "      }",
    "      const chunks = [];",
    "      let stdoutBytes = 0;",
    "      let overflowed = false;",
    "      const stopChild = () => {",
    "        if (exited) return;",
    "        try {",
    "          child.stdout?.destroy();",
    "        } catch {",
    "          // Ignore stream destroy errors.",
    "        }",
    "        try {",
    "          child.stdin?.destroy();",
    "        } catch {",
    "          // Ignore stream destroy errors.",
    "        }",
    "        try {",
    "          child.kill();",
    "        } catch {",
    "          // Ignore kill errors.",
    "        }",
    "        if (forceKillTimer === null) {",
    "          forceKillTimer = setTimeout(() => {",
    "            forceKillTimer = null;",
    "            if (exited) return;",
    "            try {",
    '              child.kill("SIGKILL");',
    "            } catch {",
    "              // Ignore kill errors.",
    "            }",
    "          }, 500);",
    '          if (typeof forceKillTimer.unref === "function") forceKillTimer.unref();',
    "        }",
    "      };",
    "      killTimer = setTimeout(() => {",
    "        stopChild();",
    "        finish(null);",
    "      }, MF_HOOK_TIMEOUT_MS);",
    '      if (typeof killTimer.unref === "function") killTimer.unref();',
    '      if (child.stdout) {',
    '        child.stdout.on("data", (chunk) => {',
    "          if (overflowed || settled) return;",
    "          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);",
    "          if (stdoutBytes + buf.length > MF_HOOK_MAX_STDOUT_BYTES) {",
    "            overflowed = true;",
    "            stopChild();",
    "            finish(null);",
    "            return;",
    "          }",
    "          chunks.push(buf);",
    "          stdoutBytes += buf.length;",
    "        });",
    "      }",
    '      child.on("exit", markExited);',
    '      child.on("error", () => {',
    "        markExited();",
    "        finish(null);",
    "      });",
    '      child.on("close", (code, signal) => {',
    "        markExited();",
    "        if (overflowed || code !== 0 || signal !== null || stdoutBytes === 0) {",
    "          finish(null);",
    "          return;",
    "        }",
    "        try {",
    '          finish(JSON.parse(Buffer.concat(chunks, stdoutBytes).toString("utf8")));',
    "        } catch {",
    "          finish(null);",
    "        }",
    "      });",
    "      if (child.stdin) {",
    '        child.stdin.on("error", () => {});',
    '        child.stdin.end(JSON.stringify(payload), "utf8");',
    "      }",
    "    } catch {",
    "      markExited();",
    "      finish(null);",
    "    }",
    "  });",
    "}",
    "",
    ...(input.apiVersion === 2
      ? [
          "const MF_HOOK_MAX_TEXT_JSON_BYTES = 32 * 1024;",
          "const MF_HOOK_MAX_STDIN_BYTES = 512 * 1024;",
          'const MF_SIGNAL_AND_EXIT_KEYS = ["exit", "exitCode", "exit_code", "shellID", "background", "backgroundTaskId", "signal", "killed", "interrupted", "timedOut", "timeout", "aborted", "status"];',
          'const MF_OBJECT_AND_TEXT_KEYS = ["output", ...MF_SIGNAL_AND_EXIT_KEYS];',
          "",
          "function clipJsonUtf8Bytes(value, maxJsonBytes) {",
          '  if (typeof value !== "string") return undefined;',
          '  if (maxJsonBytes <= 2) return "";',
          '  if (Buffer.byteLength(JSON.stringify(value), "utf8") <= maxJsonBytes) return value;',
          "  let lo = 0;",
          "  let hi = Math.min(value.length, maxJsonBytes);",
          "  while (lo < hi) {",
          "    const mid = (lo + hi + 1) >>> 1;",
          '    if (Buffer.byteLength(JSON.stringify(value.slice(0, mid)), "utf8") <= maxJsonBytes) {',
          "      lo = mid;",
          "    } else {",
          "      hi = mid - 1;",
          "    }",
          "  }",
          "  if (lo > 0) {",
          "    const last = value.charCodeAt(lo - 1);",
          "    if (last >= 0xd800 && last <= 0xdbff) lo -= 1;",
          "  }",
          "  return value.slice(0, lo);",
          "}",
          "",
          "function pickSafeFields(obj, keys, maxTextJsonBytes) {",
          '  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return undefined;',
          "  const out = {};",
          "  let count = 0;",
          "  for (let i = 0; i < keys.length; i += 1) {",
          "    const k = keys[i];",
          "    if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;",
          "    const v = obj[k];",
          '    if (k === "output") {',
          '      if (typeof v === "string") {',
          "        out[k] = clipJsonUtf8Bytes(v, maxTextJsonBytes);",
          "        count += 1;",
          "      }",
          "      continue;",
          "    }",
          "    out[k] = v;",
          "    count += 1;",
          "  }",
          "  return count > 0 ? out : undefined;",
          "}",
          "",
          "function pickSafeShellArgs(rawArgs, maxCommandJsonBytes) {",
          '  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return {};',
          "  const out = {};",
          '  if (typeof rawArgs.command === "string") {',
          '    if (Buffer.byteLength(JSON.stringify(rawArgs.command), "utf8") > maxCommandJsonBytes) {',
          "      return null;",
          "    }",
          "    out.command = rawArgs.command;",
          "  }",
          '  if (rawArgs.workdir !== undefined) {',
          '    if (typeof rawArgs.workdir === "string" && Buffer.byteLength(JSON.stringify(rawArgs.workdir), "utf8") > 4096) {',
          "      return null;",
          "    }",
          "    out.workdir = rawArgs.workdir;",
          "  }",
          '  if (Object.prototype.hasOwnProperty.call(rawArgs, "run_in_background")) {',
          "    out.run_in_background = rawArgs.run_in_background;",
          "  }",
          '  if (Object.prototype.hasOwnProperty.call(rawArgs, "background")) {',
          "    out.background = rawArgs.background;",
          "  }",
          "  return out;",
          "}",
          "",
          "function extractBoundedContentText(content, maxTotalJsonBytes) {",
          "  if (!Array.isArray(content) || maxTotalJsonBytes <= 0) return undefined;",
          "  const parts = [];",
          "  let used = 0;",
          "  for (let i = 0; i < content.length && used < maxTotalJsonBytes; i += 1) {",
          "    const item = content[i];",
          '    if (!item || typeof item !== "object" || typeof item.text !== "string" || item.text.length === 0) continue;',
          "    const remain = maxTotalJsonBytes - used;",
          "    const piece = clipJsonUtf8Bytes(item.text, remain);",
          '    if (typeof piece !== "string" || piece.length === 0) break;',
          "    parts.push({ text: piece });",
          '    used += Buffer.byteLength(JSON.stringify(piece), "utf8");',
          "  }",
          "  return parts.length > 0 ? parts : undefined;",
          "}",
          "",
          "function buildBoundedToolAfterPayload(event, tool, cwd) {",
          "  const safeArgs = pickSafeShellArgs(event?.input ?? event?.args, 128 * 1024);",
          "  if (safeArgs === null) return null;",
          "  const rawRes = event?.result;",
          "  const rawOut = rawRes?.output;",
          "  const rawEventOut = event?.output;",
          "  const topSignals = pickSafeFields(event, MF_SIGNAL_AND_EXIT_KEYS, 0);",
          "  const resSignals = pickSafeFields(rawRes, MF_SIGNAL_AND_EXIT_KEYS, 0);",
          "  const budgets = [MF_HOOK_MAX_TEXT_JSON_BYTES, 16 * 1024, 4 * 1024, 0];",
          "  for (let b = 0; b < budgets.length; b += 1) {",
          "    const textCap = budgets[b];",
          "    const safeOut =",
          '      typeof rawOut === "string"',
          "        ? clipJsonUtf8Bytes(rawOut, textCap)",
          "        : pickSafeFields(rawOut, MF_OBJECT_AND_TEXT_KEYS, textCap);",
          "    const hasResOutText =",
          '      (typeof safeOut === "string" && safeOut.length > 0) ||',
          '      (safeOut !== undefined && typeof safeOut === "object" && typeof safeOut.output === "string" && safeOut.output.length > 0);',
          "    const safeEventOut =",
          '      typeof rawEventOut === "string"',
          "        ? hasResOutText ? undefined : clipJsonUtf8Bytes(rawEventOut, textCap)",
          "        : pickSafeFields(rawEventOut, hasResOutText ? MF_SIGNAL_AND_EXIT_KEYS : MF_OBJECT_AND_TEXT_KEYS, textCap);",
          "    const hasOutText =",
          "      hasResOutText ||",
          '      (typeof safeEventOut === "string" && safeEventOut.length > 0) ||',
          '      (safeEventOut !== undefined && typeof safeEventOut === "object" && typeof safeEventOut.output === "string" && safeEventOut.output.length > 0);',
          "    const safeResultMeta = pickSafeFields(",
          "      rawRes?.metadata,",
          "      hasOutText ? MF_SIGNAL_AND_EXIT_KEYS : MF_OBJECT_AND_TEXT_KEYS,",
          "      textCap,",
          "    );",
          '    const hasResMetaText = safeResultMeta !== undefined && typeof safeResultMeta.output === "string" && safeResultMeta.output.length > 0;',
          "    const safeEventMeta = pickSafeFields(",
          "      event?.metadata,",
          "      hasOutText || hasResMetaText ? MF_SIGNAL_AND_EXIT_KEYS : MF_OBJECT_AND_TEXT_KEYS,",
          "      textCap,",
          "    );",
          '    const hasAnyText = hasOutText || hasResMetaText || (safeEventMeta !== undefined && typeof safeEventMeta.output === "string" && safeEventMeta.output.length > 0);',
          "    const safeContent = !hasAnyText ? extractBoundedContentText(rawRes?.content, textCap) : undefined;",
          "    const safeResult =",
          "      resSignals !== undefined || safeOut !== undefined || safeResultMeta !== undefined || safeContent !== undefined",
          "        ? {",
          "            ...(resSignals ?? {}),",
          "            ...(safeOut !== undefined ? { output: safeOut } : {}),",
          "            ...(safeResultMeta !== undefined ? { metadata: safeResultMeta } : {}),",
          "            ...(safeContent !== undefined ? { content: safeContent } : {}),",
          "          }",
          "        : undefined;",
          "    const payload = {",
          '      event: "tool.execute.after",',
          "      sessionID: event?.sessionID ?? event?.session_id,",
          "      callID: event?.id ?? event?.callID ?? event?.call_id,",
          "      tool,",
          "      cwd,",
          "      args: safeArgs,",
          "      ...(topSignals ?? {}),",
          "      ...(safeEventOut !== undefined ? { output: safeEventOut } : {}),",
          "      ...(safeResult !== undefined ? { result: safeResult } : {}),",
          "      ...(safeEventMeta !== undefined ? { metadata: safeEventMeta } : {}),",
          "    };",
          '    if (Buffer.byteLength(JSON.stringify(payload), "utf8") <= MF_HOOK_MAX_STDIN_BYTES) {',
          "      return payload;",
          "    }",
          "  }",
          "  return null;",
          "}",
          "",
          "export default {",
          '  id: "milestone-flow",',
          "  async setup(ctx) {",
          "    const baseDir =",
          '      (typeof ctx?.location?.directory === "string" && ctx.location.directory) ||',
          '      (typeof ctx?.location?.project?.directory === "string" && ctx.location.project.directory) ||',
          '      (typeof ctx?.directory === "string" && ctx.directory) ||',
          '      (typeof ctx?.worktree === "string" && ctx.worktree) ||',
          '      "";',
          '    await ctx.session.hook("context", async (event) => {',
          "      try {",
          "        if (!event || !Array.isArray(event.system)) return;",
          "        const sessionID = event?.sessionID ?? event?.session_id;",
          "        const messageID = event?.messageID ?? event?.message_id;",
          "        const cwd =",
          '          (typeof event?.cwd === "string" && event.cwd) ||',
          '          (typeof event?.directory === "string" && event.directory) ||',
          "          baseDir;",
          "        const res = await invokeMilestoneFlowHook({",
          '          event: "session.context",',
          "          sessionID,",
          '          ...(messageID !== undefined ? { messageID } : {}),',
          "          cwd,",
          "        });",
          '        if (res && typeof res.additionalContext === "string" && res.additionalContext.length > 0) {',
          '          event.system.push({ type: "text", text: res.additionalContext });',
          "        }",
          "      } catch {",
          "        // Fail closed silently.",
          "      }",
          "    });",
          '    await ctx.tool.hook("execute.after", async (event) => {',
          "      try {",
          '        const tool = typeof event?.tool === "string" ? event.tool : "";',
          "        const low = tool.toLowerCase();",
          '        if (low !== "bash" && low !== "shell") return;',
          "        const cwd =",
          '          (typeof event?.cwd === "string" && event.cwd) ||',
          '          (typeof event?.directory === "string" && event.directory) ||',
          "          baseDir;",
          "        const payload = buildBoundedToolAfterPayload(event, tool, cwd);",
          "        if (payload !== null) {",
          "          await invokeMilestoneFlowHook(payload);",
          "        }",
          "      } catch {",
          "        // Fail closed silently.",
          "      }",
          "    });",
          "  },",
          "};",
          "",
        ]
      : [
          "export default async function milestoneFlowPlugin(ctx) {",
          "  const baseDir =",
          '    (typeof ctx?.directory === "string" && ctx.directory) ||',
          '    (typeof ctx?.worktree === "string" && ctx.worktree) ||',
          '    "";',
          "  return {",
          '    "experimental.chat.system.transform": async (input, output) => {',
          "      try {",
          "        if (!output || !Array.isArray(output.system)) return;",
          "        const sessionID = input?.sessionID ?? input?.session_id;",
          '        const cwd = (typeof input?.cwd === "string" && input.cwd) || baseDir;',
          "        const res = await invokeMilestoneFlowHook({",
          '          event: "experimental.chat.system.transform",',
          "          sessionID,",
          "          cwd,",
          "        });",
          '        if (res && typeof res.additionalContext === "string" && res.additionalContext.length > 0) {',
          "          output.system.push(res.additionalContext);",
          "        }",
          "      } catch {",
          "        // Fail closed silently.",
          "      }",
          "    },",
          '    "tool.execute.after": async (input, output) => {',
          "      try {",
          '        const tool = typeof input?.tool === "string" ? input.tool : "";',
          "        const low = tool.toLowerCase();",
          '        if (low !== "bash" && low !== "shell") return;',
          '        const cwd = (typeof input?.cwd === "string" && input.cwd) || baseDir;',
          "        await invokeMilestoneFlowHook({",
          '          event: "tool.execute.after",',
          "          sessionID: input?.sessionID ?? input?.session_id,",
          "          callID: input?.callID ?? input?.call_id,",
          "          tool,",
          "          cwd,",
          "          args: input?.args ?? {},",
          '          output: typeof output?.output === "string" ? output.output : undefined,',
          "          metadata: output?.metadata ?? undefined,",
          "          exit: output?.exit,",
          "          exitCode: output?.exitCode,",
          "          exit_code: output?.exit_code,",
          "          timeout: output?.timeout,",
          "        });",
          "      } catch {",
          "        // Fail closed silently.",
          "      }",
          "    },",
          "  };",
          "}",
          "",
        ]),
  ].join("\n");
}

export function isOwnedOpenCodePlugin(rawText: string, marker: string): boolean {
  const firstEol = rawText.indexOf("\n");
  const firstLine = firstEol === -1 ? rawText : rawText.slice(0, firstEol).replace("\r", "");
  if (firstLine !== OPENCODE_PLUGIN_HEADER) {
    return false;
  }
  const records = splitLinesPreservingEol(rawText);
  for (let i = 0; i < records.length; i += 1) {
    if (records[i]!.text === marker) {
      return true;
    }
  }
  return false;
}

/** Produce two same-length masked views of JS source without regex:
 * - `noComments`: comments replaced with spaces (preserving `\n`), string/template literals intact
 * - `codeOnly`: comments AND string/template literal interiors replaced with spaces (preserving quotes, `${`, `}`, & `\n`),
 *   tracking nested template literal interpolations (`${ ... }`) with an explicit brace-depth stack. */
function maskJsCommentsAndStringsForStructureCheck(src: string): {
  readonly noComments: string;
  readonly codeOnly: string;
} {
  const noComments: string[] = [];
  const codeOnly: string[] = [];
  const templateBraceDepths: number[] = [];
  let i = 0;
  const n = src.length;
  const maskSpan = (slice: string): string => {
    let masked = "";
    for (let k = 0; k < slice.length; k += 1) {
      masked += slice[k] === "\n" ? "\n" : " ";
    }
    return masked;
  };
  const scanTemplateChunk = (): void => {
    while (i < n) {
      const tc = src[i]!;
      if (tc === "\\") {
        const end = Math.min(n, i + 2);
        const seg = src.slice(i, end);
        noComments.push(seg);
        codeOnly.push(maskSpan(seg));
        i = end;
        continue;
      }
      if (tc === "`") {
        noComments.push("`");
        codeOnly.push("`");
        i += 1;
        templateBraceDepths.pop();
        return;
      }
      if (tc === "$" && i + 1 < n && src[i + 1] === "{") {
        noComments.push("${");
        codeOnly.push("${");
        i += 2;
        templateBraceDepths[templateBraceDepths.length - 1] = 1;
        return;
      }
      noComments.push(tc);
      codeOnly.push(tc === "\n" ? "\n" : " ");
      i += 1;
    }
  };

  while (i < n) {
    const ch = src[i]!;
    const next = i + 1 < n ? src[i + 1] : "";
    if (ch === '"' || ch === "'") {
      const q = ch;
      let j = i + 1;
      while (j < n) {
        if (src[j] === "\\") {
          j += 2;
          continue;
        }
        if (src[j] === q) {
          j += 1;
          break;
        }
        j += 1;
      }
      const rawLit = src.slice(i, j);
      noComments.push(rawLit);
      if (rawLit.length >= 2 && rawLit[rawLit.length - 1] === q) {
        codeOnly.push(q + maskSpan(rawLit.slice(1, -1)) + q);
      } else {
        codeOnly.push(q + maskSpan(rawLit.slice(1)));
      }
      i = j;
      continue;
    }
    if (ch === "`") {
      noComments.push("`");
      codeOnly.push("`");
      i += 1;
      templateBraceDepths.push(0);
      scanTemplateChunk();
      continue;
    }
    if (ch === "/" && next === "/") {
      let j = i + 2;
      while (j < n && src[j] !== "\n") {
        j += 1;
      }
      const masked = maskSpan(src.slice(i, j));
      noComments.push(masked);
      codeOnly.push(masked);
      i = j;
      continue;
    }
    if (ch === "/" && next === "*") {
      let j = i + 2;
      while (j + 1 < n && !(src[j] === "*" && src[j + 1] === "/")) {
        j += 1;
      }
      j = j + 1 < n ? j + 2 : n;
      const masked = maskSpan(src.slice(i, j));
      noComments.push(masked);
      codeOnly.push(masked);
      i = j;
      continue;
    }
    if (ch === "{" && templateBraceDepths.length > 0) {
      templateBraceDepths[templateBraceDepths.length - 1]! += 1;
      noComments.push("{");
      codeOnly.push("{");
      i += 1;
      continue;
    }
    if (ch === "}" && templateBraceDepths.length > 0) {
      const topIdx = templateBraceDepths.length - 1;
      const nextDepth = templateBraceDepths[topIdx]! - 1;
      templateBraceDepths[topIdx] = nextDepth;
      noComments.push("}");
      codeOnly.push("}");
      i += 1;
      if (nextDepth <= 0) {
        scanTemplateChunk();
      }
      continue;
    }
    noComments.push(ch);
    codeOnly.push(ch);
    i += 1;
  }
  return { noComments: noComments.join(""), codeOnly: codeOnly.join("") };
}

function findCodePrefixedMatch(
  noComments: string,
  codeOnly: string,
  fullNeedle: string,
  codePrefix: string,
  fromIndex: number,
): number {
  let cursor = fromIndex;
  while (cursor < noComments.length) {
    const idx = noComments.indexOf(fullNeedle, cursor);
    if (idx < 0) {
      return -1;
    }
    if (codeOnly.slice(idx, idx + codePrefix.length) === codePrefix) {
      return idx;
    }
    cursor = idx + 1;
  }
  return -1;
}

/** Match an object literal string property key (e.g. `"tool.execute.after":`) strictly in JS code tokens,
 * refusing occurrences inside comments, string values, `case "tool.execute.after":`, ternaries,
 * or non-property-key positions like `event: "tool.execute.after"`. */
function findCodeObjectKeyMatch(
  noComments: string,
  codeOnly: string,
  quotedKey: string,
  fromIndex: number,
): number {
  let cursor = fromIndex;
  while (cursor < noComments.length) {
    const idx = noComments.indexOf(quotedKey, cursor);
    if (idx < 0) {
      return -1;
    }
    const end = idx + quotedKey.length;
    if (codeOnly[idx] === quotedKey[0] && codeOnly[end - 1] === quotedKey[quotedKey.length - 1]) {
      let before = idx - 1;
      while (
        before >= 0 &&
        (codeOnly[before] === " " || codeOnly[before] === "\t" || codeOnly[before] === "\r" || codeOnly[before] === "\n")
      ) {
        before -= 1;
      }
      const prevCodeChar = before >= 0 ? codeOnly[before] : "";
      let after = end;
      while (
        after < codeOnly.length &&
        (codeOnly[after] === " " || codeOnly[after] === "\t" || codeOnly[after] === "\r" || codeOnly[after] === "\n")
      ) {
        after += 1;
      }
      if ((prevCodeChar === "{" || prevCodeChar === ",") && after < codeOnly.length && codeOnly[after] === ":") {
        return idx;
      }
    }
    cursor = idx + 1;
  }
  return -1;
}

/** Verify structural OpenCode plugin export API (default export + plugin ID + hook bindings in actual JS code tokens) without regex. */
export function hasValidOpenCodePluginStructure(rawText: string, isV2: boolean): boolean {
  const { noComments, codeOnly } = maskJsCommentsAndStringsForStructureCheck(rawText);
  if (isV2) {
    if (codeOnly.includes("export default async function milestoneFlowPlugin")) {
      return false;
    }
    const exportIdx = codeOnly.indexOf("export default {");
    if (exportIdx < 0) {
      return false;
    }
    const idIdx = findCodePrefixedMatch(noComments, codeOnly, 'id: "milestone-flow"', "id: ", exportIdx);
    if (idIdx < 0) {
      return false;
    }
    const setupIdx = codeOnly.indexOf("async setup(ctx)", idIdx);
    if (setupIdx < 0) {
      return false;
    }
    const ctxHookIdx = findCodePrefixedMatch(
      noComments,
      codeOnly,
      'ctx.session.hook("context"',
      "ctx.session.hook(",
      setupIdx,
    );
    const toolHookIdx = findCodePrefixedMatch(
      noComments,
      codeOnly,
      'ctx.tool.hook("execute.after"',
      "ctx.tool.hook(",
      setupIdx,
    );
    return ctxHookIdx > setupIdx && toolHookIdx > setupIdx;
  }
  const v2ExportIdx = codeOnly.indexOf("export default {");
  if (
    v2ExportIdx >= 0 &&
    findCodePrefixedMatch(noComments, codeOnly, 'id: "milestone-flow"', "id: ", v2ExportIdx) >= 0
  ) {
    return false;
  }
  const fnIdx = codeOnly.indexOf("export default async function milestoneFlowPlugin(ctx)");
  if (fnIdx < 0) {
    return false;
  }
  const sysIdx = findCodeObjectKeyMatch(
    noComments,
    codeOnly,
    '"experimental.chat.system.transform"',
    fnIdx,
  );
  const toolIdx = findCodeObjectKeyMatch(noComments, codeOnly, '"tool.execute.after"', fnIdx);
  return sysIdx > fnIdx && toolIdx > fnIdx;
}

function mergeOpenCodeHostConfig(
  rawText: string | null,
  marker: string,
  renderInput: OpenCodePluginRenderInput,
): HostConfigTransformResult {
  const nextText = renderOpenCodePluginShim(renderInput);
  if (rawText === null) {
    return { ok: true, nextText, change: "added" };
  }
  if (!isOwnedOpenCodePlugin(rawText, marker)) {
    return { ok: false, error: "host_config_conflict" };
  }
  if (rawText === nextText) {
    return { ok: true, nextText, change: "unchanged" };
  }
  return { ok: true, nextText, change: "updated" };
}

function removeOpenCodeHostConfig(
  rawText: string | null,
  marker: string,
): HostConfigTransformResult {
  if (rawText === null) {
    return { ok: true, nextText: null, change: "unchanged" };
  }
  if (!isOwnedOpenCodePlugin(rawText, marker)) {
    return { ok: false, error: "host_config_conflict" };
  }
  return { ok: true, nextText: null, change: "removed" };
}

export function findOpenCodeRegisteredBinaryPath(rawText: string, marker: string): string | null {
  if (!isOwnedOpenCodePlugin(rawText, marker)) {
    return null;
  }
  const prefix = "const MF_BIN = ";
  const records = splitLinesPreservingEol(rawText);
  for (let i = 0; i < records.length; i += 1) {
    const line = records[i]!.text;
    if (!line.startsWith(prefix) || !line.endsWith(";")) continue;
    const rawJson = line.slice(prefix.length, line.length - 1);
    try {
      const parsed: unknown = JSON.parse(rawJson);
      if (typeof parsed === "string" && parsed.length > 0) {
        return parsed;
      }
    } catch {
      return null;
    }
  }
  return null;
}

// ---- Codex line-preserving TOML blocks --------------------------------------------------------

interface LineRecord {
  readonly text: string;
  readonly eol: string;
}

function splitLinesPreservingEol(rawText: string): LineRecord[] {
  const out: LineRecord[] = [];
  let start = 0;
  for (let i = 0; i < rawText.length; i += 1) {
    if (rawText[i] === "\n") {
      if (i > start && rawText[i - 1] === "\r") {
        out.push({ text: rawText.slice(start, i - 1), eol: "\r\n" });
      } else {
        out.push({ text: rawText.slice(start, i), eol: "\n" });
      }
      start = i + 1;
    }
  }
  if (start < rawText.length) {
    out.push({ text: rawText.slice(start), eol: "" });
  }
  return out;
}

function joinLineRecords(records: readonly LineRecord[]): string {
  let out = "";
  for (let i = 0; i < records.length; i += 1) {
    out += records[i]!.text + records[i]!.eol;
  }
  return out;
}

function isInlineHooksAssignment(lineText: string): boolean {
  const trimmed = lineText.trimStart();
  if (!trimmed.startsWith("hooks")) return false;
  let idx = "hooks".length;
  while (idx < trimmed.length && (trimmed[idx] === " " || trimmed[idx] === "\t")) {
    idx += 1;
  }
  return idx < trimmed.length && trimmed[idx] === "=";
}

function codexBeginMarker(ns: string): string {
  return `# >>> milestone-flow ${ns} >>>`;
}

function codexEndMarker(ns: string): string {
  return `# <<< milestone-flow ${ns} <<<`;
}

function scanCodexLines(
  records: readonly LineRecord[],
  ns: string,
):
  | { readonly ok: true; readonly beginIdx: number; readonly endIdx: number }
  | { readonly ok: false; readonly error: "host_config_conflict" } {
  const beginMarker = codexBeginMarker(ns);
  const endMarker = codexEndMarker(ns);
  const beginIndices: number[] = [];
  const endIndices: number[] = [];

  for (let i = 0; i < records.length; i += 1) {
    const txt = records[i]!.text;
    if (isInlineHooksAssignment(txt)) {
      return { ok: false, error: "host_config_conflict" };
    }
    if (txt === beginMarker) beginIndices.push(i);
    if (txt === endMarker) endIndices.push(i);
  }

  if (beginIndices.length === 0 && endIndices.length === 0) {
    return { ok: true, beginIdx: -1, endIdx: -1 };
  }
  if (beginIndices.length !== 1 || endIndices.length !== 1) {
    return { ok: false, error: "host_config_conflict" };
  }
  const b = beginIndices[0]!;
  const e = endIndices[0]!;
  if (e < b) {
    return { ok: false, error: "host_config_conflict" };
  }
  return { ok: true, beginIdx: b, endIdx: e };
}

function buildCodexBlockRecords(ns: string, command: string): LineRecord[] {
  const cmdLit = JSON.stringify(command);
  const lines = [
    codexBeginMarker(ns),
    "[[hooks.UserPromptSubmit]]",
    "[[hooks.UserPromptSubmit.hooks]]",
    'type = "command"',
    `command = ${cmdLit}`,
    "timeout = 10",
    "",
    "[[hooks.PostToolUse]]",
    "[[hooks.PostToolUse.hooks]]",
    'type = "command"',
    `command = ${cmdLit}`,
    "timeout = 10",
    codexEndMarker(ns),
  ];
  return lines.map((text) => ({ text, eol: "\n" }));
}

function mergeCodexHostConfig(
  rawText: string | null,
  ns: string,
  command: string,
): HostConfigTransformResult {
  const block = buildCodexBlockRecords(ns, command);
  if (rawText === null || rawText.length === 0) {
    return { ok: true, nextText: joinLineRecords(block), change: "added" };
  }

  const records = splitLinesPreservingEol(rawText);
  const scan = scanCodexLines(records, ns);
  if (!scan.ok) return scan;

  let nextRecords: LineRecord[];
  const hadOurs = scan.beginIdx !== -1;
  if (hadOurs) {
    nextRecords = [
      ...records.slice(0, scan.beginIdx),
      ...block,
      ...records.slice(scan.endIdx + 1),
    ];
  } else {
    const prefix = [...records];
    const last = prefix[prefix.length - 1];
    if (last !== undefined && last.eol === "") {
      prefix[prefix.length - 1] = { text: last.text, eol: "\n" };
    }
    nextRecords = [...prefix, ...block];
  }

  const nextText = joinLineRecords(nextRecords);
  if (nextText === rawText) {
    return { ok: true, nextText, change: "unchanged" };
  }
  return { ok: true, nextText, change: hadOurs ? "updated" : "added" };
}

function removeCodexHostConfig(
  rawText: string | null,
  ns: string,
): HostConfigTransformResult {
  if (rawText === null) {
    return { ok: true, nextText: null, change: "unchanged" };
  }
  const records = splitLinesPreservingEol(rawText);
  const scan = scanCodexLines(records, ns);
  if (!scan.ok) return scan;
  if (scan.beginIdx === -1) {
    return { ok: true, nextText: rawText, change: "unchanged" };
  }
  const nextRecords = [
    ...records.slice(0, scan.beginIdx),
    ...records.slice(scan.endIdx + 1),
  ];
  return { ok: true, nextText: joinLineRecords(nextRecords), change: "removed" };
}

function findCodexRegisteredCommand(rawText: string, marker: string): string | null {
  const records = splitLinesPreservingEol(rawText);
  for (let i = 0; i < records.length; i += 1) {
    const trimmed = records[i]!.text.trim();
    if (!trimmed.startsWith("command")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const rhs = trimmed.slice(eqIdx + 1).trim();
    try {
      const val: unknown = JSON.parse(rhs);
      if (typeof val === "string" && val.includes(marker)) {
        return val;
      }
    } catch {
      // Ignore non-JSON TOML strings.
    }
  }
  return null;
}

// ---- AGY workspace hooks.json -----------------------------------------------------------------

function agyGroupHasMarker(group: unknown, marker: string): boolean {
  if (!isPlainObject(group)) return false;
  for (const val of Object.values(group)) {
    if (!Array.isArray(val)) continue;
    for (let i = 0; i < val.length; i += 1) {
      const item = val[i];
      if (isPlainObject(item) && typeof item.command === "string" && item.command.includes(marker)) {
        return true;
      }
    }
  }
  return false;
}

function mergeAgyHostConfig(
  rawText: string | null,
  commands: readonly string[],
  marker: string,
): HostConfigTransformResult {
  const parsedRes = parseJsonObjectOrEmpty(rawText);
  if (!parsedRes.ok) return parsedRes;
  const parsed = parsedRes.obj;

  let hadOurs = false;
  if (Object.prototype.hasOwnProperty.call(parsed, MILESTONE_FLOW_AGY_GROUP_KEY)) {
    const existingGroup = parsed[MILESTONE_FLOW_AGY_GROUP_KEY];
    if (!isPlainObject(existingGroup) || !agyGroupHasMarker(existingGroup, marker)) {
      return { ok: false, error: "host_config_conflict" };
    }
    hadOurs = true;
  }

  const nextObj: Record<string, unknown> = {
    ...parsed,
    [MILESTONE_FLOW_AGY_GROUP_KEY]: {
      PreInvocation: [{ type: "command", command: commands[0]!, timeout: 20 }],
      Stop: [{ type: "command", command: commands[1]!, timeout: 20 }],
    },
  };
  const nextText = `${JSON.stringify(nextObj, null, 2)}\n`;
  if (rawText !== null && nextText === rawText) {
    return { ok: true, nextText, change: "unchanged" };
  }
  return { ok: true, nextText, change: hadOurs ? "updated" : "added" };
}

function removeAgyHostConfig(
  rawText: string | null,
  marker: string,
): HostConfigTransformResult {
  if (rawText === null) {
    return { ok: true, nextText: null, change: "unchanged" };
  }
  const parsedRes = parseJsonObjectOrEmpty(rawText);
  if (!parsedRes.ok) return parsedRes;
  const parsed = parsedRes.obj;

  if (!Object.prototype.hasOwnProperty.call(parsed, MILESTONE_FLOW_AGY_GROUP_KEY)) {
    return { ok: true, nextText: rawText, change: "unchanged" };
  }
  const existingGroup = parsed[MILESTONE_FLOW_AGY_GROUP_KEY];
  if (!isPlainObject(existingGroup) || !agyGroupHasMarker(existingGroup, marker)) {
    return { ok: false, error: "host_config_conflict" };
  }

  const nextObj: Record<string, unknown> = { ...parsed };
  delete nextObj[MILESTONE_FLOW_AGY_GROUP_KEY];
  const nextText = `${JSON.stringify(nextObj, null, 2)}\n`;
  return { ok: true, nextText, change: "removed" };
}

function findAgyRegisteredCommand(rawText: string, marker: string): string | null {
  const parsedRes = parseJsonObjectOrEmpty(rawText);
  if (!parsedRes.ok) return null;
  const group = parsedRes.obj[MILESTONE_FLOW_AGY_GROUP_KEY];
  if (!isPlainObject(group)) return null;
  for (const ev of ["PreInvocation", "Stop"] as const) {
    const list = group[ev];
    if (!Array.isArray(list)) continue;
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i];
      if (isPlainObject(item) && typeof item.command === "string" && item.command.includes(marker)) {
        return item.command;
      }
    }
  }
  return null;
}

// ---- Public dispatch --------------------------------------------------------------------------

export function mergeHostConfig(input: {
  readonly host: SupportedHost;
  readonly rawText: string | null;
  readonly ns: string;
  readonly commands: readonly string[];
  readonly marker: string;
  readonly legacyCursor?: boolean;
  readonly openCodePlugin?: OpenCodePluginRenderInput;
}): HostConfigTransformResult {
  if (input.host === "claude-code") {
    return mergeStructuredHooksJson(input.rawText, input.commands[0]!, input.marker, CLAUDE_EVENTS, "Bash");
  }
  if (input.host === "codex") {
    return mergeCodexHostConfig(input.rawText, input.ns, input.commands[0]!);
  }
  if (input.host === "opencode") {
    if (input.openCodePlugin === undefined) {
      return { ok: false, error: "host_config_conflict" };
    }
    return mergeOpenCodeHostConfig(input.rawText, input.marker, input.openCodePlugin);
  }
  if (input.host === "grokbuild") {
    if (input.legacyCursor === true) {
      return mergeLegacyCursorHostConfig(input.rawText, input.commands[0]!, input.marker);
    }
    return mergeStructuredHooksJson(
      input.rawText,
      input.commands[0]!,
      input.marker,
      GROKBUILD_EVENTS,
      "Bash|Shell|run_terminal_command",
      ["UserPromptSubmit"],
    );
  }
  return mergeAgyHostConfig(input.rawText, input.commands, input.marker);
}

export function removeHostConfig(input: {
  readonly host: SupportedHost;
  readonly rawText: string | null;
  readonly ns: string;
  readonly marker: string;
  readonly legacyCursor?: boolean;
}): HostConfigTransformResult {
  if (input.host === "claude-code") {
    return removeStructuredHooksJson(input.rawText, input.marker, CLAUDE_EVENTS);
  }
  if (input.host === "codex") {
    return removeCodexHostConfig(input.rawText, input.ns);
  }
  if (input.host === "opencode") {
    return removeOpenCodeHostConfig(input.rawText, input.marker);
  }
  if (input.host === "grokbuild") {
    if (input.legacyCursor === true) {
      return removeLegacyCursorHostConfig(input.rawText, input.marker);
    }
    return removeStructuredHooksJson(input.rawText, input.marker, GROKBUILD_CLEANUP_EVENTS);
  }
  return removeAgyHostConfig(input.rawText, input.marker);
}

export function findRegisteredHostCommand(
  host: SupportedHost,
  rawText: string,
  marker: string,
  options?: { readonly legacyCursor?: boolean },
): string | null {
  if (host === "claude-code") {
    return findStructuredHooksRegisteredCommand(rawText, marker, CLAUDE_EVENTS);
  }
  if (host === "codex") {
    return findCodexRegisteredCommand(rawText, marker);
  }
  if (host === "opencode") {
    return findOpenCodeRegisteredBinaryPath(rawText, marker);
  }
  if (host === "grokbuild") {
    return options?.legacyCursor === true
      ? findLegacyCursorRegisteredCommand(rawText, marker)
      : findStructuredHooksRegisteredCommand(rawText, marker, GROKBUILD_EVENTS);
  }
  return findAgyRegisteredCommand(rawText, marker);
}
