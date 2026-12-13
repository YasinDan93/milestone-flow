// Disk and audit log governance command: `milestone-flow trim`.
// Dry-run by default; rotates oversized regular *.jsonl logs and cleans expired AGY conversation state.
// Never follows symlinks. Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { lstatSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { canonicalizeExistingOrParent } from "../host/shared/trusted-paths.ts";
import { resolveMilestoneFlowHome, resolveUserHome } from "./paths.ts";

export const DEFAULT_AUDIT_MAX_BYTES = 5_242_880;
export const MIN_AUDIT_MAX_BYTES = 4096;
export const DEFAULT_AGY_STATE_MAX_AGE_DAYS = 30;
export const MIN_AGY_STATE_MAX_AGE_DAYS = 1;

const MS_PER_DAY = 86_400_000;

export interface CliCommandOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface TrimCommandInput {
  readonly auditMaxBytes: number;
  readonly agyStateMaxAgeDays: number;
  readonly apply: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly now?: () => number;
}

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function runTrimCommand(input: TrimCommandInput): CliCommandOutput {
  const nowMs = input.now !== undefined ? input.now() : Date.now();
  const userHome = resolveUserHome(input.env);
  const rawMfHome = resolveMilestoneFlowHome(input.env, userHome);
  const mfHome = canonicalizeExistingOrParent(rawMfHome);
  if (mfHome === null) {
    return {
      exitCode: 2,
      stdout: `${JSON.stringify({ action: "trim", error: "storage_root_invalid" }, null, 2)}\n`,
      stderr: "milestone-flow trim: storage_root_invalid\n",
    };
  }

  const rotated: string[] = [];
  const removed: string[] = [];

  // 1. Rotate regular, non-symlink *.jsonl files in <MF_HOME>/logs/ strictly larger than auditMaxBytes.
  const logsDir = join(mfHome, "logs");
  try {
    const logsStat = lstatSync(logsDir);
    if (!logsStat.isSymbolicLink() && logsStat.isDirectory()) {
      const names = readdirSync(logsDir).sort(compareCodeUnit);
      for (let i = 0; i < names.length; i += 1) {
        const name = names[i]!;
        if (!name.endsWith(".jsonl")) continue;
        const fullPath = join(logsDir, name);
        try {
          const st = lstatSync(fullPath);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          if (st.size > input.auditMaxBytes) {
            rotated.push(fullPath);
            if (input.apply) {
              renameSync(fullPath, `${fullPath}.1`);
            }
          }
        } catch {
          // Ignore individual stat/rename errors.
        }
      }
    }
  } catch {
    // Missing logs directory is normal.
  }

  // 2. Remove expired regular, non-symlink agy-conversation-*.json files in real <MF_HOME>/state/agy-*/ dirs.
  const stateRoot = join(mfHome, "state");
  const cutoffMs = nowMs - input.agyStateMaxAgeDays * MS_PER_DAY;
  try {
    const stateStat = lstatSync(stateRoot);
    if (!stateStat.isSymbolicLink() && stateStat.isDirectory()) {
      const subNames = readdirSync(stateRoot).sort(compareCodeUnit);
      for (let i = 0; i < subNames.length; i += 1) {
        const subName = subNames[i]!;
        if (!subName.startsWith("agy-")) continue;
        const subDir = join(stateRoot, subName);
        let subStat: ReturnType<typeof lstatSync>;
        try {
          subStat = lstatSync(subDir);
        } catch {
          continue;
        }
        if (subStat.isSymbolicLink() || !subStat.isDirectory()) continue;

        let entries: string[];
        try {
          entries = readdirSync(subDir).sort(compareCodeUnit);
        } catch {
          continue;
        }
        for (let j = 0; j < entries.length; j += 1) {
          const fileName = entries[j]!;
          if (!fileName.startsWith("agy-conversation-") || !fileName.endsWith(".json")) {
            continue;
          }
          const filePath = join(subDir, fileName);
          try {
            const fStat = lstatSync(filePath);
            if (fStat.isSymbolicLink() || !fStat.isFile()) continue;
            if (fStat.mtimeMs < cutoffMs) {
              removed.push(filePath);
              if (input.apply) {
                unlinkSync(filePath);
              }
            }
          } catch {
            // Ignore individual entry errors.
          }
        }
      }
    }
  } catch {
    // Missing state directory is normal.
  }

  rotated.sort(compareCodeUnit);
  removed.sort(compareCodeUnit);

  return {
    exitCode: 0,
    stdout: `${JSON.stringify({ action: "trim", applied: input.apply, rotated, removed }, null, 2)}\n`,
    stderr: "",
  };
}
