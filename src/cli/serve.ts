// CLI handlers for standalone Web UI console (`serve`, `open`, `status`, `stop`, `restart`, `upgrade`, `install-launcher`).
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { resolve } from "node:path";
import { ProtocolError } from "../protocol/errors.ts";
import {
  createStandaloneConsoleServer,
  getStandaloneConsoleStatus,
  installStandaloneDesktopLauncher,
  openStandaloneConsole,
  restartStandaloneConsole,
  STANDALONE_DEFAULT_PORT,
  stopStandaloneConsole,
} from "../server/standalone-console.ts";
import { buildUpgradeGuide, detectCliRuntimeInfo } from "./install-channel.ts";
import type { CliCommandOutput } from "./trim.ts";

function parseStrictNonNegInt(raw: string, min: number, max: number): number | null {
  if (raw.length === 0) return null;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x30 || code > 0x39) return null;
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) return null;
  return n;
}

export async function runServeCliProcess(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<number> {
  let port = STANDALONE_DEFAULT_PORT;
  let dataDir: string | undefined;
  let autoOpen = false;
  const workspaces: string[] = [];

  const serveUsage = "usage: milestone-flow serve [--port <N>] [--data-dir <D>] [--workspace <W> ...] [--open]\n";
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--port") {
      if (i + 1 >= args.length) { process.stderr.write(serveUsage); return 2; }
      const parsed = parseStrictNonNegInt(args[++i]!, 0, 65535);
      if (parsed === null) { process.stderr.write(serveUsage); return 2; }
      port = parsed;
    } else if (arg === "--data-dir") {
      if (i + 1 >= args.length) { process.stderr.write(serveUsage); return 2; }
      dataDir = resolve(args[++i]!);
    } else if (arg === "--workspace") {
      if (i + 1 >= args.length) { process.stderr.write(serveUsage); return 2; }
      workspaces.push(resolve(args[++i]!));
    } else if (arg === "--open") {
      autoOpen = true;
    } else {
      process.stderr.write(serveUsage);
      return 2;
    }
  }

  let resolveStop!: () => void;
  const stopPromise = new Promise<void>((r) => {
    resolveStop = r;
  });
  let stopping = false;
  let serverRef: ReturnType<typeof createStandaloneConsoleServer> | null = null;
  const handleSignal = () => {
    if (stopping) return;
    stopping = true;
    process.off("SIGINT", handleSignal);
    process.off("SIGTERM", handleSignal);
    const s = serverRef;
    if (s) {
      void s.stop().finally(() => resolveStop());
    } else {
      resolveStop();
    }
  };

  const server = createStandaloneConsoleServer({
    ...(dataDir ? { dataDir } : {}),
    port,
    workspaces,
    env,
    onShutdownRequested: handleSignal,
  });
  serverRef = server;

  let started: { readonly endpoint: string; readonly instance_id: string; readonly data_dir: string };
  try {
    started = await server.start();
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
    if (code === "EADDRINUSE") {
      process.stderr.write(
        `Error: 127.0.0.1:${port} is already in use. Stop the existing process or pass --port <port>.\n`,
      );
      return 1;
    }
    if (err instanceof ProtocolError) {
      process.stderr.write(`Error (${err.reason_code ?? err.code}): ${err.message}\n`);
      return 1;
    }
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  // Register SIGINT/SIGTERM handlers BEFORE announcing readiness on stdout so clean shutdown
  // removes console-state.json + console.lock, while leaving SIGHUP unmanaged so `nohup serve &`
  // preserves its inherited SIG_IGN even when stdin remains attached to a terminal TTY.
  // Abrupt terminal close is safely handled by HMAC server-proof + atomic console.lock.reclaim.
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);

  const runtimeInfo = detectCliRuntimeInfo();
  process.stdout.write(
    JSON.stringify({
      ok: true,
      mode: "standalone",
      version: runtimeInfo.version,
      install_channel: runtimeInfo.channel,
      endpoint: started.endpoint,
      instance_id: started.instance_id,
      data_dir: started.data_dir,
      hint: "Run `milestone-flow open` (or pass --open) to open the Web UI with automatic zero-paste pairing.",
    }) + "\n",
  );

  if (autoOpen) {
    try {
      await openStandaloneConsole({
        dataDir: started.data_dir,
        endpoint: started.endpoint,
        env,
      });
    } catch (err) {
      process.stderr.write(`Warning: failed to open browser automatically: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }

  await stopPromise;
  return 0;
}

export async function runOpenCliCommand(input: {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform?: string;
}): Promise<CliCommandOutput> {
  let dataDir: string | undefined;
  let endpoint: string | undefined;
  let noOpen = false;
  let autostart = false;
  const openUsage = "usage: milestone-flow open [--data-dir <D>] [--endpoint <URL>] [--no-open] [--autostart]\n";
  for (let i = 0; i < input.args.length; i += 1) {
    const arg = input.args[i]!;
    if (arg === "--data-dir") {
      if (i + 1 >= input.args.length) return { exitCode: 2, stdout: "", stderr: openUsage };
      dataDir = resolve(input.args[++i]!);
    } else if (arg === "--endpoint") {
      if (i + 1 >= input.args.length) return { exitCode: 2, stdout: "", stderr: openUsage };
      endpoint = input.args[++i]!;
    } else if (arg === "--no-open") {
      noOpen = true;
    } else if (arg === "--autostart") {
      autostart = true;
    } else {
      return { exitCode: 2, stdout: "", stderr: openUsage };
    }
  }
  try {
    const res = await openStandaloneConsole({
      ...(dataDir ? { dataDir } : {}),
      ...(endpoint ? { endpoint } : {}),
      noOpen,
      autostart,
      env: input.env,
      ...(input.platform ? { platform: input.platform as NodeJS.Platform } : {}),
    });
    const stderr = res.version_mismatch
      ? `Warning: installed CLI version differs from running console (${res.running_version ?? "unknown"}). Run 'milestone-flow restart' to apply the upgrade.\n`
      : "";
    return { exitCode: 0, stdout: JSON.stringify(res) + "\n", stderr };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { exitCode: 1, stdout: "", stderr: msg + "\n" };
  }
}

export async function runStatusCliCommand(input: {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<CliCommandOutput> {
  let dataDir: string | undefined;
  const usage = "usage: milestone-flow status [--data-dir <D>]\n";
  for (let i = 0; i < input.args.length; i += 1) {
    const arg = input.args[i]!;
    if (arg === "--data-dir") {
      if (i + 1 >= input.args.length) return { exitCode: 2, stdout: "", stderr: usage };
      dataDir = resolve(input.args[++i]!);
    } else {
      return { exitCode: 2, stdout: "", stderr: usage };
    }
  }
  try {
    const res = await getStandaloneConsoleStatus({
      ...(dataDir ? { dataDir } : {}),
      env: input.env,
    });
    return { exitCode: 0, stdout: JSON.stringify(res, null, 2) + "\n", stderr: "" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { exitCode: 1, stdout: "", stderr: msg + "\n" };
  }
}

export async function runStopCliCommand(input: {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<CliCommandOutput> {
  let dataDir: string | undefined;
  let timeoutMs: number | undefined;
  const usage = "usage: milestone-flow stop [--data-dir <D>] [--timeout-ms <N>]\n";
  for (let i = 0; i < input.args.length; i += 1) {
    const arg = input.args[i]!;
    if (arg === "--data-dir") {
      if (i + 1 >= input.args.length) return { exitCode: 2, stdout: "", stderr: usage };
      dataDir = resolve(input.args[++i]!);
    } else if (arg === "--timeout-ms") {
      if (i + 1 >= input.args.length) return { exitCode: 2, stdout: "", stderr: usage };
      const parsed = parseStrictNonNegInt(input.args[++i]!, 500, 60000);
      if (parsed === null) return { exitCode: 2, stdout: "", stderr: usage };
      timeoutMs = parsed;
    } else {
      return { exitCode: 2, stdout: "", stderr: usage };
    }
  }
  try {
    const res = await stopStandaloneConsole({
      ...(dataDir ? { dataDir } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      env: input.env,
    });
    return { exitCode: 0, stdout: JSON.stringify(res, null, 2) + "\n", stderr: "" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { exitCode: 1, stdout: "", stderr: msg + "\n" };
  }
}

export async function runRestartCliCommand(input: {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform?: string;
}): Promise<CliCommandOutput> {
  let port: number | undefined;
  let dataDir: string | undefined;
  let open = false;
  let noOpen = false;
  let timeoutMs: number | undefined;
  const workspaces: string[] = [];
  const usage = "usage: milestone-flow restart [--port <N>] [--data-dir <D>] [--workspace <W> ...] [--open] [--no-open] [--timeout-ms <N>]\n";
  for (let i = 0; i < input.args.length; i += 1) {
    const arg = input.args[i]!;
    if (arg === "--port") {
      if (i + 1 >= input.args.length) return { exitCode: 2, stdout: "", stderr: usage };
      const parsed = parseStrictNonNegInt(input.args[++i]!, 0, 65535);
      if (parsed === null) return { exitCode: 2, stdout: "", stderr: usage };
      port = parsed;
    } else if (arg === "--data-dir") {
      if (i + 1 >= input.args.length) return { exitCode: 2, stdout: "", stderr: usage };
      dataDir = resolve(input.args[++i]!);
    } else if (arg === "--workspace") {
      if (i + 1 >= input.args.length) return { exitCode: 2, stdout: "", stderr: usage };
      workspaces.push(resolve(input.args[++i]!));
    } else if (arg === "--open") {
      open = true;
    } else if (arg === "--no-open") {
      noOpen = true;
    } else if (arg === "--timeout-ms") {
      if (i + 1 >= input.args.length) return { exitCode: 2, stdout: "", stderr: usage };
      const parsed = parseStrictNonNegInt(input.args[++i]!, 1000, 60000);
      if (parsed === null) return { exitCode: 2, stdout: "", stderr: usage };
      timeoutMs = parsed;
    } else {
      return { exitCode: 2, stdout: "", stderr: usage };
    }
  }
  try {
    const res = await restartStandaloneConsole({
      ...(port !== undefined ? { port } : {}),
      ...(dataDir ? { dataDir } : {}),
      ...(workspaces.length > 0 ? { workspaces } : {}),
      open,
      noOpen,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      env: input.env,
      ...(input.platform ? { platform: input.platform as NodeJS.Platform } : {}),
    });
    return { exitCode: 0, stdout: JSON.stringify(res, null, 2) + "\n", stderr: "" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { exitCode: 1, stdout: "", stderr: msg + "\n" };
  }
}

export async function runUpgradeCliCommand(input: {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform?: string;
}): Promise<CliCommandOutput> {
  let dataDir: string | undefined;
  const usage = "usage: milestone-flow upgrade [--data-dir <D>]\n";
  for (let i = 0; i < input.args.length; i += 1) {
    const arg = input.args[i]!;
    if (arg === "--data-dir") {
      if (i + 1 >= input.args.length) return { exitCode: 2, stdout: "", stderr: usage };
      dataDir = resolve(input.args[++i]!);
    } else {
      return { exitCode: 2, stdout: "", stderr: usage };
    }
  }
  try {
    const runtimeInfo = detectCliRuntimeInfo({ ...(input.platform ? { platform: input.platform } : {}) });
    const guide = buildUpgradeGuide(runtimeInfo, input.platform ?? process.platform);
    const status = await getStandaloneConsoleStatus({
      ...(dataDir ? { dataDir } : {}),
      env: input.env,
      runtimeInfo,
    });
    const out = {
      ...guide,
      console_running: status.running,
      running_version: status.running_version,
      version_mismatch: status.version_mismatch,
      data_dir: status.data_dir,
      ...(status.hint ? { status_hint: status.hint } : {}),
    };
    return { exitCode: 0, stdout: JSON.stringify(out, null, 2) + "\n", stderr: "" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { exitCode: 1, stdout: "", stderr: msg + "\n" };
  }
}

export function runInstallLauncherCliCommand(input: {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform?: string;
}): CliCommandOutput {
  let appDir: string | undefined;
  let binPath: string | undefined;
  let dataDir: string | undefined;
  let apply = false;
  const usage = "usage: milestone-flow install-launcher [--app-dir <D>] [--bin <B>] [--data-dir <D>] [--apply]\n";
  for (let i = 0; i < input.args.length; i += 1) {
    const arg = input.args[i]!;
    if (arg === "--app-dir") {
      if (i + 1 >= input.args.length) return { exitCode: 2, stdout: "", stderr: usage };
      appDir = resolve(input.args[++i]!);
    } else if (arg === "--bin") {
      if (i + 1 >= input.args.length) return { exitCode: 2, stdout: "", stderr: usage };
      binPath = resolve(input.args[++i]!);
    } else if (arg === "--data-dir") {
      if (i + 1 >= input.args.length) return { exitCode: 2, stdout: "", stderr: usage };
      dataDir = resolve(input.args[++i]!);
    } else if (arg === "--apply") {
      apply = true;
    } else {
      return { exitCode: 2, stdout: "", stderr: usage };
    }
  }
  try {
    const res = installStandaloneDesktopLauncher({
      ...(appDir ? { appDir } : {}),
      ...(binPath ? { binPath } : {}),
      ...(dataDir ? { dataDir } : {}),
      apply,
      env: input.env,
      ...(input.platform ? { platform: input.platform as NodeJS.Platform } : {}),
    });
    return { exitCode: 0, stdout: JSON.stringify(res, null, 2) + "\n", stderr: "" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { exitCode: 1, stdout: "", stderr: msg + "\n" };
  }
}
