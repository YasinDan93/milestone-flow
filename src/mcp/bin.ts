// Milestone Flow local stdio MCP server CLI entry point (zero network listeners).
// Uses import.meta.main guard for Bun single-file binary safety.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveVerifiedWorkingDirectory } from "../host/shared/trusted-paths.ts";
import { createMilestoneFlowStdioMcpServer } from "./stdio-server.ts";

export interface ParsedMcpCliArgs {
  readonly configPath: string;
  readonly workspace?: string;
}

const USAGE_LINE = "usage: milestone-flow mcp --config <path> [--workspace <path>]\n";

export function parseMilestoneFlowMcpArgs(argv: readonly string[]): ParsedMcpCliArgs | null {
  let configPath: string | undefined;
  let workspace: string | undefined;
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (typeof value !== "string" || value.length === 0) {
      return null;
    }
    if (flag === "--config") {
      if (configPath !== undefined) return null;
      configPath = value;
    } else if (flag === "--workspace") {
      if (workspace !== undefined) return null;
      workspace = value;
    } else {
      return null;
    }
  }
  if (configPath === undefined) {
    return null;
  }
  return workspace !== undefined ? { configPath, workspace } : { configPath };
}

export function runMilestoneFlowMcpBin(argv: readonly string[] = process.argv.slice(2)): void {
  const parsed = parseMilestoneFlowMcpArgs(argv);
  if (parsed === null) {
    process.stderr.write(USAGE_LINE);
    process.exitCode = 2;
    return;
  }

  let defaultWorkspace = "";
  if (parsed.workspace === undefined) {
    try {
      defaultWorkspace = resolveVerifiedWorkingDirectory();
    } catch {
      defaultWorkspace = "";
    }
  }

  const server = createMilestoneFlowStdioMcpServer({
    configPath: parsed.configPath,
    workspace: parsed.workspace !== undefined ? parsed.workspace : defaultWorkspace,
    env: process.env,
  });

  if (server.state !== "ready") {
    process.stderr.write(`milestone-flow-mcp: ${server.state}\n`);
  }

  let buffer = "";
  let queue: Promise<void> = Promise.resolve();

  const enqueueLine = (rawLine: string): void => {
    const clean = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    queue = queue.then(async () => {
      const response = await server.handleLine(clean);
      if (response !== null) {
        process.stdout.write(`${response}\n`);
      }
    });
  };

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    let idx = buffer.indexOf("\n");
    while (idx !== -1) {
      enqueueLine(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf("\n");
    }
  });
  process.stdin.on("end", () => {
    if (buffer.length > 0) {
      enqueueLine(buffer);
      buffer = "";
    }
    void queue.then(() => {
      process.exitCode = 0;
    });
  });
  process.stdin.resume();
}

const isEntryPoint =
  typeof (import.meta as { readonly main?: unknown }).main === "boolean"
    ? (import.meta as { readonly main?: boolean }).main === true
    : typeof process.argv[1] === "string" &&
      resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntryPoint) {
  runMilestoneFlowMcpBin();
}
