// WSL2 bridge and path validation for Milestone Flow M2 Windows cross-platform container execution.
// Purely erasable TypeScript (Node 22.18+/24 & Bun 1.3.14+ compatible). Zero regular expressions.

import { spawnSync } from "node:child_process";
import {
  CONTAINER_REMOTE_OVERRIDE_ENV_KEYS,
  isValidContainerRuntime,
  verifyTrustedContainerEndpoint,
  windowsPathToWslPath,
  type ContainerProcessExecutor,
  type ContainerProcessResult,
  type ContainerRuntime,
} from "./container-runner.ts";

export { windowsPathToWslPath };

const MAX_DISTRO_CHARS = 64;
const WSL_PROBE_TIMEOUT_MS = 5000;
const WSL_PROBE_BUFFER_BYTES = 65_536;

export type WslProcessExecutor = (
  args: readonly string[],
  options: { readonly timeoutMs: number; readonly maxBufferBytes: number },
) => ContainerProcessResult;

export interface WslDistroInfo {
  readonly name: string;
  readonly state: string;
  readonly version: 1 | 2;
  readonly isDefault: boolean;
}

export type Wsl2ReadinessResult =
  | {
      readonly available: true;
      readonly runtime: ContainerRuntime;
      readonly distro: string;
      readonly wslVersion: 2;
      readonly endpoint: string;
      readonly serverVersion: string;
      /** Per-argument `wsl.exe` forwarding semantics still require real Windows host verification
       * before enabling Windows container checks in production manual mode. */
      readonly targetHostArgvVerified: false;
    }
  | {
      readonly available: false;
      readonly reason:
        | "invalid_distro"
        | "invalid_runtime"
        | "wsl_unavailable"
        | "distro_not_found"
        | "wsl2_version_required"
        | "untrusted_endpoint_in_wsl"
        | "runtime_unavailable_in_wsl";
    };

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isAsciiLower(code: number): boolean {
  return code >= 0x61 && code <= 0x7a;
}

function isAsciiUpper(code: number): boolean {
  return code >= 0x41 && code <= 0x5a;
}

function isAsciiAlpha(code: number): boolean {
  return isAsciiLower(code) || isAsciiUpper(code);
}

function isAsciiAlnum(code: number): boolean {
  return isAsciiAlpha(code) || isAsciiDigit(code);
}

export function isValidWslDistroName(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > MAX_DISTRO_CHARS) {
    return false;
  }
  if (!isAsciiAlnum(value.charCodeAt(0)) || value.includes("..")) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    const ok = isAsciiAlnum(c) || c === 0x2e /* . */ || c === 0x5f /* _ */ || c === 0x2d /* - */;
    if (!ok) {
      return false;
    }
  }
  return true;
}

function splitWhitespaceTokens(line: string): string[] {
  const tokens: string[] = [];
  let start = -1;
  for (let i = 0; i < line.length; i += 1) {
    const code = line.charCodeAt(i);
    const isWs = code === 0x20 || code === 0x09 || code === 0x0d;
    if (isWs) {
      if (start !== -1) {
        tokens.push(line.slice(start, i));
        start = -1;
      }
    } else if (start === -1) {
      start = i;
    }
  }
  if (start !== -1) {
    tokens.push(line.slice(start));
  }
  return tokens;
}

/** Parse `wsl.exe --list --verbose` output (handling UTF-16LE NUL bytes and CRLF) without regex. */
export function parseWslListVerbose(rawStdout: string): readonly WslDistroInfo[] {
  const cleaned = rawStdout.replaceAll("\u0000", "").replaceAll("\ufeff", "");
  const lines = cleaned.split("\n");
  const out: WslDistroInfo[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.replaceAll("\r", "").trim();
    if (line.length === 0) continue;
    let isDefault = false;
    let rest = line;
    if (rest.startsWith("*")) {
      isDefault = true;
      rest = rest.slice(1).trim();
    }
    const tokens = splitWhitespaceTokens(rest);
    if (tokens.length < 3) continue;
    if (
      tokens[0]!.toUpperCase() === "NAME" &&
      tokens[tokens.length - 1]!.toUpperCase() === "VERSION"
    ) {
      continue;
    }
    const versionToken = tokens[tokens.length - 1]!;
    if (versionToken !== "1" && versionToken !== "2") continue;
    const state = tokens[tokens.length - 2]!;
    const name = tokens.slice(0, tokens.length - 2).join(" ");
    if (!isValidWslDistroName(name)) continue;
    out.push({
      name,
      state,
      version: versionToken === "2" ? 2 : 1,
      isDefault,
    });
  }
  return out;
}

export function buildWslContainerArgs(options: {
  readonly distro: string;
  readonly runtime?: ContainerRuntime;
  readonly containerArgs: readonly string[];
}): string[] {
  const runtime: ContainerRuntime = options.runtime ?? "docker";
  if (!isValidContainerRuntime(runtime)) {
    throw new Error("invalid_runtime");
  }
  if (!isValidWslDistroName(options.distro)) {
    throw new Error("invalid_distro");
  }
  if (!Array.isArray(options.containerArgs) || options.containerArgs.length === 0) {
    throw new Error("invalid_container_args");
  }
  // Explicitly strip remote daemon override env vars inside the WSL guest before invoking runtime.
  const args: string[] = ["-d", options.distro, "--", "env"];
  for (let i = 0; i < CONTAINER_REMOTE_OVERRIDE_ENV_KEYS.length; i += 1) {
    args.push("-u", CONTAINER_REMOTE_OVERRIDE_ENV_KEYS[i]!);
  }
  args.push(runtime, ...options.containerArgs);
  return args;
}

export const wslCliExecutor: WslProcessExecutor = (args, options) => {
  const res = spawnSync("wsl.exe", args, {
    shell: false,
    encoding: "utf8",
    timeout: options.timeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: options.maxBufferBytes,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const code = (res.error as { readonly code?: string } | undefined)?.code;
  const stdout = typeof res.stdout === "string" ? res.stdout : "";
  const stderr = typeof res.stderr === "string" ? res.stderr : "";
  if (code === "ENOENT") {
    return { status: null, stdout: "", stderr: "", timedOut: false, spawnError: "not_found" };
  }
  if (code === "ETIMEDOUT") {
    return { status: null, stdout, stderr, timedOut: true, spawnError: null };
  }
  if (code === "ENOBUFS") {
    return { status: null, stdout, stderr, timedOut: false, spawnError: null };
  }
  if (res.error) {
    return { status: null, stdout: "", stderr: "", timedOut: false, spawnError: "other" };
  }
  return {
    status: typeof res.status === "number" ? res.status : null,
    stdout,
    stderr,
    timedOut: false,
    spawnError: null,
  };
};

export function createWsl2ContainerExecutor(options: {
  readonly distro: string;
  readonly runtime?: ContainerRuntime;
  readonly wslExecutor?: WslProcessExecutor;
}): ContainerProcessExecutor {
  const runtime: ContainerRuntime = options.runtime ?? "docker";
  if (!isValidContainerRuntime(runtime)) {
    throw new Error("invalid_runtime");
  }
  if (!isValidWslDistroName(options.distro)) {
    throw new Error("invalid_distro");
  }
  const execWsl = options.wslExecutor ?? wslCliExecutor;
  return (containerArgs, execOpts) => {
    const wslArgs = buildWslContainerArgs({
      distro: options.distro,
      runtime,
      containerArgs,
    });
    return execWsl(wslArgs, execOpts);
  };
}

export function probeWsl2ContainerReadiness(options: {
  readonly distro?: string;
  readonly runtime?: ContainerRuntime;
  readonly wslExecutor?: WslProcessExecutor;
} = {}): Wsl2ReadinessResult {
  const runtime: ContainerRuntime = options.runtime ?? "docker";
  if (!isValidContainerRuntime(runtime)) {
    return { available: false, reason: "invalid_runtime" };
  }
  if (options.distro !== undefined && !isValidWslDistroName(options.distro)) {
    return { available: false, reason: "invalid_distro" };
  }
  const execWsl = options.wslExecutor ?? wslCliExecutor;

  const listProbe = execWsl(["--list", "--verbose"], {
    timeoutMs: WSL_PROBE_TIMEOUT_MS,
    maxBufferBytes: WSL_PROBE_BUFFER_BYTES,
  });
  if (listProbe.spawnError !== null || listProbe.timedOut || listProbe.status !== 0) {
    return { available: false, reason: "wsl_unavailable" };
  }

  const distros = parseWslListVerbose(listProbe.stdout);
  const selected =
    options.distro !== undefined
      ? distros.find((d) => d.name === options.distro)
      : distros.find((d) => d.isDefault);
  if (!selected) {
    return { available: false, reason: "distro_not_found" };
  }
  if (selected.version !== 2) {
    return { available: false, reason: "wsl2_version_required" };
  }

  const distroExec = createWsl2ContainerExecutor({
    distro: selected.name,
    runtime,
    wslExecutor: execWsl,
  });

  const endpointCheck = verifyTrustedContainerEndpoint(runtime, distroExec, {
    timeoutMs: WSL_PROBE_TIMEOUT_MS,
    unixOnly: true,
  });
  if (!endpointCheck.ok) {
    return {
      available: false,
      reason: endpointCheck.reason === "untrusted_endpoint" ? "untrusted_endpoint_in_wsl" : "runtime_unavailable_in_wsl",
    };
  }

  // Pin the verified WSL2 local unix endpoint onto the version probe too.
  const pinnedDistroExec: ContainerProcessExecutor = (args, opts) =>
    distroExec([...endpointCheck.pinArgs, ...args], opts);

  const versionProbe = pinnedDistroExec(["version", "--format", "{{.Server.Version}}"], {
    timeoutMs: WSL_PROBE_TIMEOUT_MS,
    maxBufferBytes: WSL_PROBE_BUFFER_BYTES,
  });
  if (versionProbe.spawnError !== null || versionProbe.timedOut || versionProbe.status !== 0) {
    return { available: false, reason: "runtime_unavailable_in_wsl" };
  }
  const serverVersion = versionProbe.stdout.replaceAll("\u0000", "").trim();
  if (serverVersion.length === 0) {
    return { available: false, reason: "runtime_unavailable_in_wsl" };
  }
  return {
    available: true,
    runtime,
    distro: selected.name,
    wslVersion: 2,
    endpoint: endpointCheck.endpoint,
    serverVersion,
    targetHostArgvVerified: false,
  };
}
