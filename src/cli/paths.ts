// Path derivation, shell quoting, and command markers for the milestone-flow unified CLI.
// Isolated CLI paths (uses MILESTONE_FLOW_HOME, ~/.milestone-flow, mf-*) for clean coexistence with other tools.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { join } from "node:path";
import {
  defaultMilestoneFlowHome,
  MILESTONE_FLOW_HOME_ENV,
  resolveUserHome,
  workspaceProjectNamespace,
} from "../host/shared/storage-locator.ts";
import {
  canonicalizeExistingOrParent,
  hasControlChar,
  resolveNonSymlinkDirPath,
} from "../host/shared/trusted-paths.ts";

export const SUPPORTED_HOSTS = Object.freeze([
  "claude-code",
  "codex",
  "agy",
  "opencode",
  "grokbuild",
] as const);
export type SupportedHost = (typeof SUPPORTED_HOSTS)[number];

const HOST_SET = new Set<string>(SUPPORTED_HOSTS);

export function isSupportedHost(value: unknown): value is SupportedHost {
  return typeof value === "string" && HOST_SET.has(value);
}

/** Normalize CLI host identifiers, mapping the `cursor` alias onto canonical `grokbuild`. */
export function normalizeSupportedHost(value: unknown): SupportedHost | null {
  if (value === "cursor") {
    return "grokbuild";
  }
  return isSupportedHost(value) ? value : null;
}

/** Return true for hosts whose thin hooks run natively on Windows as well as POSIX. */
export function isWindowsSupportedHookHost(host: SupportedHost): boolean {
  return host === "opencode" || host === "grokbuild";
}

export { resolveUserHome, workspaceProjectNamespace };

export function resolveMilestoneFlowHome(
  env: Readonly<Record<string, string | undefined>>,
  userHome: string,
): string {
  return defaultMilestoneFlowHome(env, userHome);
}

export function isHomeEnvExplicitlySet(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const raw = env[MILESTONE_FLOW_HOME_ENV];
  return typeof raw === "string" && raw.length > 0;
}

export function hookConfigFilePath(mfHome: string, host: SupportedHost, ns: string): string {
  return join(mfHome, "config", `${host}-${ns}.json`);
}

export function auditLogFilePath(mfHome: string, host: SupportedHost, ns: string): string {
  return join(mfHome, "logs", `${host}-${ns}.jsonl`);
}

export function agyStateDirPath(mfHome: string, ns: string): string {
  return join(mfHome, "state", `agy-${ns}`);
}

export function mcpConfigFilePath(mfHome: string): string {
  return join(mfHome, "config", "mcp.json");
}

export function defaultBinaryFilePath(mfHome: string, platform: string = process.platform): string {
  const name = platform === "win32" ? "milestone-flow.exe" : "milestone-flow";
  return join(mfHome, "bin", name);
}

export function defaultAgyDataDir(userHome: string, agyVersion: string): string | null {
  const canonHome = canonicalizeExistingOrParent(userHome);
  if (canonHome === null) {
    return null;
  }
  const folder = agyVersion.startsWith("1.") ? "antigravity-cli" : "antigravity";
  return join(canonHome, ".gemini", folder);
}

export function resolveCodexHomeDir(
  env: Readonly<Record<string, string | undefined>>,
  userHome: string,
): string | null {
  const raw = env.CODEX_HOME;
  if (typeof raw === "string" && raw.length > 0) {
    return resolveNonSymlinkDirPath(raw);
  }
  const canonHome = canonicalizeExistingOrParent(userHome);
  if (canonHome === null) {
    return null;
  }
  return resolveNonSymlinkDirPath(join(canonHome, ".codex"));
}

export function legacyOpenCodePluginPath(realWorkspace: string): string {
  return join(realWorkspace, ".opencode", "plugins", "milestone-flow", "index.js");
}

export function resolveHostConfigPath(
  host: SupportedHost,
  realWorkspace: string,
  env: Readonly<Record<string, string | undefined>>,
  userHome: string,
  options?: { readonly legacyCursor?: boolean },
): string | null {
  if (host === "claude-code") {
    const rawClaudeDir = env.CLAUDE_CONFIG_DIR;
    if (typeof rawClaudeDir === "string" && rawClaudeDir.length > 0) {
      const dir = resolveNonSymlinkDirPath(rawClaudeDir);
      return dir !== null ? join(dir, "settings.json") : null;
    }
    const canonHome = canonicalizeExistingOrParent(userHome);
    if (canonHome === null) {
      return null;
    }
    const defaultDir = resolveNonSymlinkDirPath(join(canonHome, ".claude"));
    return defaultDir !== null ? join(defaultDir, "settings.json") : null;
  }
  if (host === "codex") {
    const codexHome = resolveCodexHomeDir(env, userHome);
    return codexHome !== null ? join(codexHome, "config.toml") : null;
  }
  if (host === "opencode") {
    return join(realWorkspace, ".opencode", "plugins", "milestone-flow.js");
  }
  if (host === "grokbuild") {
    return options?.legacyCursor === true
      ? join(realWorkspace, ".cursor", "hooks.json")
      : join(realWorkspace, ".grok", "hooks", "milestone-flow.json");
  }
  return join(realWorkspace, ".agents", "hooks.json");
}

function isSafeBareChar(code: number): boolean {
  // A-Z, a-z, 0-9, '/', '.', '_', '-'
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x2f ||
    code === 0x2e ||
    code === 0x5f ||
    code === 0x2d
  );
}

/** Quote a path for POSIX sh execution; rejects single quotes and control characters. */
export function shellQuotePath(rawPath: string): string | null {
  if (typeof rawPath !== "string" || rawPath.length === 0 || hasControlChar(rawPath)) {
    return null;
  }
  let bareSafe = true;
  for (let i = 0; i < rawPath.length; i += 1) {
    const ch = rawPath[i]!;
    if (ch === "'") {
      return null;
    }
    if (!isSafeBareChar(rawPath.charCodeAt(i))) {
      bareSafe = false;
    }
  }
  return bareSafe ? rawPath : `'${rawPath}'`;
}

const WINDOWS_UNSAFE_QUOTE_CHARS = new Set<string>([
  '"',
  "'",
  "%",
  "!",
  "&",
  "|",
  "<",
  ">",
  "^",
  ";",
  "`",
  "$",
]);

/** Quote a path for Windows hook command execution; rejects shell/batch metacharacters and trailing backslash. */
export function windowsDoubleQuotePath(rawPath: string): string | null {
  if (typeof rawPath !== "string" || rawPath.length === 0 || hasControlChar(rawPath)) {
    return null;
  }
  if (rawPath.endsWith("\\")) {
    return null;
  }
  for (let i = 0; i < rawPath.length; i += 1) {
    if (WINDOWS_UNSAFE_QUOTE_CHARS.has(rawPath[i]!)) {
      return null;
    }
  }
  return `"${rawPath}"`;
}

/** Validate that a path can be safely passed through cmd.exe /d /v:off /s /c when wrapping .cmd/.bat on Windows. */
export function isWindowsBatchSafePath(rawPath: string): boolean {
  return windowsDoubleQuotePath(rawPath) !== null;
}

export function isWindowsBatchFilePath(rawPath: string): boolean {
  const low = rawPath.toLowerCase();
  return low.endsWith(".cmd") || low.endsWith(".bat");
}

export function openCodeConfigLineMarker(hookConfigPath: string): string {
  return `const MF_HOOK_CONFIG = ${JSON.stringify(hookConfigPath)};`;
}

export interface BuiltHookCommands {
  readonly marker: string;
  readonly commands: readonly string[];
}

export function buildHookCommands(input: {
  readonly host: SupportedHost;
  readonly binPath: string;
  readonly hookConfigPath: string;
  readonly mfHome: string;
  readonly includeHomeEnv: boolean;
  readonly platform?: string;
}): BuiltHookCommands | null {
  const effPlatform = input.platform !== undefined ? input.platform : process.platform;

  if (input.host === "opencode") {
    if (
      typeof input.binPath !== "string" ||
      input.binPath.length === 0 ||
      hasControlChar(input.binPath) ||
      typeof input.hookConfigPath !== "string" ||
      input.hookConfigPath.length === 0 ||
      hasControlChar(input.hookConfigPath) ||
      (input.includeHomeEnv &&
        (typeof input.mfHome !== "string" || input.mfHome.length === 0 || hasControlChar(input.mfHome)))
    ) {
      return null;
    }
    if (effPlatform === "win32" && isWindowsBatchFilePath(input.binPath)) {
      if (!isWindowsBatchSafePath(input.binPath) || !isWindowsBatchSafePath(input.hookConfigPath)) {
        return null;
      }
    }
    const marker = openCodeConfigLineMarker(input.hookConfigPath);
    const displayCmd =
      effPlatform === "win32"
        ? `"${input.binPath}" hook opencode --config "${input.hookConfigPath}"`
        : `${input.binPath} hook opencode --config ${input.hookConfigPath}`;
    return {
      marker,
      commands: [displayCmd],
    };
  }

  if (input.host === "grokbuild" && effPlatform === "win32") {
    const qBin = windowsDoubleQuotePath(input.binPath);
    const qCfg = windowsDoubleQuotePath(input.hookConfigPath);
    if (qBin === null || qCfg === null) {
      return null;
    }
    const marker = ` hook grokbuild --config ${qCfg}`;
    return {
      marker,
      commands: [`${qBin}${marker}`],
    };
  }

  const qBin = shellQuotePath(input.binPath);
  const qCfg = shellQuotePath(input.hookConfigPath);
  if (qBin === null || qCfg === null) {
    return null;
  }
  let prefix = "";
  if (input.includeHomeEnv) {
    const qHome = shellQuotePath(input.mfHome);
    if (qHome === null) {
      return null;
    }
    prefix = `${MILESTONE_FLOW_HOME_ENV}=${qHome} `;
  }
  const marker = ` hook ${input.host} --config ${qCfg}`;
  const base = `${prefix}${qBin}${marker}`;
  if (input.host === "agy") {
    return {
      marker,
      commands: [`${base} --event PreInvocation`, `${base} --event Stop`],
    };
  }
  return {
    marker,
    commands: [base],
  };
}

/** Extract the binary path token from a registered hook command (supports POSIX single-quote, Windows double-quote, and bare paths). */
export function extractBinaryPathFromCommand(command: string): string | null {
  if (typeof command !== "string") return null;
  let rest = command.trimStart();
  const envPrefix = `${MILESTONE_FLOW_HOME_ENV}=`;
  if (rest.startsWith(envPrefix)) {
    rest = rest.slice(envPrefix.length);
    if (rest.startsWith("'")) {
      const endQuote = rest.indexOf("'", 1);
      if (endQuote === -1) return null;
      rest = rest.slice(endQuote + 1).trimStart();
    } else if (rest.startsWith('"')) {
      const endQuote = rest.indexOf('"', 1);
      if (endQuote === -1) return null;
      rest = rest.slice(endQuote + 1).trimStart();
    } else {
      const spaceIdx = rest.indexOf(" ");
      if (spaceIdx === -1) return null;
      rest = rest.slice(spaceIdx + 1).trimStart();
    }
  }
  if (rest.length === 0) return null;
  if (rest.startsWith("'")) {
    const endQuote = rest.indexOf("'", 1);
    if (endQuote <= 1) return null;
    return rest.slice(1, endQuote);
  }
  if (rest.startsWith('"')) {
    const endQuote = rest.indexOf('"', 1);
    if (endQuote <= 1) return null;
    return rest.slice(1, endQuote);
  }
  const spaceIdx = rest.indexOf(" ");
  return spaceIdx === -1 ? rest : rest.slice(0, spaceIdx);
}
