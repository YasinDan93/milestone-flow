// Authoritative cross-HOME workspace occupancy coordinator, zero-side-effect WAL/SHM
// consistent SQLite snapshot reader, formal control store discovery (Q4), and 3-side
// mode consistency inspection shared across manual CLI, formal service registration,
// and MCP pre-routing.
// Purely erasable TypeScript (Node 24 & Bun compatible). Zero regex literals. Zero better-sqlite3 runtime imports.

import { createHash, randomUUID } from "node:crypto";
import {
  type BigIntStats,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { endianness, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import {
  defaultMilestoneFlowHome,
  resolveUserHome,
  workspaceProjectNamespace,
} from "../host/shared/storage-locator.ts";
import {
  canonicalizeExistingOrParent,
  defaultForbiddenRoots,
  inspectNonSymlinkDirPath,
  isEqualOrWithin,
  isNonEmptyAbsolutePath,
  isPathInAnyRoot,
  normalizeForbiddenRoots,
  resolveExistingPathPosixOrder,
} from "../host/shared/trusted-paths.ts";
import { ProtocolError } from "../protocol/errors.ts";
import { atomic } from "../storage/project-store.ts";
import { openCompatSqlite } from "../storage/sqlite-compat.ts";

export const OCCUPANCY_DB_DIR_NAME = "control-occupancy";
export const OCCUPANCY_DB_FILE_NAME = "occupancy.sqlite";
export const OCCUPANCY_BUSY_TIMEOUT_MS = 2500;
const SNAPSHOT_MAX_ATTEMPTS = 3;
const SNAPSHOT_RETRY_DELAY_MS = 15;
const SQLITE_HEADER_MAGIC = "SQLite format 3\0";
const WAL_MAGIC_LE = 0x377f0682;
const WAL_MAGIC_BE = 0x377f0683;
const WAL_FORMAT_VERSION = 3007000;
const SHM_MIN_SIZE_BYTES = 136;
const SHM_PREFIX_BYTES = 100;
const INSTALLER_OWNER = "milestone-flow-macos-installer";
const INSTALLER_NAME = "milestone-flow";

export type WorkspaceOwnerMode = "service" | "manual";
export type WorkspaceOccupancyState = "initializing" | "active";

export interface WorkspaceOccupancyRow {
  readonly workspace_real_path: string;
  readonly owner_mode: WorkspaceOwnerMode;
  readonly project_id: string;
  readonly manual_store_id: string | null;
  readonly control_root_real_path: string;
  readonly state: WorkspaceOccupancyState;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface ProjectModeRow {
  readonly singleton: number;
  readonly mode: WorkspaceOwnerMode;
  readonly manual_store_id: string | null;
  readonly created_at: string;
}

export interface ManualProjectRow {
  readonly project_id: string;
  readonly manual_store_id: string;
  readonly workspace_real_path: string;
  readonly principal: string;
  readonly created_at: string;
}

export type OccupancyLocationResult =
  | {
      readonly ok: true;
      readonly dotDir: string;
      readonly dir: string;
      readonly dbPath: string;
      readonly dirExists: boolean;
      readonly dbExists: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

export type ConsistentSnapshotResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

export type FormalRegistrationDiscoveryResult =
  | { readonly ok: true; readonly registered: false }
  | {
      readonly ok: true;
      readonly registered: true;
      readonly controlRoot: string;
      readonly projectId: string;
    }
  | {
      readonly ok: false;
      readonly error: "control_store_unreadable";
      readonly reason: string;
    };

export type ModeConsistencyResult =
  | { readonly status: "none" }
  | { readonly status: "service"; readonly occupancy: WorkspaceOccupancyRow }
  | { readonly status: "init_incomplete"; readonly reason: string }
  | { readonly status: "mode_mismatch"; readonly reason: string }
  | { readonly status: "occupancy_unverifiable"; readonly reason: string }
  | {
      readonly status: "manual_active";
      readonly projectId: string;
      readonly manualStoreId: string;
      readonly manualControlRoot: string;
      readonly manualControlDbPath: string;
      readonly occupancy: WorkspaceOccupancyRow;
    };

const OCCUPANCY_DDL = `
CREATE TABLE IF NOT EXISTS workspace_occupancy (
  workspace_real_path TEXT PRIMARY KEY NOT NULL,
  owner_mode TEXT NOT NULL CHECK(owner_mode IN ('service', 'manual')),
  project_id TEXT NOT NULL,
  manual_store_id TEXT,
  control_root_real_path TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('initializing', 'active')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
`;

function sleepSyncMs(ms: number): void {
  try {
    const sab = new SharedArrayBuffer(4);
    const view = new Int32Array(sab);
    Atomics.wait(view, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Fallback bounded spin if SharedArrayBuffer is unavailable.
    }
  }
}

function lstatOrNull(targetPath: string): BigIntStats | null | "error" {
  try {
    return lstatSync(targetPath, { bigint: true });
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code === "ENOENT") return null;
    return "error";
  }
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function walChecksum(
  buf: Buffer,
  startOffset: number,
  byteLength: number,
  bigEndianWords: boolean,
  init0: number,
  init1: number,
): readonly [number, number] {
  let s0 = init0 >>> 0;
  let s1 = init1 >>> 0;
  for (let i = 0; i < byteLength; i += 8) {
    const x0 = bigEndianWords
      ? buf.readUInt32BE(startOffset + i)
      : buf.readUInt32LE(startOffset + i);
    const x1 = bigEndianWords
      ? buf.readUInt32BE(startOffset + i + 4)
      : buf.readUInt32LE(startOffset + i + 4);
    s0 = (s0 + x0 + s1) >>> 0;
    s1 = (s1 + x1 + s0) >>> 0;
  }
  return [s0, s1];
}

function readHostUInt16(buf: Buffer, offset: number, hostBE: boolean): number {
  return hostBE ? buf.readUInt16BE(offset) : buf.readUInt16LE(offset);
}

function readHostUInt32(buf: Buffer, offset: number, hostBE: boolean): number {
  return hostBE ? buf.readUInt32BE(offset) : buf.readUInt32LE(offset);
}

const SNAPSHOT_MAX_FILE_BYTES = 256 * 1024 * 1024;

type NoFollowReadResult =
  | { readonly ok: true; readonly buf: Buffer; readonly stat: BigIntStats }
  | {
      readonly ok: false;
      readonly missing?: boolean;
      readonly nonRegular?: boolean;
      readonly retryable?: boolean;
      readonly reason: string;
    };

function readShmPrefix(shmPath: string): NoFollowReadResult {
  let fd = -1;
  try {
    fd = openSync(
      shmPath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile()) {
      return { ok: false, nonRegular: true, reason: "shm_not_regular_file" };
    }
    const buf = Buffer.alloc(SHM_PREFIX_BYTES);
    let total = 0;
    while (total < SHM_PREFIX_BYTES) {
      const n = readSync(fd, buf, total, SHM_PREFIX_BYTES - total, total);
      if (n <= 0) break;
      total += n;
    }
    return { ok: true, buf: total === SHM_PREFIX_BYTES ? buf : buf.subarray(0, total), stat: st };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      return { ok: false, missing: true, reason: "enoent" };
    }
    if (code === "ELOOP") {
      return { ok: false, nonRegular: true, reason: "symlink_eloop" };
    }
    if (code === "ENXIO" || code === "EOPNOTSUPP" || code === "EISDIR") {
      return { ok: false, nonRegular: true, reason: `non_regular_${code.toLowerCase()}` };
    }
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure.
      }
    }
  }
}

function readRegularFileNoFollow(
  filePath: string,
  maxBytes: number = SNAPSHOT_MAX_FILE_BYTES,
): NoFollowReadResult {
  let fd = -1;
  try {
    fd = openSync(
      filePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const st1 = fstatSync(fd, { bigint: true });
    if (!st1.isFile()) {
      return { ok: false, nonRegular: true, reason: "not_regular_file" };
    }
    if (st1.size > BigInt(maxBytes)) {
      return { ok: false, nonRegular: true, reason: "file_exceeds_limit" };
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkBuf = Buffer.alloc(Math.min(65536, maxBytes + 1));
    while (true) {
      const toRead = Math.min(chunkBuf.length, maxBytes + 1 - total);
      if (toRead <= 0) {
        return { ok: false, nonRegular: true, reason: "file_exceeds_limit" };
      }
      const n = readSync(fd, chunkBuf, 0, toRead, total);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        return { ok: false, nonRegular: true, reason: "file_exceeds_limit" };
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, n)));
    }
    const st2 = fstatSync(fd, { bigint: true });
    if (
      st2.dev !== st1.dev ||
      st2.ino !== st1.ino ||
      st2.size !== BigInt(total) ||
      st2.mtimeNs !== st1.mtimeNs
    ) {
      return { ok: false, retryable: true, reason: "fd_changed_during_read" };
    }
    const buf = chunks.length === 0 ? Buffer.alloc(0) : chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
    return { ok: true, buf, stat: st1 };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      return { ok: false, missing: true, reason: "enoent" };
    }
    if (code === "ELOOP") {
      return { ok: false, nonRegular: true, reason: "symlink_eloop" };
    }
    if (code === "ENXIO" || code === "EOPNOTSUPP" || code === "EISDIR") {
      return { ok: false, nonRegular: true, reason: `non_regular_${code.toLowerCase()}` };
    }
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure.
      }
    }
  }
}

interface ParsedShmHeader {
  readonly bigEndCksum: number;
  readonly decodedSzPage: number;
  readonly mxFrame: number;
  readonly nPage: number;
  readonly aFrameCksum: readonly [number, number];
  readonly aSalt: Buffer;
  readonly nBackfill: number;
}

type ShmParseResult =
  | { readonly ok: true; readonly header: ParsedShmHeader }
  | { readonly ok: false; readonly retryable: boolean; readonly reason: string };

function parseShmHeader(shmPrefix: Buffer, shmSize: bigint): ShmParseResult {
  if (shmSize < BigInt(SHM_MIN_SIZE_BYTES) || shmPrefix.length < SHM_PREFIX_BYTES) {
    return { ok: false, retryable: true, reason: "shm_truncated_or_initializing" };
  }
  if (!shmPrefix.subarray(0, 48).equals(shmPrefix.subarray(48, 96))) {
    return { ok: false, retryable: true, reason: "shm_header_copy_mismatch" };
  }
  const hostBE = endianness() === "BE";
  const iVersion = readHostUInt32(shmPrefix, 0, hostBE);
  const isInit = shmPrefix[12]!;
  const bigEndCksum = shmPrefix[13]!;
  const szPageRaw = readHostUInt16(shmPrefix, 14, hostBE);
  const decodedSzPage = szPageRaw === 1 ? 65536 : szPageRaw;
  const mxFrame = readHostUInt32(shmPrefix, 16, hostBE);
  const nPage = readHostUInt32(shmPrefix, 20, hostBE);
  const aFrameCksum0 = readHostUInt32(shmPrefix, 24, hostBE);
  const aFrameCksum1 = readHostUInt32(shmPrefix, 28, hostBE);
  const aSalt = Buffer.from(shmPrefix.subarray(32, 40));
  const aCksum0 = readHostUInt32(shmPrefix, 40, hostBE);
  const aCksum1 = readHostUInt32(shmPrefix, 44, hostBE);
  const nBackfill = readHostUInt32(shmPrefix, 96, hostBE);

  if (isInit !== 1) {
    return { ok: false, retryable: true, reason: "shm_not_initialized" };
  }
  if (iVersion !== WAL_FORMAT_VERSION) {
    return { ok: false, retryable: false, reason: "shm_bad_version" };
  }
  if (bigEndCksum !== 0 && bigEndCksum !== 1) {
    return { ok: false, retryable: false, reason: "shm_bad_endian_flag" };
  }
  if (
    decodedSzPage !== 0 &&
    (decodedSzPage < 512 || decodedSzPage > 65536 || (decodedSzPage & (decodedSzPage - 1)) !== 0)
  ) {
    return { ok: false, retryable: false, reason: "shm_bad_page_size" };
  }
  const [hc0, hc1] = walChecksum(shmPrefix, 0, 40, hostBE, 0, 0);
  if (hc0 !== aCksum0 || hc1 !== aCksum1) {
    return { ok: false, retryable: false, reason: "shm_bad_header_checksum" };
  }
  if (nBackfill > mxFrame) {
    return { ok: false, retryable: false, reason: "shm_backfill_exceeds_mxframe" };
  }
  return {
    ok: true,
    header: {
      bigEndCksum,
      decodedSzPage,
      mxFrame,
      nPage,
      aFrameCksum: [aFrameCksum0, aFrameCksum1],
      aSalt,
      nBackfill,
    },
  };
}

type MainHeaderValidation =
  | { readonly ok: true; readonly pageSize: number }
  | { readonly ok: false; readonly reason: string };

function validateMainWalHeader(main: Buffer): MainHeaderValidation {
  if (main.length < 100) {
    return { ok: false, reason: "main_header_too_short" };
  }
  if (main.subarray(0, 16).toString("latin1") !== SQLITE_HEADER_MAGIC) {
    return { ok: false, reason: "main_bad_sqlite_magic" };
  }
  if (main[18] !== 0x02 || main[19] !== 0x02) {
    return { ok: false, reason: "main_not_wal_mode" };
  }
  const pgRaw = main.readUInt16BE(16);
  const pageSize = pgRaw === 1 ? 65536 : pgRaw;
  if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) {
    return { ok: false, reason: "main_invalid_page_size" };
  }
  if (main.length < pageSize || main.length % pageSize !== 0) {
    return { ok: false, reason: "main_unaligned_size" };
  }
  return { ok: true, pageSize };
}

type WalValidationResult =
  | { readonly ok: true; readonly expectedActiveFrames: number }
  | { readonly ok: false; readonly retryable: boolean; readonly reason: string };

function validateWalAndShmCrossCheck(
  main: Buffer,
  pageSize: number,
  wal: Buffer | null,
  shmPrefix: Buffer | null,
  shmSize: bigint | null,
): WalValidationResult {
  let shm: ParsedShmHeader | null = null;
  if (shmPrefix !== null && shmSize !== null) {
    const parsed = parseShmHeader(shmPrefix, shmSize);
    if (!parsed.ok) {
      return { ok: false, retryable: parsed.retryable, reason: parsed.reason };
    }
    shm = parsed.header;
  }

  // Case A: absent or 0-byte WAL
  if (wal === null || wal.length === 0) {
    if (shm !== null) {
      if (shm.decodedSzPage !== 0 && shm.decodedSzPage !== pageSize) {
        return { ok: false, retryable: false, reason: "shm_page_size_mismatch" };
      }
      const mainPages = main.length / pageSize;
      if (shm.nPage !== 0 && shm.nPage !== mainPages) {
        return { ok: false, retryable: false, reason: "shm_npage_mismatch_empty_wal" };
      }
      // SQLite SQLITE_FCNTL_PERSIST_WAL (enabled by default in bun:sqlite) checkpoints all frames
      // into main (nBackfill === mxFrame) and truncates -wal to 0 bytes while retaining -shm with
      // matching page size and page count. Only accept this exact fully-backfilled 0-byte WAL state.
      const persistWalFullyBackfilled =
        wal !== null &&
        wal.length === 0 &&
        shm.mxFrame > 0 &&
        shm.nBackfill === shm.mxFrame &&
        shm.decodedSzPage === pageSize &&
        shm.nPage === mainPages;
      if (!persistWalFullyBackfilled && (shm.mxFrame !== 0 || shm.nBackfill !== 0)) {
        return { ok: false, retryable: true, reason: "shm_expects_wal_frames" };
      }
    }
    return { ok: true, expectedActiveFrames: 0 };
  }

  // Case B: non-empty WAL requires authoritative -shm WalIndexHdr
  if (shm === null) {
    return { ok: false, retryable: false, reason: "nonempty_wal_missing_shm" };
  }
  if (wal.length <= 32) {
    return { ok: false, retryable: false, reason: "wal_header_truncated_or_frameless" };
  }
  const magic = wal.readUInt32BE(0);
  if (magic !== WAL_MAGIC_LE && magic !== WAL_MAGIC_BE) {
    return { ok: false, retryable: false, reason: "wal_bad_magic" };
  }
  const bigEndianWords = magic === WAL_MAGIC_BE;
  if (wal.readUInt32BE(4) !== WAL_FORMAT_VERSION) {
    return { ok: false, retryable: false, reason: "wal_bad_format_version" };
  }
  if (wal.readUInt32BE(8) !== pageSize) {
    return { ok: false, retryable: false, reason: "wal_page_size_mismatch" };
  }
  const ckptSeq = wal.readUInt32BE(12);
  const hdrS1 = wal.readUInt32BE(16);
  const hdrS2 = wal.readUInt32BE(20);
  const hdrC1 = wal.readUInt32BE(24);
  const hdrC2 = wal.readUInt32BE(28);
  const [wh0, wh1] = walChecksum(wal, 0, 24, bigEndianWords, 0, 0);
  if (wh0 !== hdrC1 || wh1 !== hdrC2) {
    return { ok: false, retryable: false, reason: "wal_header_checksum_mismatch" };
  }

  const frameStride = 24 + pageSize;
  if ((wal.length - 32) % frameStride !== 0) {
    return { ok: false, retryable: false, reason: "wal_frame_length_unaligned" };
  }
  const totalFrames = (wal.length - 32) / frameStride;
  let cs0 = hdrC1;
  let cs1 = hdrC2;
  let activeFrames = 0;
  let lastActiveDbSize = 0;
  let lastActiveC1 = 0;
  let lastActiveC2 = 0;
  let inTail = false;
  let prevDelta = 0;
  let prevTailS1: number | null = null;
  let prevTailS2: number | null = null;
  let prevTailC1 = 0;
  let prevTailC2 = 0;

  for (let i = 0; i < totalFrames; i += 1) {
    const off = 32 + i * frameStride;
    const pgno = wal.readUInt32BE(off);
    const dbSize = wal.readUInt32BE(off + 4);
    const fs1 = wal.readUInt32BE(off + 8);
    const fs2 = wal.readUInt32BE(off + 12);
    const fc1 = wal.readUInt32BE(off + 16);
    const fc2 = wal.readUInt32BE(off + 20);
    if (pgno < 1) {
      return { ok: false, retryable: false, reason: "wal_frame_bad_pgno" };
    }
    const sameSalt = fs1 === hdrS1 && fs2 === hdrS2;
    if (!inTail && sameSalt) {
      const [h0, h1] = walChecksum(wal, off, 8, bigEndianWords, cs0, cs1);
      const [p0, p1] = walChecksum(wal, off + 24, pageSize, bigEndianWords, h0, h1);
      if (p0 !== fc1 || p1 !== fc2) {
        return { ok: false, retryable: false, reason: "wal_active_frame_checksum_mismatch" };
      }
      cs0 = p0;
      cs1 = p1;
      activeFrames += 1;
      lastActiveDbSize = dbSize;
      lastActiveC1 = fc1;
      lastActiveC2 = fc2;
    } else {
      if (sameSalt) {
        return { ok: false, retryable: false, reason: "wal_active_salt_in_recycled_tail" };
      }
      if (activeFrames === 0) {
        return { ok: false, retryable: false, reason: "wal_no_active_frames" };
      }
      if (ckptSeq === 0) {
        return { ok: false, retryable: false, reason: "wal_salt_mismatch_at_ckpt0" };
      }
      if (!inTail) {
        if (lastActiveDbSize === 0) {
          return { ok: false, retryable: true, reason: "wal_uncommitted_active_prefix" };
        }
        // Reject if first tail frame actually chains from active cumulative checksum (corrupted active salt).
        const [t0, t1] = walChecksum(wal, off, 8, bigEndianWords, cs0, cs1);
        const [t2, t3] = walChecksum(wal, off + 24, pageSize, bigEndianWords, t0, t1);
        if (t2 === fc1 && t3 === fc2) {
          return { ok: false, retryable: false, reason: "wal_active_frame_corrupted_salt" };
        }
        inTail = true;
      }
      const delta = (hdrS1 - fs1) >>> 0;
      if (delta < 1 || delta > ckptSeq) {
        return { ok: false, retryable: false, reason: "wal_tail_delta_out_of_range" };
      }
      if (delta < prevDelta) {
        return { ok: false, retryable: false, reason: "wal_tail_nonmonotonic_delta" };
      }
      if (prevTailS1 === fs1) {
        if (prevTailS2 !== fs2) {
          return { ok: false, retryable: false, reason: "wal_tail_salt2_mismatch" };
        }
        const [c0, c1] = walChecksum(wal, off, 8, bigEndianWords, prevTailC1, prevTailC2);
        const [c2, c3] = walChecksum(wal, off + 24, pageSize, bigEndianWords, c0, c1);
        if (c2 !== fc1 || c3 !== fc2) {
          return { ok: false, retryable: false, reason: "wal_tail_checksum_mismatch" };
        }
      }
      prevDelta = delta;
      prevTailS1 = fs1;
      prevTailS2 = fs2;
      prevTailC1 = fc1;
      prevTailC2 = fc2;
    }
  }

  if (activeFrames === 0 || lastActiveDbSize === 0) {
    return { ok: false, retryable: true, reason: "wal_missing_commit_boundary" };
  }

  // Strict cross-verification against authoritative -shm WalIndexHdr (never accept raw 0 page size here).
  if (shm.decodedSzPage !== pageSize) {
    return { ok: false, retryable: false, reason: "shm_page_size_mismatch_active_wal" };
  }
  if ((shm.bigEndCksum === 1) !== bigEndianWords) {
    return { ok: false, retryable: false, reason: "shm_endian_mismatch" };
  }
  if (shm.mxFrame !== activeFrames) {
    return { ok: false, retryable: true, reason: "shm_mxframe_mismatch" };
  }
  if (shm.nPage !== lastActiveDbSize) {
    return { ok: false, retryable: true, reason: "shm_npage_mismatch" };
  }
  if (!shm.aSalt.equals(wal.subarray(16, 24))) {
    return { ok: false, retryable: true, reason: "shm_salt_mismatch" };
  }
  if (shm.aFrameCksum[0] !== lastActiveC1 || shm.aFrameCksum[1] !== lastActiveC2) {
    return { ok: false, retryable: true, reason: "shm_frame_checksum_mismatch" };
  }

  return { ok: true, expectedActiveFrames: activeFrames };
}

/** Zero-side-effect, strictly WAL-verified consistent snapshot reader (§4.2).
 * Never opens SQLite in the source directory, never writes -wal/-shm sidecars into source,
 * rejects rollback-journal DBs and any -journal sidecar, validates WAL binary framing/checksums
 * and source -shm WalIndexHdr commit boundary, and verifies PRAGMA wal_checkpoint(FULL) + quick_check
 * inside a private 0700 temp directory before executing `queryFn`. */
export function readSqliteViaConsistentSnapshot<T>(
  dbPath: string,
  queryFn: (db: Database.Database) => T,
): ConsistentSnapshotResult<T> {
  const walPath = `${dbPath}-wal`;
  const shmPath = `${dbPath}-shm`;
  const journalPath = `${dbPath}-journal`;

  let lastReason = "snapshot_unverifiable";

  for (let attempt = 0; attempt < SNAPSHOT_MAX_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      sleepSyncMs(SNAPSHOT_RETRY_DELAY_MS);
    }

    // Step 1: Reject ANY rollback -journal before capture.
    const j1 = lstatOrNull(journalPath);
    if (j1 !== null) {
      return { ok: false, reason: "rollback_journal_present" };
    }

    // Step 2: Pass 1 linear capture via O_NOFOLLOW + fstat-bound fd reads: shm1 -> main1 -> wal1.
    let shm1: Buffer | null = null;
    let sStat1: BigIntStats | null = null;
    const sRead1 = readShmPrefix(shmPath);
    if (sRead1.ok) {
      shm1 = sRead1.buf;
      sStat1 = sRead1.stat;
    } else if (sRead1.nonRegular) {
      return { ok: false, reason: `shm_sidecar_invalid:${sRead1.reason}` };
    } else if (!sRead1.missing) {
      lastReason = `shm_read_failed:${sRead1.reason}`;
      continue;
    }

    const mRead1 = readRegularFileNoFollow(dbPath);
    if (!mRead1.ok) {
      if (mRead1.missing || mRead1.nonRegular) {
        return { ok: false, reason: `main_db_invalid_or_missing:${mRead1.reason}` };
      }
      lastReason = `main_read_failed:${mRead1.reason}`;
      continue;
    }
    const main1 = mRead1.buf;
    const mStat1 = mRead1.stat;
    const mainHdr = validateMainWalHeader(main1);
    if (!mainHdr.ok) {
      return { ok: false, reason: mainHdr.reason };
    }
    const mainHash1 = sha256Hex(main1);

    let wal1: Buffer | null = null;
    let wStat1: BigIntStats | null = null;
    let walHash1: string | null = null;
    const wRead1 = readRegularFileNoFollow(walPath);
    if (wRead1.ok) {
      wal1 = wRead1.buf;
      wStat1 = wRead1.stat;
      walHash1 = sha256Hex(wal1);
    } else if (wRead1.nonRegular) {
      return { ok: false, reason: `wal_sidecar_invalid:${wRead1.reason}` };
    } else if (!wRead1.missing) {
      lastReason = `wal_read_failed:${wRead1.reason}`;
      continue;
    }

    // Step 3: Pass 2 stability verification via O_NOFOLLOW + fstat-bound fd reads: shm2 -> main2 -> wal2.
    const j2 = lstatOrNull(journalPath);
    if (j2 !== null) {
      return { ok: false, reason: "rollback_journal_appeared" };
    }
    const sRead2 = readShmPrefix(shmPath);
    if (sRead2.ok) {
      if (sStat1 === null || shm1 === null) {
        lastReason = "shm_existence_changed";
        continue;
      }
      if (
        sStat1.dev !== sRead2.stat.dev ||
        sStat1.ino !== sRead2.stat.ino ||
        sStat1.size !== sRead2.stat.size
      ) {
        lastReason = "shm_metadata_changed";
        continue;
      }
      if (!shm1.equals(sRead2.buf)) {
        lastReason = "shm_prefix_changed";
        continue;
      }
    } else if (sRead2.nonRegular) {
      return { ok: false, reason: `shm_sidecar_invalid_pass2:${sRead2.reason}` };
    } else if (sRead2.missing) {
      if (sStat1 !== null) {
        lastReason = "shm_existence_changed";
        continue;
      }
    } else {
      lastReason = `shm_read_pass2_failed:${sRead2.reason}`;
      continue;
    }

    const mRead2 = readRegularFileNoFollow(dbPath);
    if (!mRead2.ok) {
      if (mRead2.nonRegular) {
        return { ok: false, reason: `main_db_invalid_pass2:${mRead2.reason}` };
      }
      lastReason = `main_read_pass2_failed:${mRead2.reason}`;
      continue;
    }
    if (
      mStat1.dev !== mRead2.stat.dev ||
      mStat1.ino !== mRead2.stat.ino ||
      mStat1.size !== mRead2.stat.size ||
      mStat1.mtimeNs !== mRead2.stat.mtimeNs
    ) {
      lastReason = "main_metadata_changed";
      continue;
    }
    if (sha256Hex(mRead2.buf) !== mainHash1) {
      lastReason = "main_digest_changed";
      continue;
    }
    if (mRead2.buf.length < 100 || mRead2.buf[18] !== 0x02 || mRead2.buf[19] !== 0x02) {
      return { ok: false, reason: "main_mode_changed_non_wal" };
    }

    const wRead2 = readRegularFileNoFollow(walPath);
    if (wRead2.ok) {
      if (wStat1 === null || walHash1 === null) {
        lastReason = "wal_existence_changed";
        continue;
      }
      if (
        wStat1.dev !== wRead2.stat.dev ||
        wStat1.ino !== wRead2.stat.ino ||
        wStat1.size !== wRead2.stat.size ||
        wStat1.mtimeNs !== wRead2.stat.mtimeNs
      ) {
        lastReason = "wal_metadata_changed";
        continue;
      }
      if (sha256Hex(wRead2.buf) !== walHash1) {
        lastReason = "wal_digest_changed";
        continue;
      }
    } else if (wRead2.nonRegular) {
      return { ok: false, reason: `wal_sidecar_invalid_pass2:${wRead2.reason}` };
    } else if (wRead2.missing) {
      if (wStat1 !== null) {
        lastReason = "wal_existence_changed";
        continue;
      }
    } else {
      lastReason = `wal_read_pass2_failed:${wRead2.reason}`;
      continue;
    }

    // Step 4: Binary WAL + authoritative -shm WalIndexHdr cross-verification.
    const crossCheck = validateWalAndShmCrossCheck(
      main1,
      mainHdr.pageSize,
      wal1,
      shm1,
      sStat1 !== null ? sStat1.size : null,
    );
    if (!crossCheck.ok) {
      lastReason = crossCheck.reason;
      if (crossCheck.retryable) {
        continue;
      }
      return { ok: false, reason: crossCheck.reason };
    }

    // Step 5: Isolated private temp directory copy, full WAL replay count assertion, quick_check, and query.
    let tempDir: string | null = null;
    let isolatedDb: Database.Database | null = null;
    try {
      tempDir = mkdtempSync(join(tmpdir(), "mf-snap-"));
      chmodSync(tempDir, 0o700);
      const copyPath = join(tempDir, "snapshot.sqlite");
      writeFileSync(copyPath, main1, { mode: 0o600 });
      if (wal1 !== null && wal1.length > 0) {
        writeFileSync(`${copyPath}-wal`, wal1, { mode: 0o600 });
      }
      isolatedDb = openCompatSqlite(copyPath, { readonly: false });
      const ckpt = isolatedDb.prepare("PRAGMA wal_checkpoint(FULL)").get() as
        | { readonly busy?: number; readonly log?: number; readonly checkpointed?: number }
        | undefined;
      if (
        !ckpt ||
        Number(ckpt.busy) !== 0 ||
        Number(ckpt.log) !== crossCheck.expectedActiveFrames ||
        Number(ckpt.checkpointed) !== crossCheck.expectedActiveFrames
      ) {
        return { ok: false, reason: "isolated_wal_replay_count_mismatch" };
      }
      const qcRows = isolatedDb.prepare("PRAGMA quick_check").all() as Array<{ readonly quick_check?: string }>;
      if (qcRows.length !== 1 || qcRows[0]?.quick_check !== "ok") {
        return { ok: false, reason: "isolated_quick_check_failed" };
      }
      const value = queryFn(isolatedDb);
      return { ok: true, value };
    } catch (err) {
      return { ok: false, reason: `isolated_query_failed:${err instanceof Error ? err.message : String(err)}` };
    } finally {
      if (isolatedDb !== null) {
        try {
          isolatedDb.close();
        } catch {
          // Ignore close errors.
        }
      }
      if (tempDir !== null) {
        try {
          rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // Ignore cleanup errors.
        }
      }
    }
  }

  return { ok: false, reason: lastReason };
}

/** Resolve and trust-check `<USER_HOME>/.milestone-flow/control-occupancy/occupancy.sqlite` (zero writes). */
export function resolveOccupancyDbLocation(
  env?: Readonly<Record<string, string | undefined>>,
  workspaceRealPath?: string | null,
  forbiddenRoots?: readonly string[],
): OccupancyLocationResult {
  const effectiveEnv = env !== undefined ? env : process.env;
  const userHome = resolveUserHome(effectiveEnv);
  if (!isNonEmptyAbsolutePath(userHome)) {
    return { ok: false, reason: "user_home_invalid" };
  }
  const realHome = canonicalizeExistingOrParent(userHome);
  if (realHome === null) {
    return { ok: false, reason: "user_home_unresolvable" };
  }

  const dotDir = join(realHome, ".milestone-flow");
  const dotStat = lstatOrNull(dotDir);
  if (dotStat === "error") {
    return { ok: false, reason: "dot_dir_stat_failed" };
  }
  if (dotStat !== null && (dotStat.isSymbolicLink() || !dotStat.isDirectory())) {
    return { ok: false, reason: "dot_dir_symlink_or_not_dir" };
  }

  const dir = join(dotDir, OCCUPANCY_DB_DIR_NAME);
  const dirStat = lstatOrNull(dir);
  if (dirStat === "error") {
    return { ok: false, reason: "occupancy_dir_stat_failed" };
  }
  if (dirStat !== null && (dirStat.isSymbolicLink() || !dirStat.isDirectory())) {
    return { ok: false, reason: "occupancy_dir_symlink_or_not_dir" };
  }

  const dbPath = join(dir, OCCUPANCY_DB_FILE_NAME);
  const dbStat = lstatOrNull(dbPath);
  if (dbStat === "error") {
    return { ok: false, reason: "occupancy_db_stat_failed" };
  }
  if (dbStat !== null && (dbStat.isSymbolicLink() || !dbStat.isFile())) {
    return { ok: false, reason: "occupancy_db_symlink_or_not_file" };
  }

  const canonicalDir = canonicalizeExistingOrParent(dir);
  if (canonicalDir === null) {
    return { ok: false, reason: "occupancy_dir_unresolvable" };
  }
  const effectiveForbidden =
    forbiddenRoots !== undefined ? normalizeForbiddenRoots(forbiddenRoots) : defaultForbiddenRoots(effectiveEnv);
  if (isPathInAnyRoot(canonicalDir, effectiveForbidden)) {
    return { ok: false, reason: "occupancy_dir_in_forbidden_root" };
  }
  if (workspaceRealPath) {
    if (
      isEqualOrWithin(canonicalDir, workspaceRealPath) ||
      isEqualOrWithin(workspaceRealPath, canonicalDir)
    ) {
      return { ok: false, reason: "occupancy_dir_overlaps_workspace" };
    }
  }

  return {
    ok: true,
    dotDir,
    dir: canonicalDir,
    dbPath: join(canonicalDir, OCCUPANCY_DB_FILE_NAME),
    dirExists: dirStat !== null,
    dbExists: dbStat !== null,
  };
}

function queryControlDbForWorkspace(
  controlDbPath: string,
  workspaceRealPath: string,
  workspacePhysicalIdentity: string,
):
  | { readonly ok: true; readonly projectId: string | null }
  | { readonly ok: false; readonly reason: string } {
  const snap = readSqliteViaConsistentSnapshot(controlDbPath, (db) => {
    const hasTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_registry'").get(),
    );
    if (!hasTable) {
      return null;
    }
    const rows = db
      .prepare("SELECT project_id, canonical_root, physical_identity FROM project_registry")
      .all() as Array<{
      readonly project_id: string;
      readonly canonical_root: string;
      readonly physical_identity: string;
    }>;
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      if (row.physical_identity === workspacePhysicalIdentity) {
        return row.project_id;
      }
      if (row.canonical_root === workspaceRealPath) {
        return row.project_id;
      }
      if (isNonEmptyAbsolutePath(row.canonical_root) && existsSync(row.canonical_root)) {
        try {
          if (resolveExistingPathPosixOrder(row.canonical_root) === workspaceRealPath) {
            return row.project_id;
          }
        } catch {
          // Ignore unresolvable stale canonical_root.
        }
      }
    }
    return null;
  });
  if (!snap.ok) {
    return { ok: false, reason: snap.reason };
  }
  return { ok: true, projectId: snap.value };
}

function inspectStrictControlRoot(
  rawDir: string,
):
  | { readonly ok: true; readonly controlRoot: string; readonly dbPath: string }
  | { readonly ok: false; readonly reason: string } {
  if (!isNonEmptyAbsolutePath(rawDir)) {
    return { ok: false, reason: "control_root_not_absolute" };
  }
  const inspected = inspectNonSymlinkDirPath(rawDir);
  if (inspected.status !== "directory") {
    return { ok: false, reason: "control_root_missing_or_invalid" };
  }
  const realDir = inspected.realPath;
  const dbPath = join(realDir, "control.sqlite");
  const dbSt = lstatOrNull(dbPath);
  if (dbSt === null || dbSt === "error" || dbSt.isSymbolicLink() || !dbSt.isFile()) {
    return { ok: false, reason: "control_db_missing_or_invalid" };
  }
  return { ok: true, controlRoot: realDir, dbPath };
}

function inspectOptionalControlRoot(
  rawDir: string,
):
  | { readonly state: "absent" }
  | { readonly state: "present"; readonly controlRoot: string; readonly dbPath: string }
  | { readonly state: "invalid"; readonly reason: string } {
  const st = lstatOrNull(rawDir);
  if (st === null) {
    return { state: "absent" };
  }
  if (st === "error" || st.isSymbolicLink() || !st.isDirectory()) {
    return { state: "invalid", reason: "optional_control_dir_invalid" };
  }
  let realDir: string;
  try {
    realDir = resolveExistingPathPosixOrder(rawDir);
  } catch {
    return { state: "invalid", reason: "optional_control_dir_realpath_failed" };
  }
  const dbPath = join(realDir, "control.sqlite");
  const dbSt = lstatOrNull(dbPath);
  if (dbSt === null) {
    return { state: "absent" };
  }
  if (dbSt === "error" || dbSt.isSymbolicLink() || !dbSt.isFile()) {
    return { state: "invalid", reason: "optional_control_db_invalid" };
  }
  return { state: "present", controlRoot: realDir, dbPath };
}

function inspectLegacyMacControlRoot(
  userHome: string,
):
  | { readonly state: "absent" }
  | { readonly state: "present"; readonly controlRoot: string; readonly dbPath: string }
  | { readonly state: "invalid"; readonly reason: string } {
  const libDir = join(userHome, "Library");
  const libSt = lstatOrNull(libDir);
  if (libSt === null) return { state: "absent" };
  if (libSt === "error" || !libSt.isDirectory()) {
    return { state: "invalid", reason: "legacy_library_not_dir" };
  }
  const appSupportDir = join(libDir, "Application Support");
  const appSt = lstatOrNull(appSupportDir);
  if (appSt === null) return { state: "absent" };
  if (appSt === "error" || !appSt.isDirectory()) {
    return { state: "invalid", reason: "legacy_app_support_not_dir" };
  }
  return inspectOptionalControlRoot(join(appSupportDir, "milestone-flow"));
}

const MAX_DISCOVERY_MCP_CONFIG_BYTES = 64 * 1024;

function readExplicitControlRootFromMcpConfig(
  mfHome: string,
):
  | { readonly state: "none" }
  | { readonly state: "present"; readonly rawControlRoot: unknown }
  | { readonly state: "invalid"; readonly reason: string } {
  const cfgDir = join(mfHome, "config");
  const dirSt = lstatOrNull(cfgDir);
  if (dirSt === null) return { state: "none" };
  if (dirSt === "error" || dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
    return { state: "invalid", reason: "mcp_config_parent_invalid" };
  }
  const cfgPath = join(cfgDir, "mcp.json");
  const readRes = readRegularFileNoFollow(cfgPath, MAX_DISCOVERY_MCP_CONFIG_BYTES);
  if (!readRes.ok) {
    if (readRes.missing) return { state: "none" };
    return {
      state: "invalid",
      reason:
        readRes.reason === "file_exceeds_limit"
          ? "mcp_config_too_large"
          : readRes.nonRegular
            ? "mcp_config_invalid_file"
            : "mcp_config_unreadable",
    };
  }
  if (
    readRes.stat.size > BigInt(MAX_DISCOVERY_MCP_CONFIG_BYTES) ||
    readRes.buf.length > MAX_DISCOVERY_MCP_CONFIG_BYTES
  ) {
    return { state: "invalid", reason: "mcp_config_too_large" };
  }
  try {
    const raw = JSON.parse(readRes.buf.toString("utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { state: "invalid", reason: "mcp_config_not_object" };
    }
    const obj = raw as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(obj, "controlRoot") && obj.controlRoot !== undefined) {
      return { state: "present", rawControlRoot: obj.controlRoot };
    }
    return { state: "none" };
  } catch {
    return { state: "invalid", reason: "mcp_config_bad_json" };
  }
}

function inspectInstallationRecordFile(
  recordPath: string,
  userHome: string,
  platform: string,
):
  | { readonly state: "absent" }
  | { readonly state: "invalid"; readonly reason: string }
  | { readonly state: "roots"; readonly roots: ReadonlyArray<{ readonly controlRoot: string; readonly dbPath: string }> } {
  const readRes = readRegularFileNoFollow(recordPath, MAX_DISCOVERY_MCP_CONFIG_BYTES);
  if (!readRes.ok) {
    if (readRes.missing) return { state: "absent" };
    return {
      state: "invalid",
      reason: readRes.nonRegular ? "installation_record_invalid_file" : "installation_record_unreadable",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readRes.buf.toString("utf8")) as unknown;
  } catch {
    return { state: "invalid", reason: "installation_record_bad_json" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { state: "invalid", reason: "installation_record_not_object" };
  }
  const rec = parsed as Record<string, unknown>;
  if (rec.owner !== INSTALLER_OWNER || rec.name !== INSTALLER_NAME) {
    return { state: "invalid", reason: "installation_record_bad_owner_or_name" };
  }

  const installRoot = dirname(dirname(recordPath));

  // Resolve optional user_data_root (used for historical 7d81c5d compatibility).
  let dataRoot = join(installRoot, "user-data");
  const hasUserDataRoot =
    Object.prototype.hasOwnProperty.call(rec, "user_data_root") && rec.user_data_root !== undefined;
  if (hasUserDataRoot) {
    if (!isNonEmptyAbsolutePath(rec.user_data_root)) {
      return { state: "invalid", reason: "installation_record_bad_user_data_root" };
    }
    const uSt = lstatOrNull(rec.user_data_root);
    if (uSt === null || uSt === "error" || uSt.isSymbolicLink() || !uSt.isDirectory()) {
      return { state: "invalid", reason: "installation_record_user_data_root_invalid" };
    }
    dataRoot = resolveExistingPathPosixOrder(rec.user_data_root);
  }
  const localControlDir = join(dataRoot, "control");

  const hasControlRootKey =
    Object.prototype.hasOwnProperty.call(rec, "control_root") && rec.control_root !== undefined;

  if (hasControlRootKey) {
    // Explicit control_root MUST be a non-empty absolute path pointing to an existing non-symlink directory!
    if (!isNonEmptyAbsolutePath(rec.control_root)) {
      return { state: "invalid", reason: "installation_record_invalid_control_root" };
    }
    const cSt = lstatOrNull(rec.control_root);
    if (cSt === null || cSt === "error" || cSt.isSymbolicLink() || !cSt.isDirectory()) {
      return { state: "invalid", reason: "installation_record_control_root_missing_or_symlink" };
    }
    const realCtrl = resolveExistingPathPosixOrder(rec.control_root);
    const primaryDb = join(realCtrl, "control.sqlite");
    const primarySt = lstatOrNull(primaryDb);
    if (primarySt === "error" || (primarySt !== null && (primarySt.isSymbolicLink() || !primarySt.isFile()))) {
      return { state: "invalid", reason: "installation_record_control_db_invalid" };
    }
    if (primarySt !== null) {
      return { state: "roots", roots: [{ controlRoot: realCtrl, dbPath: primaryDb }] };
    }
    // control_root is a valid existing non-symlink directory without control.sqlite yet:
    // ONLY allow fallback if local dataRoot/control or darwin legacy Application Support has a live control.sqlite
    // (7d81c5d compat, matching service-lifecycle.ts:135-147 and upgrade-macos.mjs:334-341).
    const fallbacks: Array<{ readonly controlRoot: string; readonly dbPath: string }> = [];
    const localOpt = inspectOptionalControlRoot(localControlDir);
    if (localOpt.state === "invalid") return { state: "invalid", reason: localOpt.reason };
    if (localOpt.state === "present") fallbacks.push({ controlRoot: localOpt.controlRoot, dbPath: localOpt.dbPath });
    if (platform === "darwin") {
      const leg = inspectLegacyMacControlRoot(userHome);
      if (leg.state === "invalid") return { state: "invalid", reason: leg.reason };
      if (leg.state === "present") fallbacks.push({ controlRoot: leg.controlRoot, dbPath: leg.dbPath });
    }
    if (fallbacks.length === 0) {
      return { state: "invalid", reason: "installation_record_control_db_missing" };
    }
    return { state: "roots", roots: fallbacks };
  }

  // Historical 7d81c5d installation-record.json omitting `control_root`:
  // Inspect dataRoot/control and (on darwin) ~/Library/Application Support/milestone-flow.
  const roots: Array<{ readonly controlRoot: string; readonly dbPath: string }> = [];
  const localOpt = inspectOptionalControlRoot(localControlDir);
  if (localOpt.state === "invalid") return { state: "invalid", reason: localOpt.reason };
  if (localOpt.state === "present") {
    roots.push({ controlRoot: localOpt.controlRoot, dbPath: localOpt.dbPath });
  }
  if (platform === "darwin") {
    const leg = inspectLegacyMacControlRoot(userHome);
    if (leg.state === "invalid") return { state: "invalid", reason: leg.reason };
    if (leg.state === "present") {
      roots.push({ controlRoot: leg.controlRoot, dbPath: leg.dbPath });
    }
  }
  if (roots.length === 0) {
    return { state: "invalid", reason: "historical_record_no_control_db_found" };
  }
  return { state: "roots", roots };
}

/** Discover whether `workspaceRealPath` is registered in ANY authoritative formal control store (Q4).
 * Strictly read-only, zero sidecar writes, strict fail-closed on unreadable/corrupt/symlink stores. */
export function discoverFormalWorkspaceRegistration(input: {
  readonly workspaceRealPath: string;
  readonly mfHome: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: string;
  readonly execPath?: string;
}): FormalRegistrationDiscoveryResult {
  const effectiveEnv = input.env !== undefined ? input.env : process.env;
  const effectivePlatform = input.platform !== undefined ? input.platform : process.platform;
  const userHome = resolveUserHome(effectiveEnv);
  const realHome = canonicalizeExistingOrParent(userHome);
  if (realHome === null) {
    return {
      ok: false,
      error: "control_store_unreadable",
      reason: "user_home_unresolvable",
    };
  }

  let wsPhysical: string;
  try {
    const st = statSync(input.workspaceRealPath, { bigint: true });
    wsPhysical = `${st.dev}/${st.ino}`;
  } catch (err) {
    return {
      ok: false,
      error: "control_store_unreadable",
      reason: `workspace_stat_failed:${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const candidateDbs: Array<{ readonly controlRoot: string; readonly dbPath: string }> = [];
  const seenDbPaths = new Set<string>();
  const addCandidate = (controlRoot: string, dbPath: string): void => {
    if (!seenDbPaths.has(dbPath)) {
      seenDbPaths.add(dbPath);
      candidateDbs.push({ controlRoot, dbPath });
    }
  };

  // 1a. Explicit MILESTONE_FLOW_CONTROL_ROOT env override (strict fail-closed).
  const envCtrl = effectiveEnv.MILESTONE_FLOW_CONTROL_ROOT;
  if (typeof envCtrl === "string" && envCtrl.length > 0) {
    const checked = inspectStrictControlRoot(envCtrl);
    if (!checked.ok) {
      return { ok: false, error: "control_store_unreadable", reason: `env_control_root:${checked.reason}` };
    }
    addCandidate(checked.controlRoot, checked.dbPath);
  }

  // 1b. Explicit controlRoot inside <MF_HOME>/config/mcp.json (strict fail-closed).
  const mcpCtrl = readExplicitControlRootFromMcpConfig(input.mfHome);
  if (mcpCtrl.state === "invalid") {
    return { ok: false, error: "control_store_unreadable", reason: mcpCtrl.reason };
  }
  if (mcpCtrl.state === "present") {
    if (typeof mcpCtrl.rawControlRoot !== "string") {
      return { ok: false, error: "control_store_unreadable", reason: "mcp_control_root_not_string" };
    }
    const checked = inspectStrictControlRoot(mcpCtrl.rawControlRoot);
    if (!checked.ok) {
      return { ok: false, error: "control_store_unreadable", reason: `mcp_control_root:${checked.reason}` };
    }
    addCandidate(checked.controlRoot, checked.dbPath);
  }

  // 2. Installation records: <effectiveMfHome>/current/installation-record.json,
  //    <USER_HOME>/.milestone-flow/current/installation-record.json, and packaged sibling records
  //    derived from BOTH module path (source/Node runs) AND real executable path (Bun single-file binaries
  //    where import.meta.url lives under /$bunfs/).
  const recordCandidates = new Set<string>([
    join(input.mfHome, "current", "installation-record.json"),
    join(realHome, ".milestone-flow", "current", "installation-record.json"),
  ]);
  const addSiblingRecordCandidates = (baseDir: string, rels: readonly string[]): void => {
    if (!baseDir || baseDir.startsWith("/$bunfs/") || baseDir === "/$bunfs") return;
    for (let i = 0; i < rels.length; i += 1) {
      const sibling = resolve(baseDir, rels[i]!);
      const siblingDir = dirname(sibling);
      // Never scan filesystem root (e.g. /installation-record.json).
      if (siblingDir === "/" || siblingDir === sibling) continue;
      // Use lstatOrNull (not existsSync) so even broken-symlink sibling records fail closed!
      if (lstatOrNull(sibling) !== null) {
        recordCandidates.add(sibling);
      }
    }
  };
  try {
    const moduleDir = dirname(fileURLToPath(import.meta.url));
    addSiblingRecordCandidates(moduleDir, [
      "../../../../installation-record.json",
      "../../../installation-record.json",
      "../../installation-record.json",
    ]);
  } catch {
    // Ignore in bundled single-file environments where import.meta.url is virtual.
  }

  const rawExecPath = input.execPath !== undefined ? input.execPath : process.execPath;
  if (typeof rawExecPath === "string" && isNonEmptyAbsolutePath(rawExecPath)) {
    const execDirs = new Set<string>([dirname(rawExecPath)]);
    try {
      execDirs.add(dirname(resolveExistingPathPosixOrder(rawExecPath)));
    } catch {
      // Keep raw execPath dir if realpath fails.
    }
    for (const execDir of execDirs) {
      addSiblingRecordCandidates(execDir, [
        "installation-record.json",
        "../installation-record.json",
        "../../installation-record.json",
      ]);
    }
  }

  for (const recordPath of recordCandidates) {
    const recRes = inspectInstallationRecordFile(recordPath, realHome, effectivePlatform);
    if (recRes.state === "invalid") {
      return { ok: false, error: "control_store_unreadable", reason: recRes.reason };
    }
    if (recRes.state === "roots") {
      for (const r of recRes.roots) {
        addCandidate(r.controlRoot, r.dbPath);
      }
    }
  }

  // 3. Default formal control roots: <effectiveMfHome>/user-data/control & <USER_HOME>/.milestone-flow/user-data/control.
  const defaultDirs = new Set<string>([
    join(input.mfHome, "user-data", "control"),
    join(realHome, ".milestone-flow", "user-data", "control"),
  ]);
  for (const dir of defaultDirs) {
    const opt = inspectOptionalControlRoot(dir);
    if (opt.state === "invalid") {
      return { ok: false, error: "control_store_unreadable", reason: opt.reason };
    }
    if (opt.state === "present") {
      addCandidate(opt.controlRoot, opt.dbPath);
    }
  }

  // 4. Legacy macOS formal control store (<USER_HOME>/Library/Application Support/milestone-flow) — ALWAYS scanned on darwin.
  if (effectivePlatform === "darwin") {
    const leg = inspectLegacyMacControlRoot(realHome);
    if (leg.state === "invalid") {
      return { ok: false, error: "control_store_unreadable", reason: leg.reason };
    }
    if (leg.state === "present") {
      addCandidate(leg.controlRoot, leg.dbPath);
    }
  }

  // 5. Inspect every discovered formal control store via consistent WAL/SHM snapshot (zero writes).
  for (let i = 0; i < candidateDbs.length; i += 1) {
    const item = candidateDbs[i]!;
    const q = queryControlDbForWorkspace(item.dbPath, input.workspaceRealPath, wsPhysical);
    if (!q.ok) {
      return { ok: false, error: "control_store_unreadable", reason: q.reason };
    }
    if (q.projectId !== null) {
      return {
        ok: true,
        registered: true,
        controlRoot: item.controlRoot,
        projectId: q.projectId,
      };
    }
  }

  return { ok: true, registered: false };
}

/** Read-only 3-side inspection of `occupancy.sqlite`, `<workspace>/.milestone-flow/state.sqlite`,
 * and `<MF_HOME>/manual/<namespace>/control.sqlite` using consistent snapshots (zero writes). */
export function inspectWorkspaceModeConsistencyReadOnly(input: {
  readonly workspaceRealPath: string;
  readonly mfHome: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots?: readonly string[];
}): ModeConsistencyResult {
  const effectiveEnv = input.env !== undefined ? input.env : process.env;
  const occLoc = resolveOccupancyDbLocation(effectiveEnv, input.workspaceRealPath, input.forbiddenRoots);
  if (!occLoc.ok) {
    return { status: "occupancy_unverifiable", reason: occLoc.reason };
  }

  let occupancyRow: WorkspaceOccupancyRow | null = null;
  if (occLoc.dbExists) {
    const snap = readSqliteViaConsistentSnapshot(occLoc.dbPath, (db) => {
      const hasTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_occupancy'").get(),
      );
      if (!hasTable) return null;
      const row = db
        .prepare("SELECT * FROM workspace_occupancy WHERE workspace_real_path=? LIMIT 1")
        .get(input.workspaceRealPath) as WorkspaceOccupancyRow | undefined;
      return row ?? null;
    });
    if (!snap.ok) {
      return { status: "occupancy_unverifiable", reason: snap.reason };
    }
    occupancyRow = snap.value;
  }

  return evaluateWorkspaceModeWithOccupancyRow(occupancyRow, {
    workspaceRealPath: input.workspaceRealPath,
    mfHome: input.mfHome,
  });
}

/** Evaluate 3-side consistency given an already-read authoritative `occupancyRow`
 * (shared by Phase 0 read-only inspection and Step 1 lock-internal recheck so both enforce
 * the exact same §4.3 precedence: `manual/initializing` -> `init_incomplete` BEFORE probing
 * intermediate project/manual DBs that may be mid-init or temporarily unreadable). */
export function evaluateWorkspaceModeWithOccupancyRow(
  occupancyRow: WorkspaceOccupancyRow | null,
  input: {
    readonly workspaceRealPath: string;
    readonly mfHome: string;
  },
): ModeConsistencyResult {
  // Precedence (§4.3): `manual` + `initializing` MUST return `init_incomplete` immediately,
  // before probing intermediate project/manual DBs which may be partially created or unreadable.
  if (occupancyRow?.owner_mode === "manual" && occupancyRow.state === "initializing") {
    return { status: "init_incomplete", reason: "manual_occupancy_initializing" };
  }

  // Check project_mode in <workspace>/.milestone-flow/state.sqlite (if it exists and is readable).
  let projectModeRow: ProjectModeRow | null = null;
  let projectMetaId: string | null = null;
  let projectDbPresent = false;
  const projectDir = join(input.workspaceRealPath, ".milestone-flow");
  const projectDbPath = join(projectDir, "state.sqlite");
  const pDirSt = lstatOrNull(projectDir);
  if (pDirSt !== null && pDirSt !== "error" && !pDirSt.isSymbolicLink() && pDirSt.isDirectory()) {
    const pDbSt = lstatOrNull(projectDbPath);
    if (pDbSt !== null && pDbSt !== "error" && !pDbSt.isSymbolicLink() && pDbSt.isFile()) {
      projectDbPresent = true;
      const snap = readSqliteViaConsistentSnapshot(projectDbPath, (db) => {
        const hasMode = Boolean(
          db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_mode'").get(),
        );
        const modeRow = hasMode
          ? ((db.prepare("SELECT * FROM project_mode WHERE singleton=1 LIMIT 1").get() as ProjectModeRow | undefined) ?? null)
          : null;
        const hasMeta = Boolean(
          db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_meta'").get(),
        );
        const metaRow = hasMeta
          ? ((db.prepare("SELECT project_id FROM project_meta WHERE singleton=1 LIMIT 1").get() as
              | { readonly project_id: string }
              | undefined) ?? null)
          : null;
        return { modeRow, projectId: metaRow?.project_id ?? null };
      });
      if (snap.ok) {
        projectModeRow = snap.value.modeRow;
        projectMetaId = snap.value.projectId;
      } else if (occupancyRow?.owner_mode === "manual") {
        return { status: "mode_mismatch", reason: `project_db_unreadable:${snap.reason}` };
      }
    }
  }

  // Check manual_projects in manual control.sqlite (derived from mfHome/manual/<ns> or occupancy.control_root_real_path).
  const ns = workspaceProjectNamespace(input.workspaceRealPath);
  const expectedManualDir = join(input.mfHome, "manual", ns);
  const candidateManualRoot =
    occupancyRow?.owner_mode === "manual" && isNonEmptyAbsolutePath(occupancyRow.control_root_real_path)
      ? occupancyRow.control_root_real_path
      : expectedManualDir;
  const manualDbPath = join(candidateManualRoot, "control.sqlite");

  let manualProjectRow: ManualProjectRow | null = null;
  let manualDbPresent = false;
  let manualRootReal: string | null = null;
  const mDirSt = lstatOrNull(candidateManualRoot);
  if (mDirSt !== null && mDirSt !== "error" && !mDirSt.isSymbolicLink() && mDirSt.isDirectory()) {
    const mDbSt = lstatOrNull(manualDbPath);
    if (mDbSt !== null && mDbSt !== "error" && !mDbSt.isSymbolicLink() && mDbSt.isFile()) {
      manualDbPresent = true;
      try {
        manualRootReal = resolveExistingPathPosixOrder(candidateManualRoot);
      } catch {
        manualRootReal = null;
      }
      const snap = readSqliteViaConsistentSnapshot(manualDbPath, (db) => {
        const hasTable = Boolean(
          db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='manual_projects'").get(),
        );
        if (!hasTable) return null;
        const row = db
          .prepare("SELECT * FROM manual_projects WHERE workspace_real_path=? LIMIT 1")
          .get(input.workspaceRealPath) as ManualProjectRow | undefined;
        return row ?? null;
      });
      if (snap.ok) {
        manualProjectRow = snap.value;
      } else if (occupancyRow?.owner_mode === "manual") {
        return { status: "mode_mismatch", reason: `manual_control_db_unreadable:${snap.reason}` };
      }
    }
  }

  // Precedence matching §4.3:
  // 1. Service occupancy
  if (occupancyRow?.owner_mode === "service") {
    if (projectModeRow?.mode === "manual" || manualProjectRow !== null) {
      return { status: "mode_mismatch", reason: "service_occupancy_conflicts_with_manual_state" };
    }
    return { status: "service", occupancy: occupancyRow };
  }

  // 2. Initializing manual occupancy (MUST take precedence over generic missing/existing .milestone-flow!)
  if (occupancyRow?.owner_mode === "manual" && occupancyRow.state === "initializing") {
    return { status: "init_incomplete", reason: "manual_occupancy_initializing" };
  }

  // 3. Any manual-side indicator present -> verify full 3-side active consistency.
  const hasAnyManualSignal =
    occupancyRow?.owner_mode === "manual" ||
    projectModeRow?.mode === "manual" ||
    manualProjectRow !== null;

  if (!hasAnyManualSignal) {
    return { status: "none" };
  }

  if (
    occupancyRow === null ||
    occupancyRow.owner_mode !== "manual" ||
    occupancyRow.state !== "active"
  ) {
    return { status: "mode_mismatch", reason: "missing_active_manual_occupancy" };
  }
  if (!projectDbPresent || projectModeRow === null || projectModeRow.mode !== "manual" || !projectMetaId) {
    return { status: "mode_mismatch", reason: "missing_project_mode_record" };
  }
  if (!manualDbPresent || manualProjectRow === null || manualRootReal === null) {
    return { status: "mode_mismatch", reason: "missing_manual_control_record" };
  }
  if (
    !occupancyRow.manual_store_id ||
    occupancyRow.manual_store_id !== projectModeRow.manual_store_id ||
    occupancyRow.manual_store_id !== manualProjectRow.manual_store_id
  ) {
    return { status: "mode_mismatch", reason: "manual_store_id_mismatch" };
  }
  if (
    occupancyRow.project_id !== projectMetaId ||
    occupancyRow.project_id !== manualProjectRow.project_id
  ) {
    return { status: "mode_mismatch", reason: "project_id_mismatch" };
  }
  if (occupancyRow.control_root_real_path !== manualRootReal) {
    return { status: "mode_mismatch", reason: "manual_control_root_mismatch" };
  }

  return {
    status: "manual_active",
    projectId: occupancyRow.project_id,
    manualStoreId: occupancyRow.manual_store_id,
    manualControlRoot: manualRootReal,
    manualControlDbPath: join(manualRootReal, "control.sqlite"),
    occupancy: occupancyRow,
  };
}

/** Check whether a workspace is occupied in manual mode via `occupancy.sqlite` ONLY
 * (never opens `<workspace>/.milestone-flow/state.sqlite` or its `-shm` via raw `openSync`/`closeSync`,
 * which on POSIX would release `fcntl` WAL locks held by open `better-sqlite3` handles in the same process). */
export function isWorkspaceManualOccupiedReadOnly(
  workspacePath: string,
  env?: Readonly<Record<string, string | undefined>>,
): boolean {
  let realWs: string;
  try {
    realWs = resolveExistingPathPosixOrder(workspacePath);
  } catch {
    return false;
  }

  const effectiveEnv = env !== undefined ? env : process.env;
  const occLoc = resolveOccupancyDbLocation(effectiveEnv, realWs);
  if (occLoc.ok && occLoc.dbExists) {
    const snap = readSqliteViaConsistentSnapshot(occLoc.dbPath, (db) => {
      const hasTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_occupancy'").get(),
      );
      if (!hasTable) return null;
      const row = db
        .prepare("SELECT owner_mode FROM workspace_occupancy WHERE workspace_real_path=? LIMIT 1")
        .get(realWs) as { readonly owner_mode: string } | undefined;
      return row?.owner_mode ?? null;
    });
    if (snap.ok && snap.value === "manual") {
      return true;
    }
  }

  return false;
}

/** Check whether a workspace is manual-mode (via occupancy.sqlite or state.sqlite::project_mode)
 * without mutating any disk state. Call ONLY when the current process does NOT already hold an open
 * SQLite connection to `<workspace>/.milestone-flow/state.sqlite` (POSIX `close()` on a raw fd
 * would drop `fcntl` WAL locks for the same inode). Once the process may hold `state.sqlite` open,
 * combine `isWorkspaceManualOccupiedReadOnly()` with `isProjectDbManualMode()` on a SQLite handle. */
export function isWorkspaceManualModeReadOnly(
  workspacePath: string,
  env?: Readonly<Record<string, string | undefined>>,
): boolean {
  if (isWorkspaceManualOccupiedReadOnly(workspacePath, env)) {
    return true;
  }

  let realWs: string;
  try {
    realWs = resolveExistingPathPosixOrder(workspacePath);
  } catch {
    return false;
  }

  const statePath = join(realWs, ".milestone-flow", "state.sqlite");
  const st = lstatOrNull(statePath);
  if (st !== null && st !== "error" && !st.isSymbolicLink() && st.isFile()) {
    const snap = readSqliteViaConsistentSnapshot(statePath, (db) => {
      const hasMode = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_mode'").get(),
      );
      if (!hasMode) return null;
      const row = db
        .prepare("SELECT mode FROM project_mode WHERE singleton=1 LIMIT 1")
        .get() as { readonly mode: string } | undefined;
      return row?.mode ?? null;
    });
    if (snap.ok && snap.value === "manual") {
      return true;
    }
  }

  return false;
}

/** Check an already-open SQLite handle for `project_mode.mode = 'manual'`. */
export function isProjectDbManualMode(projectDb: Database.Database): boolean {
  try {
    const hasMode = Boolean(
      projectDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_mode'").get(),
    );
    if (!hasMode) return false;
    const row = projectDb
      .prepare("SELECT mode FROM project_mode WHERE singleton=1 LIMIT 1")
      .get() as { readonly mode: string } | undefined;
    return row?.mode === "manual";
  } catch {
    return false;
  }
}

export function ensurePrivateDirectory(dirPath: string): void {
  const st = lstatOrNull(dirPath);
  if (st === "error") {
    throw new Error(`Unable to stat directory: ${dirPath}`);
  }
  if (st !== null) {
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Path is symlink or not a directory: ${dirPath}`);
    }
    return;
  }
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  chmodSync(dirPath, 0o700);
}

export function ensurePrivateSqliteFile(dbPath: string): void {
  const st = lstatOrNull(dbPath);
  if (st === "error") {
    throw new Error(`Unable to stat sqlite file: ${dbPath}`);
  }
  if (st !== null) {
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`SQLite path is symlink or not a regular file: ${dbPath}`);
    }
    return;
  }
  const fd = openSync(
    dbPath,
    constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  closeSync(fd);
  chmodSync(dbPath, 0o600);
}

export function openAndPrepareOccupancyDb(
  env?: Readonly<Record<string, string | undefined>>,
  workspaceRealPath?: string | null,
  forbiddenRoots?: readonly string[],
): { readonly ok: true; readonly db: Database.Database; readonly dbPath: string } | { readonly ok: false; readonly reason: string } {
  const loc = resolveOccupancyDbLocation(env, workspaceRealPath, forbiddenRoots);
  if (!loc.ok) {
    return { ok: false, reason: loc.reason };
  }
  let db: Database.Database | null = null;
  try {
    ensurePrivateDirectory(loc.dotDir);
    ensurePrivateDirectory(loc.dir);
    ensurePrivateSqliteFile(loc.dbPath);
    db = openCompatSqlite(loc.dbPath, { readonly: false, busyTimeoutMs: OCCUPANCY_BUSY_TIMEOUT_MS });
    db.exec(`PRAGMA busy_timeout = ${OCCUPANCY_BUSY_TIMEOUT_MS};`);
    const curMode = db.prepare("PRAGMA journal_mode").get() as { readonly journal_mode?: string } | undefined;
    if (curMode?.journal_mode?.toLowerCase() !== "wal") {
      const jm = db.prepare("PRAGMA journal_mode = WAL").get() as { readonly journal_mode?: string } | undefined;
      if (jm?.journal_mode?.toLowerCase() !== "wal") {
        throw new Error("occupancy_wal_mode_required");
      }
    }
    db.exec("PRAGMA synchronous = FULL;");
    // Only run DDL if table doesn't exist yet (avoids acquiring an extra write lock before BEGIN IMMEDIATE).
    const hasTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_occupancy'").get(),
    );
    if (!hasTable) {
      atomic(db, () => {
        db!.exec(OCCUPANCY_DDL);
      });
    }
    return { ok: true, db, dbPath: loc.dbPath };
  } catch (err) {
    if (db !== null) {
      try {
        db.close();
      } catch {
        // Ignore close error.
      }
    }
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

export function withOccupancyWriteTransaction<T>(
  input: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly workspaceRealPath?: string | null;
    readonly forbiddenRoots?: readonly string[];
  },
  fn: (db: Database.Database, dbPath: string) => T,
): { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string } {
  const opened = openAndPrepareOccupancyDb(input.env, input.workspaceRealPath, input.forbiddenRoots);
  if (!opened.ok) {
    return { ok: false, reason: opened.reason };
  }
  try {
    const value = atomic(opened.db, () => fn(opened.db, opened.dbPath));
    return { ok: true, value };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  } finally {
    try {
      opened.db.close();
    } catch {
      // Ignore close error.
    }
  }
}

export interface ServiceOccupancyClaim {
  readonly workspaceRealPath: string;
  readonly controlRootRealPath: string;
  readonly pendingProjectId: string | null;
  readonly existedActive: boolean;
}

/** Acquire authoritative `workspace_occupancy` coordination BEFORE formal service registration mutates
 * `control.sqlite` or `.milestone-flow/state.sqlite` (AC-2a-13 & AC-2a-16).
 * Throws `ProtocolError('FORBIDDEN', ..., 'MANUAL_PROJECT_NOT_MANAGEABLE')` if workspace is manual-mode. */
export function claimServiceOccupancyForRegistration(input: {
  readonly workspaceRealPath: string;
  readonly controlRootRealPath: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): ServiceOccupancyClaim {
  if (isWorkspaceManualOccupiedReadOnly(input.workspaceRealPath, input.env)) {
    throw new ProtocolError(
      "FORBIDDEN",
      "Workspace is initialized in manual mode and cannot be registered by the background service.",
      "MANUAL_PROJECT_NOT_MANAGEABLE",
    );
  }

  const pendingId = `pending-service:${randomUUID()}`;
  const nowIso = new Date().toISOString();

  let claimError: ProtocolError | null = null;
  const txRes = withOccupancyWriteTransaction<ServiceOccupancyClaim | null>(
    { ...(input.env !== undefined ? { env: input.env } : {}), workspaceRealPath: input.workspaceRealPath },
    (db): ServiceOccupancyClaim | null => {
      const existing = db
        .prepare("SELECT * FROM workspace_occupancy WHERE workspace_real_path=? LIMIT 1")
        .get(input.workspaceRealPath) as WorkspaceOccupancyRow | undefined;

      if (existing) {
        if (existing.owner_mode === "manual") {
          claimError = new ProtocolError(
            "FORBIDDEN",
            "Workspace is occupied in manual mode and cannot be managed by the background service.",
            "MANUAL_PROJECT_NOT_MANAGEABLE",
          );
          return null;
        }
        if (existing.control_root_real_path !== input.controlRootRealPath) {
          claimError = new ProtocolError(
            "PATH_CONFLICT",
            "Workspace is already occupied by a different formal service control store.",
            "WORKSPACE_OCCUPIED_OTHER_CONTROL",
          );
          return null;
        }
        return {
          workspaceRealPath: input.workspaceRealPath,
          controlRootRealPath: input.controlRootRealPath,
          pendingProjectId: null,
          existedActive: existing.state === "active",
        };
      }

      db.prepare(
        `INSERT INTO workspace_occupancy(
           workspace_real_path, owner_mode, project_id, manual_store_id,
           control_root_real_path, state, created_at, updated_at)
         VALUES(?, 'service', ?, NULL, ?, 'initializing', ?, ?)`,
      ).run(input.workspaceRealPath, pendingId, input.controlRootRealPath, nowIso, nowIso);

      return {
        workspaceRealPath: input.workspaceRealPath,
        controlRootRealPath: input.controlRootRealPath,
        pendingProjectId: pendingId,
        existedActive: false,
      };
    },
  );

  if (claimError !== null) {
    throw claimError;
  }
  if (!txRes.ok || txRes.value === null) {
    throw new ProtocolError(
      "PROJECT_UNAVAILABLE",
      `Unable to coordinate workspace occupancy: ${txRes.ok ? "unknown" : txRes.reason}`,
      "OCCUPANCY_UNVERIFIABLE",
    );
  }
  return txRes.value;
}

/** Finalize a formal service occupancy claim to `state = 'active'` with the committed `project_id`. */
export function activateServiceOccupancy(input: {
  readonly claim: ServiceOccupancyClaim;
  readonly projectId: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): void {
  const nowIso = new Date().toISOString();
  const res = withOccupancyWriteTransaction(
    { ...(input.env !== undefined ? { env: input.env } : {}), workspaceRealPath: input.claim.workspaceRealPath },
    (db) => {
      if (input.claim.pendingProjectId !== null) {
        db.prepare(
          `UPDATE workspace_occupancy
           SET project_id=?, state='active', updated_at=?
           WHERE workspace_real_path=? AND owner_mode='service' AND project_id=? AND state='initializing'`,
        ).run(input.projectId, nowIso, input.claim.workspaceRealPath, input.claim.pendingProjectId);
      } else {
        db.prepare(
          `UPDATE workspace_occupancy
           SET project_id=?, state='active', updated_at=?
           WHERE workspace_real_path=? AND owner_mode='service' AND control_root_real_path=?`,
        ).run(input.projectId, nowIso, input.claim.workspaceRealPath, input.claim.controlRootRealPath);
      }
    },
  );
  if (!res.ok) {
    throw new ProtocolError(
      "PROJECT_UNAVAILABLE",
      `Failed to activate service workspace occupancy: ${res.reason}`,
      "OCCUPANCY_UNVERIFIABLE",
    );
  }
}

/** Release a freshly created `initializing` service occupancy claim if registration failed before commit. */
export function releasePendingServiceOccupancy(input: {
  readonly claim: ServiceOccupancyClaim;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): void {
  if (input.claim.pendingProjectId === null || input.claim.existedActive) {
    return;
  }
  withOccupancyWriteTransaction(
    { ...(input.env !== undefined ? { env: input.env } : {}), workspaceRealPath: input.claim.workspaceRealPath },
    (db) => {
      db.prepare(
        `DELETE FROM workspace_occupancy
         WHERE workspace_real_path=? AND owner_mode='service' AND project_id=? AND state='initializing'`,
      ).run(input.claim.workspaceRealPath, input.claim.pendingProjectId);
    },
  );
}

/** Coordinate formal project relocation against occupancy.sqlite: forbid adopting manual workspaces
 * and update the workspace path cleanly after relocation succeeds. */
export function assertNotManualOccupiedForRelocation(input: {
  readonly targetWorkspaceRealPath: string;
  readonly controlRootRealPath: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): void {
  if (isWorkspaceManualOccupiedReadOnly(input.targetWorkspaceRealPath, input.env)) {
    throw new ProtocolError(
      "FORBIDDEN",
      "Target workspace is manual-mode and cannot be adopted by relocation.",
      "MANUAL_PROJECT_NOT_MANAGEABLE",
    );
  }
  const occLoc = resolveOccupancyDbLocation(input.env, input.targetWorkspaceRealPath);
  if (occLoc.ok && occLoc.dbExists) {
    const snap = readSqliteViaConsistentSnapshot(occLoc.dbPath, (db) => {
      const hasTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_occupancy'").get(),
      );
      if (!hasTable) return null;
      return (
        (db
          .prepare("SELECT owner_mode, control_root_real_path FROM workspace_occupancy WHERE workspace_real_path=? LIMIT 1")
          .get(input.targetWorkspaceRealPath) as
          | { readonly owner_mode: string; readonly control_root_real_path: string }
          | undefined) ?? null
      );
    });
    if (snap.ok && snap.value !== null) {
      if (snap.value.owner_mode === "manual") {
        throw new ProtocolError(
          "FORBIDDEN",
          "Target workspace is occupied in manual mode.",
          "MANUAL_PROJECT_NOT_MANAGEABLE",
        );
      }
      if (snap.value.control_root_real_path !== input.controlRootRealPath) {
        throw new ProtocolError(
          "PATH_CONFLICT",
          "Target workspace is occupied by a different formal control store.",
        );
      }
    }
  }
}

export function recordServiceRelocationOccupancy(input: {
  readonly oldWorkspaceRealPath: string;
  readonly newWorkspaceRealPath: string;
  readonly projectId: string;
  readonly controlRootRealPath: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): void {
  const nowIso = new Date().toISOString();
  withOccupancyWriteTransaction(
    { ...(input.env !== undefined ? { env: input.env } : {}), workspaceRealPath: input.newWorkspaceRealPath },
    (db) => {
      if (input.oldWorkspaceRealPath !== input.newWorkspaceRealPath) {
        db.prepare(
          `DELETE FROM workspace_occupancy
           WHERE workspace_real_path=? AND owner_mode='service' AND project_id=?`,
        ).run(input.oldWorkspaceRealPath, input.projectId);
      }
      db.prepare(
        `INSERT INTO workspace_occupancy(
           workspace_real_path, owner_mode, project_id, manual_store_id,
           control_root_real_path, state, created_at, updated_at)
         VALUES(?, 'service', ?, NULL, ?, 'active', ?, ?)
         ON CONFLICT(workspace_real_path) DO UPDATE SET
           project_id = excluded.project_id,
           control_root_real_path = excluded.control_root_real_path,
           state = 'active',
           updated_at = excluded.updated_at`,
      ).run(
        input.newWorkspaceRealPath,
        input.projectId,
        input.controlRootRealPath,
        nowIso,
        nowIso,
      );
    },
  );
}

/** Helper to resolve the effective MF home directory from env + userHome. */
export function resolveEffectiveMfHome(
  env?: Readonly<Record<string, string | undefined>>,
): string {
  return defaultMilestoneFlowHome(env);
}
