// Offline, read-only host CLI detection for `milestone-flow setup`.
// Zero model calls, zero workspace binary execution, purely erasable TypeScript, zero regex literals.

import { spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, posix, win32 } from "node:path";
import {
  parseAgyAutonomousVersion,
  parseClaudeAutonomousVersion,
  parseCodexAutonomousVersion,
  parseGrokAutonomousVersion,
  parseOpenCodeAutonomousVersion,
} from "../adapters/autonomous-version-matrix.ts";
import { assessAgyVersion } from "../host/agy/version-matrix.ts";
import { assessClaudeCodeVersion } from "../host/claude-code/version-matrix.ts";
import { assessCodexVersion } from "../host/codex/version-matrix.ts";
import { assessGrokBuildVersion } from "../host/grokbuild/version-matrix.ts";
import { assessOpenCodeVersion } from "../host/opencode/version-matrix.ts";
import {
  isEqualOrWithin,
  isEqualOrWithinPhysical,
  isPathInAnyRoot,
} from "../host/shared/trusted-paths.ts";
import {
  isWindowsBatchFilePath,
  isWindowsBatchSafePath,
  resolveUserHome,
  type SupportedHost,
} from "./paths.ts";

export interface DetectedHostInfo {
  readonly host: SupportedHost;
  readonly installed: boolean;
  readonly executablePath: string | null;
  readonly version: string | null;
  readonly versionSupported: boolean;
  readonly source: "path" | "known_location" | "app_bundle" | "none";
}

export type HostProbeFn = (input: {
  readonly host: SupportedHost;
  readonly realWorkspace: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots: readonly string[];
  readonly platform: string;
}) => DetectedHostInfo;

const MACOS_OPENCODE_APP_CLI = "/Applications/OpenCode.app/Contents/Resources/opencode-cli";
const MACOS_OPENCODE_APP_VERSION_FILE =
  "/Applications/OpenCode.app/Contents/Resources/opencode-cli.version";

function firstNonEmptyLine(text: string): string | null {
  let start = 0;
  for (let i = 0; i <= text.length; i += 1) {
    if (i === text.length || text[i] === "\n") {
      let line = text.slice(start, i);
      if (line.endsWith("\r")) {
        line = line.slice(0, -1);
      }
      const trimmed = line.trim();
      if (trimmed.length > 0 && !trimmed.toUpperCase().startsWith("WARNING:")) {
        return trimmed;
      }
      start = i + 1;
    }
  }
  return null;
}

function hasUnsafeComspecChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
    const ch = raw[i]!;
    if (ch === '"' || ch === "%" || ch === "!") return true;
  }
  return false;
}

function isDriveRootedWinPath(raw: string): boolean {
  if (raw.length < 3) return false;
  const c0 = raw.charCodeAt(0);
  const isLetter = (c0 >= 0x41 && c0 <= 0x5a) || (c0 >= 0x61 && c0 <= 0x7a);
  return isLetter && raw[1] === ":" && raw[2] === "\\";
}

function lookupEnvCI(
  env: Readonly<Record<string, string | undefined>>,
  keyLower: string,
): string | null {
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === keyLower && typeof v === "string" && v.trim().length > 0) {
      return v.trim();
    }
  }
  return null;
}

function resolveWinComspec(env: Readonly<Record<string, string | undefined>>): string {
  const raw = lookupEnvCI(env, "comspec");
  if (
    raw !== null &&
    isDriveRootedWinPath(raw) &&
    raw.toLowerCase().endsWith("\\cmd.exe") &&
    !hasUnsafeComspecChars(raw) &&
    !raw.split("\\").includes("..") &&
    !raw.split("/").includes("..")
  ) {
    return raw;
  }
  const candRoot = lookupEnvCI(env, "systemroot") ?? lookupEnvCI(env, "windir");
  let sysRoot =
    candRoot !== null &&
    isDriveRootedWinPath(candRoot) &&
    !hasUnsafeComspecChars(candRoot) &&
    !candRoot.split("\\").includes("..") &&
    !candRoot.split("/").includes("..")
      ? candRoot
      : "C:\\Windows";
  while (sysRoot.length > 3 && sysRoot.endsWith("\\")) {
    sysRoot = sysRoot.slice(0, -1);
  }
  return `${sysRoot}\\System32\\cmd.exe`;
}

function isExecutableFileOutsideWorkspace(
  candidate: string,
  realWorkspace: string,
  forbiddenRoots: readonly string[],
  platform: string,
): string | null {
  if (!isAbsolute(candidate)) {
    return null;
  }
  try {
    const resolved = realpathSync(candidate);
    const st = lstatSync(resolved);
    if (!st.isFile()) {
      return null;
    }
    if (
      isEqualOrWithin(resolved, realWorkspace) ||
      isEqualOrWithinPhysical(resolved, realWorkspace) ||
      isPathInAnyRoot(resolved, forbiddenRoots)
    ) {
      return null;
    }
    if (platform !== "win32") {
      accessSync(resolved, constants.X_OK);
    }
    return resolved;
  } catch {
    return null;
  }
}

function binaryNamesForHost(host: SupportedHost, platform: string): readonly string[] {
  const base =
    host === "claude-code"
      ? ["claude"]
      : host === "codex"
        ? ["codex"]
        : host === "agy"
          ? ["agy"]
          : host === "grokbuild"
            ? ["grok"]
            : ["opencode"];
  if (platform !== "win32") {
    return base;
  }
  const out: string[] = [];
  for (let i = 0; i < base.length; i += 1) {
    const name = base[i]!;
    out.push(`${name}.exe`, `${name}.cmd`, `${name}.bat`, name);
  }
  return out;
}

interface ResolvedCandidate {
  readonly path: string;
  readonly source: "path" | "known_location" | "app_bundle";
}

function isPathOutsideWorkspaceAndForbidden(
  candidatePath: string,
  realWorkspace: string,
  forbiddenRoots: readonly string[],
): boolean {
  if (!isAbsolute(candidatePath)) {
    return false;
  }
  if (
    isEqualOrWithin(candidatePath, realWorkspace) ||
    isEqualOrWithinPhysical(candidatePath, realWorkspace) ||
    isPathInAnyRoot(candidatePath, forbiddenRoots)
  ) {
    return false;
  }
  try {
    const resolved = realpathSync(candidatePath);
    if (
      isEqualOrWithin(resolved, realWorkspace) ||
      isEqualOrWithinPhysical(resolved, realWorkspace) ||
      isPathInAnyRoot(resolved, forbiddenRoots)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function sanitizeProbePathDirs(
  rawPath: string | null,
  realWorkspace: string,
  forbiddenRoots: readonly string[],
  platform: string,
): readonly string[] {
  if (!rawPath) {
    return [];
  }
  const sep = platform === "win32" ? ";" : ":";
  const entries = rawPath.split(sep);
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < entries.length; i += 1) {
    let dir = entries[i]!.trim();
    if (platform === "win32" && dir.length >= 2 && dir.startsWith('"') && dir.endsWith('"')) {
      dir = dir.slice(1, -1).trim();
    }
    if (!dir || !isAbsolute(dir)) {
      continue;
    }
    if (!isPathOutsideWorkspaceAndForbidden(dir, realWorkspace, forbiddenRoots)) {
      continue;
    }
    try {
      const realDir = realpathSync(dir);
      const st = statSync(realDir);
      if (!st.isDirectory()) {
        continue;
      }
      if (!seen.has(realDir)) {
        seen.add(realDir);
        out.push(realDir);
      }
    } catch {
      continue;
    }
  }
  return out;
}

function readShebangTokens(executablePath: string): readonly string[] | null {
  let fd = -1;
  try {
    fd = openSync(executablePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const buf = Buffer.alloc(256);
    const n = readSync(fd, buf, 0, buf.length, 0);
    if (n < 2 || buf[0] !== 0x23 || buf[1] !== 0x21) {
      return null;
    }
    let end = n;
    for (let i = 2; i < n; i += 1) {
      if (buf[i] === 0x0a || buf[i] === 0x0d) {
        end = i;
        break;
      }
    }
    const line = buf.subarray(2, end).toString("utf8").trim();
    if (line.length === 0) {
      return [];
    }
    const tokens: string[] = [];
    let start = -1;
    for (let i = 0; i <= line.length; i += 1) {
      const ws = i === line.length || line[i] === " " || line[i] === "\t";
      if (!ws && start < 0) {
        start = i;
      } else if (ws && start >= 0) {
        tokens.push(line.slice(start, i));
        start = -1;
      }
    }
    return tokens;
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function isShebangInterpreterSafe(
  executablePath: string,
  sanitizedPathDirs: readonly string[],
  realWorkspace: string,
  forbiddenRoots: readonly string[],
  platform: string,
): boolean {
  if (platform === "win32") {
    return true;
  }
  const tokens = readShebangTokens(executablePath);
  if (tokens === null) {
    return true;
  }
  if (tokens.length === 0) {
    return false;
  }
  const interp = tokens[0]!;
  const resolvedInterp = isExecutableFileOutsideWorkspace(
    interp,
    realWorkspace,
    forbiddenRoots,
    platform,
  );
  if (resolvedInterp === null) {
    return false;
  }
  if (basename(resolvedInterp) === "env") {
    let targetProg: string | null = null;
    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok === "--") {
        targetProg = i + 1 < tokens.length ? tokens[i + 1]! : null;
        break;
      }
      if (tok.startsWith("-")) {
        continue;
      }
      if (tok.includes("=") && !tok.startsWith("/")) {
        continue;
      }
      targetProg = tok;
      break;
    }
    if (targetProg === null) {
      return false;
    }
    if (targetProg.includes("/")) {
      return (
        isExecutableFileOutsideWorkspace(targetProg, realWorkspace, forbiddenRoots, platform) !==
        null
      );
    }
    const pathJoin = platform === "win32" ? win32.join : posix.join;
    for (let d = 0; d < sanitizedPathDirs.length; d += 1) {
      const candidate = pathJoin(sanitizedPathDirs[d]!, targetProg);
      try {
        lstatSync(candidate);
      } catch {
        continue;
      }
      return (
        isExecutableFileOutsideWorkspace(candidate, realWorkspace, forbiddenRoots, platform) !==
        null
      );
    }
    return false;
  }
  return true;
}

/** Pure target-platform list of known installation paths for a host CLI (zero filesystem I/O, zero regex). */
export function knownHostExecutableCandidates(
  host: SupportedHost,
  env: Readonly<Record<string, string | undefined>>,
  platform: string,
): readonly { readonly path: string; readonly source: "known_location" | "app_bundle" }[] {
  const pathJoin = platform === "win32" ? win32.join : posix.join;
  const userHome = resolveUserHome(env);
  const knownLocations: Array<{ readonly path: string; readonly source: "known_location" | "app_bundle" }> = [];
  if (host === "opencode") {
    knownLocations.push(
      { path: pathJoin(userHome, ".opencode", "bin", platform === "win32" ? "opencode.exe" : "opencode"), source: "known_location" },
      { path: pathJoin(userHome, ".local", "bin", platform === "win32" ? "opencode.exe" : "opencode"), source: "known_location" },
    );
    if (platform === "win32") {
      const localAppData = lookupEnvCI(env, "localappdata");
      if (localAppData !== null) {
        knownLocations.push(
          { path: pathJoin(localAppData, "Programs", "OpenCode", "resources", "opencode-cli.exe"), source: "app_bundle" },
          { path: pathJoin(localAppData, "OpenCode", "resources", "opencode-cli.exe"), source: "app_bundle" },
          { path: pathJoin(localAppData, "OpenCode", "opencode.exe"), source: "known_location" },
        );
      }
      const programFiles = lookupEnvCI(env, "programfiles");
      if (programFiles !== null) {
        knownLocations.push(
          { path: pathJoin(programFiles, "OpenCode", "resources", "opencode-cli.exe"), source: "app_bundle" },
          { path: pathJoin(programFiles, "OpenCode", "opencode-cli.exe"), source: "app_bundle" },
        );
      }
      const appData = lookupEnvCI(env, "appdata");
      if (appData !== null) {
        knownLocations.push({ path: pathJoin(appData, "npm", "opencode.cmd"), source: "known_location" });
      }
    } else {
      knownLocations.push(
        { path: "/opt/homebrew/bin/opencode", source: "known_location" },
        { path: "/usr/local/bin/opencode", source: "known_location" },
      );
      if (platform === "darwin") {
        knownLocations.push({ path: MACOS_OPENCODE_APP_CLI, source: "app_bundle" });
      } else {
        knownLocations.push(
          { path: "/usr/bin/opencode", source: "known_location" },
          { path: "/opt/OpenCode/resources/opencode-cli", source: "app_bundle" },
          { path: "/opt/opencode/opencode", source: "known_location" },
        );
      }
    }
  } else if (host === "claude-code") {
    knownLocations.push({
      path: pathJoin(userHome, ".local", "bin", platform === "win32" ? "claude.exe" : "claude"),
      source: "known_location",
    });
    if (platform === "win32") {
      const appData = lookupEnvCI(env, "appdata");
      if (appData !== null) {
        knownLocations.push({ path: pathJoin(appData, "npm", "claude.cmd"), source: "known_location" });
      }
      const localAppData = lookupEnvCI(env, "localappdata");
      if (localAppData !== null) {
        knownLocations.push(
          { path: pathJoin(localAppData, "Programs", "Claude", "claude.exe"), source: "known_location" },
          { path: pathJoin(localAppData, "Claude", "claude.exe"), source: "known_location" },
        );
      }
    } else {
      knownLocations.push(
        { path: "/opt/homebrew/bin/claude", source: "known_location" },
        { path: "/usr/local/bin/claude", source: "known_location" },
      );
    }
  } else if (host === "codex") {
    knownLocations.push({
      path: pathJoin(userHome, ".local", "bin", platform === "win32" ? "codex.exe" : "codex"),
      source: "known_location",
    });
    if (platform !== "win32") {
      knownLocations.push(
        { path: "/opt/homebrew/bin/codex", source: "known_location" },
        { path: "/usr/local/bin/codex", source: "known_location" },
      );
    }
  } else if (host === "grokbuild") {
    knownLocations.push({
      path: pathJoin(userHome, ".grok", "bin", platform === "win32" ? "grok.exe" : "grok"),
      source: "known_location",
    });
    if (platform === "win32") {
      const appData = lookupEnvCI(env, "appdata");
      if (appData !== null) {
        knownLocations.push({ path: pathJoin(appData, "npm", "grok.cmd"), source: "known_location" });
      }
      const localAppData = lookupEnvCI(env, "localappdata");
      if (localAppData !== null) {
        knownLocations.push(
          { path: pathJoin(localAppData, "Programs", "Grok", "grok.exe"), source: "known_location" },
          { path: pathJoin(localAppData, "Grok", "grok.exe"), source: "known_location" },
        );
      }
    } else {
      knownLocations.push(
        { path: "/opt/homebrew/bin/grok", source: "known_location" },
        { path: "/usr/local/bin/grok", source: "known_location" },
      );
    }
  } else if (host === "agy") {
    knownLocations.push({
      path: pathJoin(userHome, ".local", "bin", platform === "win32" ? "agy.exe" : "agy"),
      source: "known_location",
    });
    if (platform !== "win32") {
      knownLocations.push(
        { path: "/opt/homebrew/bin/agy", source: "known_location" },
        { path: "/usr/local/bin/agy", source: "known_location" },
      );
    }
  }
  return knownLocations;
}

function resolveHostExecutable(
  host: SupportedHost,
  realWorkspace: string,
  env: Readonly<Record<string, string | undefined>>,
  forbiddenRoots: readonly string[],
  platform: string,
  sanitizedPathDirs: readonly string[],
): ResolvedCandidate | null {
  const pathJoin = platform === "win32" ? win32.join : posix.join;
  const names = binaryNamesForHost(host, platform);
  for (let d = 0; d < sanitizedPathDirs.length; d += 1) {
    const dir = sanitizedPathDirs[d]!;
    for (let n = 0; n < names.length; n += 1) {
      const candidatePath = pathJoin(dir, names[n]!);
      const resolved = isExecutableFileOutsideWorkspace(
        candidatePath,
        realWorkspace,
        forbiddenRoots,
        platform,
      );
      if (
        resolved !== null &&
        isShebangInterpreterSafe(resolved, sanitizedPathDirs, realWorkspace, forbiddenRoots, platform)
      ) {
        return { path: resolved, source: "path" };
      }
    }
  }

  const knownLocations = knownHostExecutableCandidates(host, env, platform);

  for (let i = 0; i < knownLocations.length; i += 1) {
    const entry = knownLocations[i]!;
    const resolved = isExecutableFileOutsideWorkspace(
      entry.path,
      realWorkspace,
      forbiddenRoots,
      platform,
    );
    if (
      resolved !== null &&
      isShebangInterpreterSafe(resolved, sanitizedPathDirs, realWorkspace, forbiddenRoots, platform)
    ) {
      return { path: resolved, source: entry.source };
    }
  }
  return null;
}

const UNSAFE_PROBE_ENV_KEYS = new Set<string>([
  "NODE_OPTIONS",
  "NODE_PATH",
  "BASH_ENV",
  "ENV",
  "CDPATH",
  "IFS",
  "ZDOTDIR",
  "PYTHONSTARTUP",
  "PYTHONPATH",
  "PYTHONHOME",
  "RUBYOPT",
  "RUBYLIB",
  "PERL5OPT",
  "PERL5LIB",
  "GCONV_PATH",
  "LOCPATH",
  "OPENCODE_CONFIG",
  "OPENCODE_TUI_CONFIG",
]);

function buildProbeEnv(
  host: SupportedHost,
  env: Readonly<Record<string, string | undefined>>,
  scratchDir: string | null,
  sanitizedPathDirs: readonly string[],
  platform: string,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, NO_COLOR: "1" };
  for (const k of Object.keys(out)) {
    const upper = k.toUpperCase();
    if (
      upper === "PATH" ||
      upper.startsWith("MF_") ||
      upper.startsWith("MILESTONE_FLOW_") ||
      upper.startsWith("DYLD_") ||
      upper.startsWith("LD_") ||
      upper.startsWith("BUN_CONFIG_") ||
      UNSAFE_PROBE_ENV_KEYS.has(upper)
    ) {
      delete out[k];
    }
  }
  const pathSep = platform === "win32" ? ";" : ":";
  out.PATH = sanitizedPathDirs.join(pathSep);
  if (host === "opencode" && scratchDir !== null) {
    out.XDG_DATA_HOME = join(scratchDir, "data");
    out.XDG_CONFIG_HOME = join(scratchDir, "config");
    out.XDG_CACHE_HOME = join(scratchDir, "cache");
    out.XDG_STATE_HOME = join(scratchDir, "state");
    out.OPENCODE_DISABLE_AUTOUPDATE = "1";
    out.OPENCODE_DISABLE_MODELS_FETCH = "1";
    out.OPENCODE_CONFIG_PROJECT_DISABLE = "1";
    out.OPENCODE_DISABLE_PROJECT_CONFIG = "1";
  } else if (host === "claude-code") {
    out.DISABLE_AUTOUPDATER = "1";
  } else if (host === "grokbuild") {
    out.GROK_DISABLE_AUTOUPDATER = "1";
  } else if (host === "agy") {
    out.AGY_CLI_DISABLE_AUTO_UPDATE = "1";
  }
  return out;
}

/** Pure filesystem resolution of a trusted host executable outside workspace & forbidden roots (0 subprocesses). */
export function resolveTrustedHostExecutablePath(input: {
  readonly host: SupportedHost;
  readonly realWorkspace: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots: readonly string[];
  readonly platform?: string;
}): string | null {
  const platform = input.platform !== undefined ? input.platform : process.platform;
  const sanitizedPathDirs = sanitizeProbePathDirs(
    lookupEnvCI(input.env, "path"),
    input.realWorkspace,
    input.forbiddenRoots,
    platform,
  );
  return (
    resolveHostExecutable(
      input.host,
      input.realWorkspace,
      input.env,
      input.forbiddenRoots,
      platform,
      sanitizedPathDirs,
    )?.path ?? null
  );
}

function runVersionProbe(
  executablePath: string,
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  platform: string,
): string | null {
  try {
    let command = executablePath;
    let finalArgv = [...argv];
    let verbatim = false;
    if (platform === "win32" && isWindowsBatchFilePath(executablePath)) {
      if (!isWindowsBatchSafePath(executablePath)) {
        return null;
      }
      command = resolveWinComspec(env);
      const argPart = finalArgv.length > 0 ? ` ${finalArgv.join(" ")}` : "";
      finalArgv = ["/d", "/v:off", "/s", "/c", `""${executablePath}"${argPart}"`];
      verbatim = true;
    }
    const res = spawnSync(command, finalArgv, {
      cwd,
      env,
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 256 * 1024,
      shell: false,
      ...(verbatim ? { windowsVerbatimArguments: true } : {}),
      ...(platform === "win32" ? { windowsHide: true } : {}),
    });
    if (res.error || res.status !== 0) {
      return null;
    }
    return firstNonEmptyLine(`${res.stdout ?? ""}\n${res.stderr ?? ""}`);
  } catch {
    return null;
  }
}

export function parseDetectedHostVersion(host: SupportedHost, rawLine: string | null): string | null {
  if (rawLine === null) {
    return null;
  }
  if (host === "opencode") {
    return parseOpenCodeAutonomousVersion(rawLine)?.canonical ?? null;
  }
  if (host === "claude-code") {
    return parseClaudeAutonomousVersion(rawLine)?.canonical ?? null;
  }
  if (host === "codex") {
    return parseCodexAutonomousVersion(rawLine)?.canonical ?? null;
  }
  if (host === "grokbuild") {
    return parseGrokAutonomousVersion(rawLine)?.canonical ?? null;
  }
  return parseAgyAutonomousVersion(rawLine)?.canonical ?? null;
}

export function isDetectedHostVersionSupported(host: SupportedHost, version: string | null): boolean {
  if (version === null) {
    return false;
  }
  if (host === "opencode") return assessOpenCodeVersion(version).status === "supported";
  if (host === "claude-code") return assessClaudeCodeVersion(version).status === "supported";
  if (host === "codex") return assessCodexVersion(version).status === "supported";
  if (host === "grokbuild") return assessGrokBuildVersion(version).status === "supported";
  return assessAgyVersion(version).status === "supported";
}

function readMacOsOpenCodeAppBundleVersion(): string | null {
  try {
    const st = lstatSync(MACOS_OPENCODE_APP_VERSION_FILE);
    if (st.isSymbolicLink() || !st.isFile() || st.size > 1024) {
      return null;
    }
    const raw = firstNonEmptyLine(readFileSync(MACOS_OPENCODE_APP_VERSION_FILE, "utf8"));
    return parseOpenCodeAutonomousVersion(raw)?.canonical ?? null;
  } catch {
    return null;
  }
}

export function detectInstalledHost(input: {
  readonly host: SupportedHost;
  readonly realWorkspace: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots: readonly string[];
  readonly platform?: string;
}): DetectedHostInfo {
  const platform = input.platform !== undefined ? input.platform : process.platform;
  const sanitizedPathDirs = sanitizeProbePathDirs(
    lookupEnvCI(input.env, "path"),
    input.realWorkspace,
    input.forbiddenRoots,
    platform,
  );
  const candidate = resolveHostExecutable(
    input.host,
    input.realWorkspace,
    input.env,
    input.forbiddenRoots,
    platform,
    sanitizedPathDirs,
  );
  if (candidate === null) {
    return {
      host: input.host,
      installed: false,
      executablePath: null,
      version: null,
      versionSupported: false,
      source: "none",
    };
  }

  let version: string | null = null;
  if (input.host === "opencode" && candidate.source === "app_bundle") {
    version = readMacOsOpenCodeAppBundleVersion();
  }

  if (version === null) {
    const scratchDir = mkdtempSync(join(tmpdir(), `mf-detect-${input.host}-`));
    try {
      const probeEnv = buildProbeEnv(
        input.host,
        input.env,
        scratchDir,
        sanitizedPathDirs,
        platform,
      );
      const primaryArgv = input.host === "grokbuild" ? ["version"] : ["--version"];
      let rawLine = runVersionProbe(candidate.path, primaryArgv, probeEnv, scratchDir, platform);
      if (rawLine === null && input.host === "grokbuild") {
        rawLine = runVersionProbe(candidate.path, ["--version"], probeEnv, scratchDir, platform);
      }
      version = parseDetectedHostVersion(input.host, rawLine);
    } finally {
      try {
        rmSync(scratchDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of ephemeral version-probe directory.
      }
    }
  }

  return {
    host: input.host,
    installed: true,
    executablePath: candidate.path,
    version,
    versionSupported: isDetectedHostVersionSupported(input.host, version),
    source: candidate.source,
  };
}
