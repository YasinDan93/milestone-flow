// Runtime installation channel detection and stable CLI binary resolution for Milestone Flow.
// Distinguishes compiled single-file binaries, global npm installs, ephemeral npx caches, and source runs.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { existsSync } from "node:fs";
import { dirname, posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { isCompiledBunBinary } from "../platform/contracts/process.ts";
import { MILESTONE_FLOW_CLI_VERSION } from "./version.ts";

export type CliInstallChannel = "binary" | "npm" | "npx" | "source";

export interface CliRuntimeInfo {
  readonly version: string;
  readonly channel: CliInstallChannel;
  readonly executable_path: string;
  readonly script_path: string | null;
  readonly stable_cli_bin: string | null;
  readonly is_ephemeral_npx: boolean;
}

export interface DetectCliRuntimeOptions {
  readonly execPath?: string;
  readonly argv1?: string;
  readonly platform?: string;
  readonly compiledBinary?: boolean;
  readonly existsFn?: (filePath: string) => boolean;
}

function normalizeSlashes(raw: string): string {
  return raw.replaceAll("\\", "/");
}

function hasNumericDlxSegment(normLowerPath: string): boolean {
  const segments = normLowerPath.split("/");
  for (const seg of segments) {
    if (!seg.startsWith("dlx-") || seg.length <= 4) continue;
    let allDigits = true;
    for (let i = 4; i < seg.length; i += 1) {
      const code = seg.charCodeAt(i);
      if (code < 0x30 || code > 0x39) {
        allDigits = false;
        break;
      }
    }
    if (allDigits) return true;
  }
  return false;
}

function isEphemeralRunnerPath(rawPath: string): boolean {
  const norm = normalizeSlashes(rawPath).toLowerCase();
  return (
    norm.includes("/_npx/") ||
    norm.includes("/.npm/_npx/") ||
    norm.includes("/npm-cache/_npx/") ||
    norm.includes("/bunx-") ||
    norm.includes("/pnpm/dlx/") ||
    norm.includes("/pnpm-dlx/") ||
    hasNumericDlxSegment(norm) ||
    norm.includes("/yarn/dlx/") ||
    norm.includes("/.yarn/berry/")
  );
}

function isGlobalShimPath(rawPath: string, platform: string): boolean {
  const norm = normalizeSlashes(rawPath).toLowerCase();
  if (norm.includes("/src/") || norm.includes("/test/")) return false;
  if (platform === "win32") {
    return (
      norm.endsWith("/milestone-flow.cmd") ||
      norm.endsWith("/milestone-flow.ps1") ||
      norm.endsWith("/milestone-flow")
    );
  }
  return norm.endsWith("/bin/milestone-flow") || norm.endsWith("/milestone-flow");
}

function resolveSiblingNpmShim(
  rawScriptPath: string,
  platform: string,
  existsFn: (filePath: string) => boolean,
): string | null {
  const norm = normalizeSlashes(rawScriptPath);
  const lower = norm.toLowerCase();
  const marker = "/node_modules/milestone-flow/";
  const idx = lower.indexOf(marker);
  if (idx < 0) return null;

  const prefixBeforeNodeModules = rawScriptPath.slice(0, idx);
  const pkgRoot = rawScriptPath.slice(0, idx + marker.length - 1);
  const candidates: string[] = [];

  if (platform === "win32") {
    candidates.push(win32.join(prefixBeforeNodeModules, "milestone-flow.cmd"));
    candidates.push(win32.join(prefixBeforeNodeModules, "bin", "milestone-flow.cmd"));
  } else {
    const normPrefix = normalizeSlashes(prefixBeforeNodeModules);
    if (normPrefix.toLowerCase().endsWith("/lib")) {
      candidates.push(posix.join(posix.dirname(normPrefix), "bin", "milestone-flow"));
    }
    candidates.push(posix.join(normPrefix, "bin", "milestone-flow"));
    candidates.push(posix.join(normPrefix, ".bin", "milestone-flow"));
    candidates.push(posix.join(normalizeSlashes(pkgRoot), "bin", "milestone-flow.mjs"));
  }

  for (const candidate of candidates) {
    if (candidate.length > 0 && existsFn(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function detectCliRuntimeInfo(options: DetectCliRuntimeOptions = {}): CliRuntimeInfo {
  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  const rawArgv1 = options.argv1 !== undefined ? options.argv1 : process.argv[1];
  const existsFn = options.existsFn ?? existsSync;
  const compiled = options.compiledBinary !== undefined ? options.compiledBinary : isCompiledBunBinary();

  if (compiled) {
    return {
      version: MILESTONE_FLOW_CLI_VERSION,
      channel: "binary",
      executable_path: execPath,
      script_path: null,
      stable_cli_bin: execPath,
      is_ephemeral_npx: false,
    };
  }

  const argv1 = typeof rawArgv1 === "string" && rawArgv1.trim().length > 0 ? rawArgv1.trim() : null;
  if (argv1 !== null) {
    if (isEphemeralRunnerPath(argv1)) {
      return {
        version: MILESTONE_FLOW_CLI_VERSION,
        channel: "npx",
        executable_path: execPath,
        script_path: argv1,
        stable_cli_bin: null,
        is_ephemeral_npx: true,
      };
    }

    const normArgv1 = normalizeSlashes(argv1).toLowerCase();
    if (normArgv1.includes("/node_modules/milestone-flow/")) {
      const shim = resolveSiblingNpmShim(argv1, platform, existsFn);
      return {
        version: MILESTONE_FLOW_CLI_VERSION,
        channel: "npm",
        executable_path: execPath,
        script_path: argv1,
        stable_cli_bin: shim,
        is_ephemeral_npx: false,
      };
    }

    if (isGlobalShimPath(argv1, platform)) {
      let stablePath = argv1;
      if (platform === "win32" && normArgv1.endsWith(".ps1")) {
        const cmdSibling = `${argv1.slice(0, -4)}.cmd`;
        if (existsFn(cmdSibling)) {
          stablePath = cmdSibling;
        }
      }
      return {
        version: MILESTONE_FLOW_CLI_VERSION,
        channel: "npm",
        executable_path: execPath,
        script_path: argv1,
        stable_cli_bin: existsFn(stablePath) ? stablePath : null,
        is_ephemeral_npx: false,
      };
    }
  }

  return {
    version: MILESTONE_FLOW_CLI_VERSION,
    channel: "source",
    executable_path: execPath,
    script_path: argv1,
    stable_cli_bin: null,
    is_ephemeral_npx: false,
  };
}

export interface CliSpawnSpec {
  readonly command: string;
  readonly prefixArgs: readonly string[];
}

/** Resolve direct (shell-free) command + prefix args to spawn the current Milestone Flow CLI entrypoint. */
export function resolveCurrentCliSpawnSpec(options: DetectCliRuntimeOptions = {}): CliSpawnSpec {
  const info = detectCliRuntimeInfo(options);
  if (info.channel === "binary") {
    return { command: info.executable_path, prefixArgs: [] };
  }
  const hereFile = fileURLToPath(import.meta.url);
  const ext = hereFile.endsWith(".js") ? ".js" : ".ts";
  const mainEntry = resolve(dirname(hereFile), `main${ext}`);
  return {
    command: info.executable_path,
    prefixArgs: [mainEntry],
  };
}

export interface UpgradeGuideResult {
  readonly ok: true;
  readonly cli_version: string;
  readonly install_channel: CliInstallChannel;
  readonly executable_path: string;
  readonly stable_cli_bin: string | null;
  readonly commands: readonly string[];
  readonly notes: readonly string[];
}

export function buildUpgradeGuide(
  info: CliRuntimeInfo = detectCliRuntimeInfo(),
  platform: string = process.platform,
): UpgradeGuideResult {
  if (info.channel === "npm" || info.channel === "npx") {
    return {
      ok: true,
      cli_version: info.version,
      install_channel: info.channel,
      executable_path: info.executable_path,
      stable_cli_bin: info.stable_cli_bin,
      commands: [
        "milestone-flow stop",
        "npm install -g milestone-flow@latest",
        "milestone-flow restart",
      ],
      notes: [
        "Stop the running console first (especially on Windows to avoid file locks), upgrade globally via npm, then restart so the background console runs the new version.",
        "Existing projects, control.sqlite, settings, and browser sessions under your data directory are preserved across upgrades.",
      ],
    };
  }
  if (info.channel === "binary") {
    const binName =
      platform === "win32"
        ? "milestone-flow-<version>-windows-x64.exe"
        : platform === "darwin"
          ? "milestone-flow-<version>-darwin-arm64 (or darwin-x64)"
          : "milestone-flow-<version>-linux-x64 (or linux-arm64)";
    return {
      ok: true,
      cli_version: info.version,
      install_channel: info.channel,
      executable_path: info.executable_path,
      stable_cli_bin: info.stable_cli_bin,
      commands: [
        "milestone-flow stop",
        "Download latest release + SHA256SUMS from https://github.com/YasinDan93/milestone-flow/releases/latest",
        `Verify SHA-256 and replace ${info.stable_cli_bin ?? binName}`,
        "milestone-flow restart",
      ],
      notes: [
        "Verify SHA256SUMS before replacing the binary. Desktop launchers and MCP configs pointing to the same binary path continue working automatically.",
      ],
    };
  }
  return {
    ok: true,
    cli_version: info.version,
    install_channel: info.channel,
    executable_path: info.executable_path,
    stable_cli_bin: info.stable_cli_bin,
    commands: [
      "milestone-flow stop",
      "git pull --ff-only",
      "npm ci",
      "milestone-flow restart",
    ],
    notes: [
      "Running from a local source checkout. Update the repository and dependencies, then restart the standalone console.",
    ],
  };
}
