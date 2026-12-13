// Atomic O_EXCL | O_NOFOLLOW file writes and 0600 timestamped backups for milestone-flow CLI.
// Refuses symlink targets and cleans up temporary files on error.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  lstatSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

export function formatUtcBackupStamp(nowMs: number): string {
  const d = new Date(nowMs);
  const yyyy = d.getUTCFullYear();
  const mm = pad2(d.getUTCMonth() + 1);
  const dd = pad2(d.getUTCDate());
  const hh = pad2(d.getUTCHours());
  const mi = pad2(d.getUTCMinutes());
  const ss = pad2(d.getUTCSeconds());
  return `${yyyy}${mm}${dd}T${hh}${mi}${ss}Z`;
}

export function atomicWriteFile(
  targetPath: string,
  content: string,
  newFileMode = 0o600,
): void {
  let effectiveMode = newFileMode;
  try {
    const existing = lstatSync(targetPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error("target_not_regular");
    }
    effectiveMode = existing.mode & 0o777;
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code !== "ENOENT") {
      throw err;
    }
  }

  const dir = dirname(targetPath);
  const tmpPath = join(dir, `.mf-atomic-${process.pid}-${randomBytes(8).toString("hex")}.tmp`);
  let fd: number | null = null;
  let createdTmp = false;

  try {
    const flags =
      constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      (constants.O_NOFOLLOW ?? 0);
    fd = openSync(tmpPath, flags, effectiveMode);
    createdTmp = true;
    writeSync(fd, content, undefined, "utf8");
    closeSync(fd);
    fd = null;

    if (process.platform !== "win32") {
      chmodSync(tmpPath, effectiveMode);
    }

    try {
      const targetCheck = lstatSync(targetPath);
      if (targetCheck.isSymbolicLink() || !targetCheck.isFile()) {
        throw new Error("target_not_regular");
      }
    } catch (err) {
      const code = (err as { readonly code?: unknown } | null)?.code;
      if (code !== "ENOENT") {
        throw err;
      }
    }

    renameSync(tmpPath, targetPath);
    createdTmp = false;
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
    if (createdTmp) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup errors.
      }
    }
    throw err;
  }
}

export function writeBackupFile(
  targetPath: string,
  originalContent: string,
  nowMs: number,
): string {
  const base = `${targetPath}.milestone-flow-backup-${formatUtcBackupStamp(nowMs)}`;
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (constants.O_NOFOLLOW ?? 0);

  for (let suffix = 1; suffix <= 1000; suffix += 1) {
    const candidate = suffix === 1 ? base : `${base}-${suffix}`;
    let fd: number | null = null;
    try {
      fd = openSync(candidate, flags, 0o600);
      writeSync(fd, originalContent, undefined, "utf8");
      closeSync(fd);
      fd = null;
      if (process.platform !== "win32") {
        chmodSync(candidate, 0o600);
      }
      return candidate;
    } catch (err) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close errors.
        }
      }
      const code = (err as { readonly code?: unknown } | null)?.code;
      if (code === "EEXIST") {
        continue;
      }
      throw err;
    }
  }
  throw new Error("backup_name_exhausted");
}
