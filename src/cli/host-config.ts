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
