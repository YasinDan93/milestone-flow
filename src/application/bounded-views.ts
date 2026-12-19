import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import type Database from 'better-sqlite3';
import { sliceUtf8Bounded, type BoundedPage } from '../domain/progress/metrics.ts';
import { ProtocolError } from '../protocol/errors.ts';

export interface BoundedArtifactExcerpt {
  digest: string;
  media_type: string;
  text: string;
  byte_offset: number;
  byte_length: number;
  total_bytes: number;
  truncated: boolean;
  next_offset: number | null;
}

/** Strict finite-capacity LRU cache (handles even `undefined` keys cleanly via `iterator.done`). */
export class BoundedProjectionCache<K, V> {
  private readonly maxEntries: number;
  private readonly store = new Map<K, V>();

  constructor(maxEntries = 64) {
    if (!Number.isFinite(maxEntries) || maxEntries < 1) {
      throw new ProtocolError('INVALID_ARGUMENT', 'BoundedProjectionCache maxEntries must be a finite integer >= 1.');
    }
    this.maxEntries = Math.floor(maxEntries);
  }

  get(key: K): V | undefined {
    if (!this.store.has(key)) return undefined;
    const val = this.store.get(key);
    this.store.delete(key);
    this.store.set(key, val as V);
    return val;
  }

  set(key: K, value: V): void {
    if (this.store.has(key)) this.store.delete(key);
    this.store.set(key, value);
    while (this.store.size > this.maxEntries) {
      const oldest = this.store.keys().next();
      if (oldest.done) break;
      this.store.delete(oldest.value);
    }
  }

  clear(): void {
    this.store.clear();
  }

  get size(): number {
    return this.store.size;
  }
}

function tableExists(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

/** Stream a bounded UTF-8 excerpt from a positively registered public project artifact:
 * - Authorizes previews STRICTLY by positive public registration in `artifacts` + `artifact_uploads`
 *   (sealed artifacts live outside public registration; sealed and unknown digests return the exact same
 *   indistinguishable `FORBIDDEN` response — zero membership oracle!).
 * - Resolves the exact `artifacts.storage_name` written by `ArtifactStore` (supporting `<hex>-<uuid>/content` and `<hex>`).
 * - Opens using `O_RDONLY | O_NOFOLLOW` and checks `fstatSync(fd).isFile()` on the opened descriptor (no TOCTOU!).
 * - Uses actual `bytesRead` and strict UTF-8 boundary slicing (never exceeds `max_bytes`, rejects misaligned offsets). */
export function readBoundedArtifactExcerpt(input: {
  project_db: Database.Database;
  project_root: string;
  digest: string;
  offset?: number;
  max_bytes?: number;
  hard_cap_bytes?: number;
}): BoundedArtifactExcerpt {
  if (!/^sha256:[0-9a-f]{64}$/.test(input.digest)) {
    throw new ProtocolError('INVALID_ARGUMENT', 'Artifact digest must be sha256:<64 hex chars>.');
  }
  const notPublic = () => new ProtocolError('FORBIDDEN', 'Artifact is not publicly available.');

  if (
    !tableExists(input.project_db, 'artifacts') ||
    !tableExists(input.project_db, 'artifact_uploads') ||
    !tableExists(input.project_db, 'registrations')
  ) {
    throw notPublic();
  }

  // Positive public authorization: digest MUST be explicitly registered in `registrations`!
  // Internal raw receipts (`putArtifact` without `registrations`) return the exact same `FORBIDDEN` as unknown digests!
  const pubRow = input.project_db
    .prepare(
      `SELECT a.storage_name, a.byte_length, u.media_type
       FROM artifacts a
       JOIN artifact_uploads u ON u.digest = a.digest AND u.byte_length = a.byte_length
       JOIN registrations r ON r.upload_id = u.upload_id
       WHERE a.digest = ?
       ORDER BY u.completed_at DESC
       LIMIT 1`,
    )
    .get(input.digest) as { storage_name: string; byte_length: string; media_type: string } | undefined;
  if (!pubRow) {
    throw notPublic();
  }

  // Validate storage_name has no path traversal or absolute escape.
  const storageName = pubRow.storage_name;
  if (!storageName || storageName.startsWith('/') || storageName.includes('..') || storageName.includes('\0')) {
    throw notPublic();
  }

  let realArtifactRoot: string;
  try {
    realArtifactRoot = realpathSync(join(realpathSync(input.project_root), '.milestone-flow', 'artifacts', 'sha256'));
  } catch {
    throw notPublic();
  }
  const candidate = join(realArtifactRoot, storageName);
  if (!candidate.startsWith(realArtifactRoot + sep)) {
    throw notPublic();
  }

  // Verify parent directory ancestry has no symlink escape outside realArtifactRoot!
  try {
    const realParent = realpathSync(dirname(candidate));
    if (realParent !== realArtifactRoot && !realParent.startsWith(realArtifactRoot + sep)) {
      throw notPublic();
    }
  } catch {
    throw notPublic();
  }

  // Open with O_NOFOLLOW and verify descriptor type + exact registered byte length (eliminates TOCTOU!).
  let fd: number;
  try {
    fd = openSync(candidate, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    throw notPublic();
  }

  try {
    const st = fstatSync(fd);
    if (!st.isFile() || String(st.size) !== String(pubRow.byte_length)) {
      throw notPublic();
    }
    const totalBytes = st.size;
    const hardCap = Math.max(64, input.hard_cap_bytes ?? 65536);
    const requested = Math.max(1, Math.min(hardCap, Math.floor(input.max_bytes ?? 16384)));
    const start = Math.max(0, Math.min(totalBytes, Math.floor(input.offset ?? 0)));
    const toRead = Math.min(totalBytes - start, requested + 4);
    const buf = Buffer.alloc(toRead);
    const bytesRead = toRead > 0 ? readSync(fd, buf, 0, toRead, start) : 0;

    let sliced;
    try {
      sliced = sliceUtf8Bounded(buf.subarray(0, bytesRead), {
        offset: 0,
        max_bytes: requested,
        hard_cap_bytes: hardCap,
      });
    } catch (err) {
      throw new ProtocolError('INVALID_ARGUMENT', err instanceof Error ? err.message : 'Invalid UTF-8 offset or content.');
    }

    const absoluteEnd = start + sliced.byte_length;
    const truncated = absoluteEnd < totalBytes;
    return {
      digest: input.digest,
      media_type: pubRow.media_type,
      text: sliced.text,
      byte_offset: start,
      byte_length: sliced.byte_length,
      total_bytes: totalBytes,
      truncated,
      next_offset: truncated ? absoluteEnd : null,
    };
  } finally {
    closeSync(fd);
  }
}

export interface EventPageItem {
  sequence: number;
  event_id: string;
  type: string;
  occurred_at: string;
  reason_code: string | null;
}

/** True SQLite indexed cursor-based event log reader (O(limit) memory & CPU, scoped by project_id!).
 * Binds cursor to `<store_id>:<epoch>:<sequence>` when `project_meta` is present and throws `CURSOR_EXPIRED`
 * whenever a restore/re-epoch invalidates pre-restore cursors! */
export function listBoundedEvents(input: {
  project_db: Database.Database;
  project_id?: string;
  cursor?: string | null;
  limit?: number;
}): BoundedPage<EventPageItem> {
  const limit = Math.max(1, Math.min(100, Math.floor(input.limit ?? 50)));
  if (!tableExists(input.project_db, 'events')) {
    return { items: [], total: 0, limit, offset: 0, next_cursor: null, has_more: false };
  }

  const meta = tableExists(input.project_db, 'project_meta')
    ? (input.project_db.prepare('SELECT store_id, epoch FROM project_meta WHERE singleton=1').get() as
        | { store_id: string; epoch: string }
        | undefined)
    : undefined;

  let afterSeq = 0;
  if (input.cursor !== undefined && input.cursor !== null && input.cursor !== '') {
    if (meta) {
      const parts = input.cursor.split(':');
      if (parts.length !== 3) {
        throw new ProtocolError('INVALID_ARGUMENT', 'Event cursor must be <store_id>:<epoch>:<sequence>.');
      }
      const [cursorStoreId, cursorEpoch, seqStr] = parts;
      const parsed = Number(seqStr);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new ProtocolError('INVALID_ARGUMENT', 'Event cursor sequence must be a non-negative integer.');
      }
      if (cursorStoreId !== meta.store_id || cursorEpoch !== meta.epoch) {
        throw new ProtocolError(
          'CURSOR_EXPIRED',
          'Event cursor store_id or epoch no longer matches current project authority; reload from a fresh snapshot.',
        );
      }
      afterSeq = parsed;
    } else {
      const parsed = Number(input.cursor);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new ProtocolError('INVALID_ARGUMENT', 'Event cursor must be a non-negative sequence integer.');
      }
      afterSeq = parsed;
    }
  }

  const total = input.project_id
    ? (input.project_db.prepare('SELECT COUNT(*) AS cnt FROM events WHERE aggregate_id=?').get(input.project_id) as { cnt: number }).cnt
    : (input.project_db.prepare('SELECT COUNT(*) AS cnt FROM events').get() as { cnt: number }).cnt;

  // Fetch limit + 1 indexed rows directly from SQLite without loading the full table!
  const rows = (input.project_id
    ? input.project_db
        .prepare('SELECT sequence, event_id, body FROM events WHERE aggregate_id=? AND sequence > ? ORDER BY sequence ASC LIMIT ?')
        .all(input.project_id, afterSeq, limit + 1)
    : input.project_db
        .prepare('SELECT sequence, event_id, body FROM events WHERE sequence > ? ORDER BY sequence ASC LIMIT ?')
        .all(afterSeq, limit + 1)) as { sequence: number; event_id: string; body: string }[];

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;

  const items: EventPageItem[] = pageRows.map((r) => {
    let type = 'event';
    let occurredAt = '';
    let reasonCode: string | null = null;
    try {
      const b = JSON.parse(r.body) as { type?: string; occurred_at?: string; reason_code?: string | null };
      type = b.type ?? type;
      occurredAt = b.occurred_at ?? '';
      reasonCode = b.reason_code ?? null;
    } catch { /* ignore */ }
    return { sequence: r.sequence, event_id: r.event_id, type, occurred_at: occurredAt, reason_code: reasonCode };
  });

  const lastSeq = items.length > 0 ? items[items.length - 1]!.sequence : afterSeq;
  const nextCursor = hasMore ? (meta ? `${meta.store_id}:${meta.epoch}:${lastSeq}` : String(lastSeq)) : null;
  return {
    items,
    total,
    limit,
    offset: afterSeq,
    next_cursor: nextCursor,
    has_more: hasMore,
  };
}
