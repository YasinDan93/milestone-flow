// Unified `milestone-flow` CLI entry point (version, hook, install, uninstall, doctor, trim, mcp).
// Uses import.meta.main guard for Bun single-file binary safety.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  runManualAcceptCommand,
  runManualApproveCommand,
  runManualInitCommand,
  runManualReviewCommand,
  runManualRevokeCommand,
} from "../application/manual-decisions.ts";
import { runAgyHookEntry } from "../host/agy/hook-entry.ts";
import {
  AGY_VERSION_MATRIX_REVISION,
  SUPPORTED_AGY_VERSIONS,
} from "../host/agy/version-matrix.ts";
import { runClaudeHookEntry } from "../host/claude-code/hook-entry.ts";
import {
  CLAUDE_CODE_VERSION_MATRIX_REVISION,
  SUPPORTED_CLAUDE_CODE_VERSIONS,
} from "../host/claude-code/version-matrix.ts";
import { runCodexHookEntry } from "../host/codex/hook-entry.ts";
import {
  CODEX_VERSION_MATRIX_REVISION,
  SUPPORTED_CODEX_CLI_VERSIONS,
} from "../host/codex/version-matrix.ts";
import { runGrokBuildHookEntry } from "../host/grokbuild/hook-entry.ts";
import {
  GROKBUILD_VERSION_MATRIX_REVISION,
  SUPPORTED_GROKBUILD_VERSIONS,
} from "../host/grokbuild/version-matrix.ts";
import { runOpenCodeHookEntry } from "../host/opencode/hook-entry.ts";
import {
  OPENCODE_VERSION_MATRIX_REVISION,
  SUPPORTED_OPENCODE_VERSIONS,
} from "../host/opencode/version-matrix.ts";
import { runMilestoneFlowMcpBin } from "../mcp/bin.ts";
import { runDoctorCommand, type DoctorHost } from "./doctor.ts";
import type { HostProbeFn } from "./host-detect.ts";
import { runInstallCommand, runInstallMcpCommand, runUninstallCommand } from "./install.ts";
import { normalizeSupportedHost, type SupportedHost } from "./paths.ts";
import { runPlanValidateCommand } from "./plan-validate.ts";
import {
  runInstallLauncherCliCommand,
  runOpenCliCommand,
  runRestartCliCommand,
  runServeCliProcess,
  runStatusCliCommand,
  runStopCliCommand,
  runUpgradeCliCommand,
} from "./serve.ts";
import { runSetupCommand } from "./setup.ts";
import {
  DEFAULT_AGY_STATE_MAX_AGE_DAYS,
  DEFAULT_AUDIT_MAX_BYTES,
  MIN_AGY_STATE_MAX_AGE_DAYS,
  MIN_AUDIT_MAX_BYTES,
  runTrimCommand,
  type CliCommandOutput,
} from "./trim.ts";

import { MILESTONE_FLOW_CLI_VERSION } from "./version.ts";
export { MILESTONE_FLOW_CLI_VERSION };

export interface MilestoneFlowCliInput {
  readonly argv: readonly string[];
  readonly stdinText?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly forbiddenRoots?: readonly string[];
  readonly now?: () => number;
  readonly platform?: string;
  readonly probeHost?: HostProbeFn;
}

export type MilestoneFlowCliResult = CliCommandOutput;

const USAGE_TEXT = [
  "usage: milestone-flow <command> [options]",
  "  version | --version",
  "  setup [--workspace <W>] [--principal <P>] [--host <H1,H2|all>] [--host-version <V>] [--agy-data-dir <D>] [--legacy-cursor] [--bin <B>] [--apply]",
  "  hook <claude-code|codex|agy|opencode|grokbuild|cursor> [hook-args...]",
  "  install --host <H> --workspace <W> --principal <P> --host-version <V> [--agy-data-dir <D>] [--legacy-cursor] [--bin <B>] [--apply]",
  "  install --host mcp --workspace <W> --principal <P> [--bin <B>] [--apply]",
  "  uninstall --host <H> --workspace <W> [--legacy-cursor] [--apply]",
  "  doctor",
  "  doctor --host <claude-code|codex|agy|opencode|grokbuild|cursor|mcp> --workspace <W>",
  "  trim [--audit-max-bytes <N>] [--agy-state-max-age-days <D>] [--apply]",
  "  mcp --config <path> [--workspace <path>]",
  "  init --workspace <W> --principal <P> [--apply]",
  "  plan validate --plan <F> [--workspace <W>]",
  "  approve --workspace <W> --principal <P> --plan <F> [--apply]",
  "  revoke --workspace <W> --principal <P> [--apply]",
  "  review --workspace <W> --principal <P> [--card <C>] [--request-id <R>] (--pass [--check-image <repo@sha256:...>] [--check-runtime <docker|podman>] [--wsl-distro <D>] | --changes <text>) [--apply]",
  "  accept --workspace <W> --principal <P> [--challenge-id <id>] (--accept | --changes <text> --reopen <c1,c2>) [--apply]",
  "  serve [--port <N>] [--data-dir <D>] [--workspace <W> ...] [--open]",
  "  open [--data-dir <D>] [--endpoint <URL>] [--no-open] [--autostart]",
  "  status [--data-dir <D>]",
  "  stop [--data-dir <D>] [--timeout-ms <N>]",
  "  restart [--port <N>] [--data-dir <D>] [--workspace <W> ...] [--open]",
  "  upgrade [--data-dir <D>]",
  "  install-launcher [--app-dir <D>] [--bin <B>] [--data-dir <D>] [--apply]",
].join("\n") + "\n";

function usageError(): MilestoneFlowCliResult {
  return { exitCode: 2, stdout: "", stderr: USAGE_TEXT };
}

export function versionText(): string {
  return [
    `milestone-flow ${MILESTONE_FLOW_CLI_VERSION}`,
    `claude-code ${CLAUDE_CODE_VERSION_MATRIX_REVISION}: ${SUPPORTED_CLAUDE_CODE_VERSIONS.join(", ")}`,
    `codex ${CODEX_VERSION_MATRIX_REVISION}: ${SUPPORTED_CODEX_CLI_VERSIONS.join(", ")}`,
    `agy ${AGY_VERSION_MATRIX_REVISION}: ${SUPPORTED_AGY_VERSIONS.join(", ")}`,
    `opencode ${OPENCODE_VERSION_MATRIX_REVISION}: ${SUPPORTED_OPENCODE_VERSIONS.join(", ")}`,
    `grokbuild ${GROKBUILD_VERSION_MATRIX_REVISION}: ${SUPPORTED_GROKBUILD_VERSIONS.join(", ")}`,
  ].join("\n") + "\n";
}

function parseStrictDecimalInt(raw: string): number | null {
  if (raw.length === 0) return null;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x30 || code > 0x39) return null;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) return null;
  return value;
}

function parseFlags(
  args: readonly string[],
  valueFlags: ReadonlySet<string>,
  boolFlags: ReadonlySet<string>,
): { readonly values: Map<string, string>; readonly bools: Set<string> } | null {
  const values = new Map<string, string>();
  const bools = new Set<string>();
  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;
    if (boolFlags.has(arg)) {
      if (bools.has(arg)) return null;
      bools.add(arg);
      i += 1;
      continue;
    }
    if (valueFlags.has(arg)) {
      if (values.has(arg) || i + 1 >= args.length) return null;
      values.set(arg, args[i + 1]!);
      i += 2;
      continue;
    }
    return null;
  }
  return { values, bools };
}

function dispatchHook(
  host: SupportedHost,
  hookArgv: readonly string[],
  input: MilestoneFlowCliInput,
): MilestoneFlowCliResult {
  const fallbackStdout = host === "agy" ? "{}" : "";
  try {
    const common = {
      argv: hookArgv,
      stdinText: input.stdinText ?? "",
      env: input.env,
      ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
    };
    if (host === "claude-code") {
      const res = runClaudeHookEntry(common);
      return { exitCode: 0, stdout: res.stdout, stderr: "" };
    }
    if (host === "codex") {
      const res = runCodexHookEntry(common);
      return { exitCode: 0, stdout: res.stdout, stderr: "" };
    }
    if (host === "opencode") {
      const res = runOpenCodeHookEntry(common);
      return { exitCode: 0, stdout: res.stdout, stderr: "" };
    }
    if (host === "grokbuild") {
      const res = runGrokBuildHookEntry(common);
      return { exitCode: 0, stdout: res.stdout, stderr: "" };
    }
    const res = runAgyHookEntry(common);
    return {
      exitCode: 0,
      stdout: res.stdout.length > 0 ? res.stdout : "{}",
      stderr: "",
    };
  } catch {
    return { exitCode: 0, stdout: fallbackStdout, stderr: "" };
  }
}

export function runMilestoneFlowCli(
  input: MilestoneFlowCliInput,
): MilestoneFlowCliResult {
  const argv = input.argv;
  if (!Array.isArray(argv) || argv.length === 0) {
    return usageError();
  }

  const cmd = argv[0];
  const rest = argv.slice(1);

  if (cmd === "version" || cmd === "--version") {
    if (rest.length > 0) return usageError();
    return { exitCode: 0, stdout: versionText(), stderr: "" };
  }

  if (cmd === "hook") {
    const normalized = rest.length >= 1 ? normalizeSupportedHost(rest[0]) : null;
    if (normalized === null) {
      return usageError();
    }
    return dispatchHook(normalized, rest.slice(1), input);
  }

  if (cmd === "setup") {
    const parsed = parseFlags(
      rest,
      new Set(["--workspace", "--principal", "--host", "--host-version", "--agy-data-dir", "--bin"]),
      new Set(["--apply", "--legacy-cursor"]),
    );
    if (parsed === null) return usageError();
    const rawWorkspace = parsed.values.get("--workspace");
    const rawPrincipal = parsed.values.get("--principal");
    const rawHost = parsed.values.get("--host");
    const rawHostVersion = parsed.values.get("--host-version");
    const rawAgyDataDir = parsed.values.get("--agy-data-dir");
    const rawBin = parsed.values.get("--bin");
    const legacyCursor = parsed.bools.has("--legacy-cursor");
    return runSetupCommand({
      ...(rawWorkspace !== undefined ? { workspace: rawWorkspace } : {}),
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(rawPrincipal !== undefined ? { principal: rawPrincipal } : {}),
      ...(rawHost !== undefined ? { hosts: rawHost } : {}),
      ...(rawHostVersion !== undefined ? { hostVersion: rawHostVersion } : {}),
      ...(rawAgyDataDir !== undefined ? { agyDataDir: rawAgyDataDir } : {}),
      ...(legacyCursor ? { legacyCursor: true } : {}),
      ...(rawBin !== undefined ? { bin: rawBin } : {}),
      apply: parsed.bools.has("--apply"),
      env: input.env,
      ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
      ...(input.probeHost !== undefined ? { probeHost: input.probeHost } : {}),
    });
  }

  if (cmd === "install") {
    const parsed = parseFlags(
      rest,
      new Set(["--host", "--workspace", "--principal", "--host-version", "--agy-data-dir", "--bin"]),
      new Set(["--apply", "--legacy-cursor"]),
    );
    if (parsed === null) return usageError();
    const rawHost = parsed.values.get("--host");
    const rawWorkspace = parsed.values.get("--workspace");
    const rawBin = parsed.values.get("--bin");
    const legacyCursor = parsed.bools.has("--legacy-cursor");
    if (rawHost === "mcp") {
      if (
        rawWorkspace === undefined ||
        parsed.values.has("--host-version") ||
        parsed.values.has("--agy-data-dir") ||
        legacyCursor
      ) {
        return usageError();
      }
      return runInstallMcpCommand({
        workspace: rawWorkspace,
        principal: parsed.values.get("--principal"),
        ...(rawBin !== undefined ? { bin: rawBin } : {}),
        apply: parsed.bools.has("--apply"),
        env: input.env,
        ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
        ...(input.now !== undefined ? { now: input.now } : {}),
        ...(input.platform !== undefined ? { platform: input.platform } : {}),
      });
    }
    const normalizedHost = normalizeSupportedHost(rawHost);
    if (normalizedHost === null || rawWorkspace === undefined) {
      return usageError();
    }
    const rawAgyDataDir = parsed.values.get("--agy-data-dir");
    if (normalizedHost !== "agy" && rawAgyDataDir !== undefined) {
      return usageError();
    }
    if (normalizedHost !== "grokbuild" && legacyCursor) {
      return usageError();
    }
    return runInstallCommand({
      host: normalizedHost,
      workspace: rawWorkspace,
      principal: parsed.values.get("--principal"),
      hostVersion: parsed.values.get("--host-version"),
      ...(rawAgyDataDir !== undefined ? { agyDataDir: rawAgyDataDir } : {}),
      ...(legacyCursor ? { legacyCursor: true } : {}),
      ...(rawBin !== undefined ? { bin: rawBin } : {}),
      apply: parsed.bools.has("--apply"),
      env: input.env,
      ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
    });
  }

  if (cmd === "uninstall") {
    const parsed = parseFlags(
      rest,
      new Set(["--host", "--workspace"]),
      new Set(["--apply", "--legacy-cursor"]),
    );
    if (parsed === null) return usageError();
    const rawHost = parsed.values.get("--host");
    const rawWorkspace = parsed.values.get("--workspace");
    const legacyCursor = parsed.bools.has("--legacy-cursor");
    const normalizedHost = normalizeSupportedHost(rawHost);
    if (normalizedHost === null || rawWorkspace === undefined) {
      return usageError();
    }
    if (normalizedHost !== "grokbuild" && legacyCursor) {
      return usageError();
    }
    return runUninstallCommand({
      host: normalizedHost,
      workspace: rawWorkspace,
      ...(legacyCursor ? { legacyCursor: true } : {}),
      apply: parsed.bools.has("--apply"),
      env: input.env,
      ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
    });
  }

  if (cmd === "doctor") {
    const parsed = parseFlags(rest, new Set(["--host", "--workspace"]), new Set());
    if (parsed === null) return usageError();
    const hasHost = parsed.values.has("--host");
    const hasWorkspace = parsed.values.has("--workspace");
    if (hasHost !== hasWorkspace) {
      return usageError();
    }
    let host: DoctorHost | undefined;
    if (hasHost) {
      const rawHost = parsed.values.get("--host");
      if (rawHost === "mcp") {
        host = "mcp";
      } else {
        const normalizedHost = normalizeSupportedHost(rawHost);
        if (normalizedHost !== null) {
          host = normalizedHost;
        } else {
          return usageError();
        }
      }
    }
    const workspace = parsed.values.get("--workspace");
    return runDoctorCommand({
      ...(host !== undefined ? { host } : {}),
      ...(workspace !== undefined ? { workspace } : {}),
      env: input.env,
      ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
    });
  }

  if (cmd === "trim") {
    const parsed = parseFlags(
      rest,
      new Set(["--audit-max-bytes", "--agy-state-max-age-days"]),
      new Set(["--apply"]),
    );
    if (parsed === null) return usageError();

    let auditMaxBytes = DEFAULT_AUDIT_MAX_BYTES;
    const rawAudit = parsed.values.get("--audit-max-bytes");
    if (rawAudit !== undefined) {
      const n = parseStrictDecimalInt(rawAudit);
      if (n === null || n < MIN_AUDIT_MAX_BYTES) return usageError();
      auditMaxBytes = n;
    }

    let agyStateMaxAgeDays = DEFAULT_AGY_STATE_MAX_AGE_DAYS;
    const rawDays = parsed.values.get("--agy-state-max-age-days");
    if (rawDays !== undefined) {
      const d = parseStrictDecimalInt(rawDays);
      if (d === null || d < MIN_AGY_STATE_MAX_AGE_DAYS) return usageError();
      agyStateMaxAgeDays = d;
    }

    return runTrimCommand({
      auditMaxBytes,
      agyStateMaxAgeDays,
      apply: parsed.bools.has("--apply"),
      env: input.env,
      ...(input.now !== undefined ? { now: input.now } : {}),
    });
  }

  if (cmd === "plan") {
    if (rest.length < 1 || rest[0] !== "validate") {
      return usageError();
    }
    const parsed = parseFlags(
      rest.slice(1),
      new Set(["--plan", "--workspace"]),
      new Set(),
    );
    if (parsed === null) return usageError();
    const rawPlan = parsed.values.get("--plan");
    if (rawPlan === undefined) return usageError();
    const rawWorkspace = parsed.values.get("--workspace");
    return runPlanValidateCommand({
      planPath: rawPlan,
      ...(rawWorkspace !== undefined ? { workspace: rawWorkspace } : {}),
      env: input.env,
      ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
    });
  }

  if (cmd === "init") {
    const parsed = parseFlags(
      rest,
      new Set(["--workspace", "--principal"]),
      new Set(["--apply"]),
    );
    if (parsed === null) return usageError();
    const rawWorkspace = parsed.values.get("--workspace");
    const rawPrincipal = parsed.values.get("--principal");
    if (rawWorkspace === undefined || rawPrincipal === undefined) {
      return usageError();
    }
    return runManualInitCommand({
      workspace: rawWorkspace,
      principal: rawPrincipal,
      apply: parsed.bools.has("--apply"),
      env: input.env,
      ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
    });
  }

  if (cmd === "approve") {
    const parsed = parseFlags(
      rest,
      new Set(["--workspace", "--principal", "--plan"]),
      new Set(["--apply"]),
    );
    if (parsed === null) return usageError();
    const rawWorkspace = parsed.values.get("--workspace");
    const rawPrincipal = parsed.values.get("--principal");
    const rawPlan = parsed.values.get("--plan");
    if (rawWorkspace === undefined || rawPrincipal === undefined || rawPlan === undefined) {
      return usageError();
    }
    return runManualApproveCommand({
      workspace: rawWorkspace,
      principal: rawPrincipal,
      planPath: rawPlan,
      apply: parsed.bools.has("--apply"),
      env: input.env,
      ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
    });
  }

  if (cmd === "revoke") {
    const parsed = parseFlags(
      rest,
      new Set(["--workspace", "--principal"]),
      new Set(["--apply"]),
    );
    if (parsed === null) return usageError();
    const rawWorkspace = parsed.values.get("--workspace");
    const rawPrincipal = parsed.values.get("--principal");
    if (rawWorkspace === undefined || rawPrincipal === undefined) {
      return usageError();
    }
    return runManualRevokeCommand({
      workspace: rawWorkspace,
      principal: rawPrincipal,
      apply: parsed.bools.has("--apply"),
      env: input.env,
      ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
    });
  }

  if (cmd === "accept") {
    const parsed = parseFlags(
      rest,
      new Set(["--workspace", "--principal", "--challenge-id", "--changes", "--reopen"]),
      new Set(["--accept", "--apply"]),
    );
    if (parsed === null) return usageError();
    const rawWorkspace = parsed.values.get("--workspace");
    const rawPrincipal = parsed.values.get("--principal");
    const hasAccept = parsed.bools.has("--accept");
    const rawChanges = parsed.values.get("--changes");
    const rawReopen = parsed.values.get("--reopen");
    const rawChallengeId = parsed.values.get("--challenge-id");
    if (rawWorkspace === undefined || rawPrincipal === undefined) {
      return usageError();
    }
    if (hasAccept === (rawChanges !== undefined)) {
      return usageError();
    }
    if (hasAccept && rawReopen !== undefined) {
      return usageError();
    }
    let reopenCards: string[] | undefined;
    if (rawChanges !== undefined) {
      if (rawChanges.trim().length === 0 || rawReopen === undefined || rawReopen.trim().length === 0) {
        return usageError();
      }
      reopenCards = rawReopen.split(",").map((s) => s.trim());
    }
    return runManualAcceptCommand({
      workspace: rawWorkspace,
      principal: rawPrincipal,
      ...(rawChallengeId !== undefined ? { challengeId: rawChallengeId } : {}),
      decision: hasAccept ? "accept" : "changes_requested",
      ...(rawChanges !== undefined ? { feedback: rawChanges } : {}),
      ...(reopenCards !== undefined ? { reopenCards } : {}),
      apply: parsed.bools.has("--apply"),
      env: input.env,
      ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
    });
  }

  if (cmd === "install-launcher") {
    return runInstallLauncherCliCommand({
      args: rest,
      env: input.env,
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
    });
  }

  return usageError();
}

export async function runMilestoneFlowCliAsync(
  input: MilestoneFlowCliInput,
): Promise<MilestoneFlowCliResult> {
  const argv = input.argv;
  if (!Array.isArray(argv) || argv.length === 0) {
    return usageError();
  }
  const cmd = argv[0];
  const rest = argv.slice(1);

  if (cmd === "review") {
    const parsed = parseFlags(
      rest,
      new Set([
        "--workspace",
        "--principal",
        "--card",
        "--request-id",
        "--changes",
        "--check-image",
        "--check-runtime",
        "--wsl-distro",
      ]),
      new Set(["--pass", "--apply"]),
    );
    if (parsed === null) return usageError();
    const rawWorkspace = parsed.values.get("--workspace");
    const rawPrincipal = parsed.values.get("--principal");
    const hasPass = parsed.bools.has("--pass");
    const rawChanges = parsed.values.get("--changes");
    const rawCard = parsed.values.get("--card");
    const rawRequestId = parsed.values.get("--request-id");
    const rawCheckImage = parsed.values.get("--check-image");
    const rawCheckRuntime = parsed.values.get("--check-runtime");
    const rawWslDistro = parsed.values.get("--wsl-distro");
    if (rawWorkspace === undefined || rawPrincipal === undefined) {
      return usageError();
    }
    if (hasPass === (rawChanges !== undefined)) {
      return usageError();
    }
    if (rawChanges !== undefined && rawChanges.trim().length === 0) {
      return usageError();
    }
    if (
      !hasPass &&
      (rawCheckImage !== undefined || rawCheckRuntime !== undefined || rawWslDistro !== undefined)
    ) {
      return usageError();
    }
    if (rawCheckRuntime !== undefined && rawCheckRuntime !== "docker" && rawCheckRuntime !== "podman") {
      return usageError();
    }
    return await runManualReviewCommand({
      workspace: rawWorkspace,
      principal: rawPrincipal,
      ...(rawCard !== undefined ? { cardId: rawCard } : {}),
      ...(rawRequestId !== undefined ? { requestId: rawRequestId } : {}),
      decision: hasPass ? "pass" : "changes_requested",
      ...(rawChanges !== undefined ? { feedback: rawChanges } : {}),
      ...(rawCheckImage !== undefined ? { checkImage: rawCheckImage } : {}),
      ...(rawCheckRuntime !== undefined ? { checkRuntime: rawCheckRuntime } : {}),
      ...(rawWslDistro !== undefined ? { wslDistro: rawWslDistro } : {}),
      apply: parsed.bools.has("--apply"),
      env: input.env,
      ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
    });
  }

  if (cmd === "open") {
    return await runOpenCliCommand({
      args: rest,
      env: input.env,
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
    });
  }

  if (cmd === "status") {
    return await runStatusCliCommand({
      args: rest,
      env: input.env,
    });
  }

  if (cmd === "stop") {
    return await runStopCliCommand({
      args: rest,
      env: input.env,
    });
  }

  if (cmd === "restart") {
    return await runRestartCliCommand({
      args: rest,
      env: input.env,
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
    });
  }

  if (cmd === "upgrade") {
    return await runUpgradeCliCommand({
      args: rest,
      env: input.env,
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
    });
  }

  return runMilestoneFlowCli(input);
}

export async function runMilestoneFlowMainProcess(
  argv: readonly string[] = process.argv.slice(2),
): Promise<void> {
  if (argv[0] === "mcp") {
    runMilestoneFlowMcpBin(argv.slice(1));
    return;
  }

  if (argv[0] === "serve") {
    process.exitCode = await runServeCliProcess(argv.slice(1), process.env);
    return;
  }

  let stdinText: string | undefined;
  if (argv[0] === "hook") {
    try {
      stdinText = readFileSync(0, "utf8");
    } catch {
      stdinText = "";
    }
  }

  const result = await runMilestoneFlowCliAsync({
    argv,
    ...(stdinText !== undefined ? { stdinText } : {}),
    env: process.env,
  });
  if (result.stdout.length > 0) {
    process.stdout.write(result.stdout);
  }
  if (result.stderr.length > 0) {
    process.stderr.write(result.stderr);
  }
  process.exitCode = result.exitCode;
}

const isEntryPoint =
  typeof (import.meta as { readonly main?: unknown }).main === "boolean"
    ? (import.meta as { readonly main?: boolean }).main === true
    : typeof process.argv[1] === "string" &&
      resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntryPoint) {
  void runMilestoneFlowMainProcess();
}
