// CLI handlers for standalone Web UI console (`serve`, `open`, `install-launcher`).
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { resolve } from "node:path";
import { ProtocolError } from "../protocol/errors.ts";
import {
  createStandaloneConsoleServer,
  installStandaloneDesktopLauncher,
  openStandaloneConsole,
  STANDALONE_DEFAULT_PORT,
} from "../server/standalone-console.ts";
import type { CliCommandOutput } from "./trim.ts";

function parseStrictPort(raw: string): number | null {
  if (raw.length === 0) return null;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x30 || code > 0x39) return null;
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0 || n > 65535) return null;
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
      const parsed = parseStrictPort(args[++i]!);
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

  const server = createStandaloneConsoleServer({
    ...(dataDir ? { dataDir } : {}),
    port,
    workspaces,
    env,
  });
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
  let resolveStop!: () => void;
  const stopPromise = new Promise<void>((r) => {
    resolveStop = r;
  });
  let stopping = false;
  const handleSignal = () => {
    if (stopping) return;
    stopping = true;
    process.off("SIGINT", handleSignal);
    process.off("SIGTERM", handleSignal);
    void server.stop().finally(() => resolveStop());
  };
  // Register SIGINT/SIGTERM handlers BEFORE announcing readiness on stdout so clean shutdown
  // removes console-state.json + console.lock, while leaving SIGHUP unmanaged so `nohup serve &`
  // preserves its inherited SIG_IGN even when stdin remains attached to a terminal TTY.
  // Abrupt terminal close is safely handled by HMAC server-proof + atomic console.lock.reclaim.
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);

  process.stdout.write(
    JSON.stringify({
      ok: true,
      mode: "standalone",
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
  for (let i = 0; i < input.args.length; i += 1) {
    const arg = input.args[i]!;
    if (arg === "--data-dir") {
      if (i + 1 >= input.args.length) return { exitCode: 2, stdout: "", stderr: "usage: milestone-flow open [--data-dir <D>] [--endpoint <URL>] [--no-open]\n" };
      dataDir = resolve(input.args[++i]!);
    } else if (arg === "--endpoint") {
      if (i + 1 >= input.args.length) return { exitCode: 2, stdout: "", stderr: "usage: milestone-flow open [--data-dir <D>] [--endpoint <URL>] [--no-open]\n" };
      endpoint = input.args[++i]!;
    } else if (arg === "--no-open") {
      noOpen = true;
    } else {
      return { exitCode: 2, stdout: "", stderr: "usage: milestone-flow open [--data-dir <D>] [--endpoint <URL>] [--no-open]\n" };
    }
  }
  try {
    const res = await openStandaloneConsole({
      ...(dataDir ? { dataDir } : {}),
      ...(endpoint ? { endpoint } : {}),
      noOpen,
      env: input.env,
      ...(input.platform ? { platform: input.platform as NodeJS.Platform } : {}),
    });
    return { exitCode: 0, stdout: JSON.stringify(res) + "\n", stderr: "" };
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
  for (let i = 0; i < input.args.length; i += 1) {
    const arg = input.args[i]!;
    if (arg === "--app-dir") {
      if (i + 1 >= input.args.length) return { exitCode: 2, stdout: "", stderr: "usage: milestone-flow install-launcher [--app-dir <D>] [--bin <B>] [--data-dir <D>] [--apply]\n" };
      appDir = resolve(input.args[++i]!);
    } else if (arg === "--bin") {
      if (i + 1 >= input.args.length) return { exitCode: 2, stdout: "", stderr: "usage: milestone-flow install-launcher [--app-dir <D>] [--bin <B>] [--data-dir <D>] [--apply]\n" };
      binPath = resolve(input.args[++i]!);
    } else if (arg === "--data-dir") {
      if (i + 1 >= input.args.length) return { exitCode: 2, stdout: "", stderr: "usage: milestone-flow install-launcher [--app-dir <D>] [--bin <B>] [--data-dir <D>] [--apply]\n" };
      dataDir = resolve(input.args[++i]!);
    } else if (arg === "--apply") {
      apply = true;
    } else {
      return { exitCode: 2, stdout: "", stderr: "usage: milestone-flow install-launcher [--app-dir <D>] [--bin <B>] [--data-dir <D>] [--apply]\n" };
    }
  }
  try {
    const res = installStandaloneDesktopLauncher({
      ...(appDir ? { appDir } : {}),
      ...(binPath ? { binPath } : {}),
      ...(dataDir ? { dataDir } : {}),
      apply,
      ...(input.platform ? { platform: input.platform as NodeJS.Platform } : {}),
      env: input.env,
    });
    return { exitCode: 0, stdout: JSON.stringify(res) + "\n", stderr: "" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { exitCode: 1, stdout: "", stderr: msg + "\n" };
  }
}
