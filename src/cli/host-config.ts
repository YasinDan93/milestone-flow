// Host configuration merge, removal, and registration inspection for milestone-flow.
// Handles Claude Code JSON, Codex line-preserving TOML blocks, and AGY workspace hooks JSON.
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
export const MILESTONE_FLOW_AGY_GROUP_KEY = "milestone-flow";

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

// ---- Claude Code ------------------------------------------------------------------------------

function claudeGroupContainsMarker(group: unknown, marker: string): boolean {
  if (!isPlainObject(group)) return false;
  if (typeof group.command === "string" && group.command.includes(marker)) return true;
  if (!Array.isArray(group.hooks)) return false;
  for (let i = 0; i < group.hooks.length; i += 1) {
    const item = group.hooks[i];
    if (isPlainObject(item) && typeof item.command === "string" && item.command.includes(marker)) {
      return true;
    }
  }
  return false;
}

function mergeClaudeHostConfig(
  rawText: string | null,
  command: string,
  marker: string,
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

  const hookEntry = { type: "command", command, timeout: 10 };
  for (let e = 0; e < CLAUDE_EVENTS.length; e += 1) {
    const eventName = CLAUDE_EVENTS[e]!;
    const rawEventList = existingHooks[eventName];
    if (rawEventList !== undefined && !Array.isArray(rawEventList)) {
      return { ok: false, error: "host_config_conflict" };
    }
    const existingList = Array.isArray(rawEventList) ? rawEventList : [];
    const kept: unknown[] = [];
    for (let i = 0; i < existingList.length; i += 1) {
      const group = existingList[i];
      if (claudeGroupContainsMarker(group, marker)) {
        hadOurs = true;
      } else {
        kept.push(group);
      }
    }
    const nextGroup =
      eventName === "UserPromptSubmit"
        ? { hooks: [hookEntry] }
        : { matcher: "Bash", hooks: [hookEntry] };
    nextHooks[eventName] = [...kept, nextGroup];
  }

  const nextObj: Record<string, unknown> = { ...parsed, hooks: nextHooks };
  const nextText = `${JSON.stringify(nextObj, null, 2)}\n`;
  if (rawText !== null && nextText === rawText) {
    return { ok: true, nextText, change: "unchanged" };
  }
  return { ok: true, nextText, change: hadOurs ? "updated" : "added" };
}

function removeClaudeHostConfig(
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

  for (let e = 0; e < CLAUDE_EVENTS.length; e += 1) {
    const eventName = CLAUDE_EVENTS[e]!;
    const rawEventList = existingHooks[eventName];
    if (rawEventList === undefined) continue;
    if (!Array.isArray(rawEventList)) {
      return { ok: false, error: "host_config_conflict" };
    }
    const kept: unknown[] = [];
    for (let i = 0; i < rawEventList.length; i += 1) {
      const group = rawEventList[i];
      if (claudeGroupContainsMarker(group, marker)) {
        hadOurs = true;
      } else {
        kept.push(group);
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

function findClaudeRegisteredCommand(rawText: string, marker: string): string | null {
  const parsedRes = parseJsonObjectOrEmpty(rawText);
  if (!parsedRes.ok || !isPlainObject(parsedRes.obj.hooks)) return null;
  const hooks = parsedRes.obj.hooks;
  for (let e = 0; e < CLAUDE_EVENTS.length; e += 1) {
    const list = hooks[CLAUDE_EVENTS[e]!];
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
}): HostConfigTransformResult {
  if (input.host === "claude-code") {
    return mergeClaudeHostConfig(input.rawText, input.commands[0]!, input.marker);
  }
  if (input.host === "codex") {
    return mergeCodexHostConfig(input.rawText, input.ns, input.commands[0]!);
  }
  return mergeAgyHostConfig(input.rawText, input.commands, input.marker);
}

export function removeHostConfig(input: {
  readonly host: SupportedHost;
  readonly rawText: string | null;
  readonly ns: string;
  readonly marker: string;
}): HostConfigTransformResult {
  if (input.host === "claude-code") {
    return removeClaudeHostConfig(input.rawText, input.marker);
  }
  if (input.host === "codex") {
    return removeCodexHostConfig(input.rawText, input.ns);
  }
  return removeAgyHostConfig(input.rawText, input.marker);
}

export function findRegisteredHostCommand(
  host: SupportedHost,
  rawText: string,
  marker: string,
): string | null {
  if (host === "claude-code") {
    return findClaudeRegisteredCommand(rawText, marker);
  }
  if (host === "codex") {
    return findCodexRegisteredCommand(rawText, marker);
  }
  return findAgyRegisteredCommand(rawText, marker);
}
