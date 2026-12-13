// AGY per-conversation state store (schemaVersion, conversationId, lastFingerprint, scanFrom).
// Atomic O_EXCL | O_NOFOLLOW writes with 0600 mode and cleanup on failure; refuses symlinks.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join, sep } from "node:path";

export interface AgyConversationState {
  readonly schemaVersion: 1;
  readonly conversationId: string;
  readonly lastFingerprint: string | null;
  readonly scanFrom: number;
}

export type LoadAgyConversationStateResult =
  | { readonly status: "ok"; readonly state: AgyConversationState }
  | { readonly status: "missing" }
  | { readonly status: "invalid" };

export type SaveAgyConversationStateResult =
  | { readonly ok: true }
  | { readonly ok: false };

const MAX_STATE_BYTES = 4096;

const ALLOWED_STATE_KEYS = new Set<string>([
  "schemaVersion",
  "conversationId",
  "lastFingerprint",
  "scanFrom",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function agyStateFileName(conversationId: string): string {
  const hex = createHash("sha256").update(conversationId, "utf8").digest("hex");
  return `agy-conversation-${hex.slice(0, 32)}.json`;
}

export function packetFingerprint(packet: string): string {
  const hex = createHash("sha256").update(packet, "utf8").digest("hex");
  return `sha256:${hex}`;
}

export function loadAgyConversationState(
  stateDir: string,
  conversationId: string,
): LoadAgyConversationStateResult {
  const filePath = join(stateDir, agyStateFileName(conversationId));
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(filePath);
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code === "ENOENT") {
      return { status: "missing" };
    }
    return { status: "invalid" };
  }

  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_STATE_BYTES) {
    return { status: "invalid" };
  }

  let fd: number | null = null;
  let rawText: string;
  try {
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    rawText = readFileSync(fd, "utf8");
  } catch {
    return { status: "invalid" };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }

  if (Buffer.byteLength(rawText, "utf8") > MAX_STATE_BYTES) {
    return { status: "invalid" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { status: "invalid" };
  }

  if (!isPlainObject(parsed)) {
    return { status: "invalid" };
  }

  const keys = Object.keys(parsed);
  if (keys.length !== ALLOWED_STATE_KEYS.size) {
    return { status: "invalid" };
  }
  for (let i = 0; i < keys.length; i += 1) {
    if (!ALLOWED_STATE_KEYS.has(keys[i]!)) {
      return { status: "invalid" };
    }
  }

  if (parsed.schemaVersion !== 1 || parsed.conversationId !== conversationId) {
    return { status: "invalid" };
  }
  if (parsed.lastFingerprint !== null && typeof parsed.lastFingerprint !== "string") {
    return { status: "invalid" };
  }
  if (
    typeof parsed.scanFrom !== "number" ||
    !Number.isInteger(parsed.scanFrom) ||
    parsed.scanFrom < 0
  ) {
    return { status: "invalid" };
  }

  return {
    status: "ok",
    state: {
      schemaVersion: 1,
      conversationId,
      lastFingerprint: parsed.lastFingerprint,
      scanFrom: parsed.scanFrom,
    },
  };
}

export function saveAgyConversationState(
  stateDir: string,
  state: AgyConversationState,
): SaveAgyConversationStateResult {
  if (
    state.schemaVersion !== 1 ||
    typeof state.conversationId !== "string" ||
    (state.lastFingerprint !== null && typeof state.lastFingerprint !== "string") ||
    typeof state.scanFrom !== "number" ||
    !Number.isInteger(state.scanFrom) ||
    state.scanFrom < 0
  ) {
    return { ok: false };
  }

  const serialized = JSON.stringify({
    schemaVersion: 1,
    conversationId: state.conversationId,
    lastFingerprint: state.lastFingerprint,
    scanFrom: state.scanFrom,
  });
  if (Buffer.byteLength(serialized, "utf8") > MAX_STATE_BYTES) {
    return { ok: false };
  }

  let trimmedDir = stateDir;
  while (trimmedDir.length > 1 && (trimmedDir.endsWith("/") || trimmedDir.endsWith(sep))) {
    trimmedDir = trimmedDir.slice(0, -1);
  }
  try {
    const dirStat = lstatSync(trimmedDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { ok: false };
    }
  } catch {
    return { ok: false };
  }

  const targetPath = join(trimmedDir, agyStateFileName(state.conversationId));
  try {
    const existing = lstatSync(targetPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      return { ok: false };
    }
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code !== "ENOENT") {
      return { ok: false };
    }
  }

  const tmpPath = join(
    trimmedDir,
    `.mf-agy-state-${process.pid}-${randomBytes(8).toString("hex")}.tmp`,
  );
  let fd: number | null = null;
  let createdTmp = false;
  try {
    const flags =
      constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      (constants.O_NOFOLLOW ?? 0);
    fd = openSync(tmpPath, flags, 0o600);
    createdTmp = true;
    writeSync(fd, serialized, undefined, "utf8");
    closeSync(fd);
    fd = null;
    if (process.platform !== "win32") {
      chmodSync(tmpPath, 0o600);
    }
    renameSync(tmpPath, targetPath);
    createdTmp = false;
    return { ok: true };
  } catch {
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
    return { ok: false };
  }
}
