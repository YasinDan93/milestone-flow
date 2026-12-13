import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type Database from 'better-sqlite3';
import { digestBytes } from '../protocol/canonical-json.ts';
import { getEmbeddedSchemaSql } from './embedded-schemas.ts';
import { ProtocolError } from '../protocol/errors.ts';
import { assertUuid } from '../protocol/scalars.ts';
import type { ArtifactRef } from '../protocol/records.ts';
import type { ArtifactStore } from './artifacts.ts';

export type StoreRole = 'project' | 'control';
export interface Migration { version: number; sql: string; digest: string }
export interface MigrationStage { phase: 'after_sql_before_journal'; version: number }
export type MigrationObserver = (stage: MigrationStage) => void;
export interface ProjectMeta {
  project_id: string; store_id: string; epoch: string;
  state_version: number; event_sequence: string;
}

export function projectMeta(db: Database.Database): ProjectMeta {
  const row = db.prepare('SELECT * FROM project_meta WHERE singleton=1').get() as ProjectMeta | undefined;
  if (!row) throw new ProtocolError('PROJECT_UNAVAILABLE', 'Missing project identity.');
  return row;
}

/** No asynchronous callback may retain a SQLite transaction or capability. */
export function atomic<T>(db: Database.Database, action: () => T): T {
  if (db.inTransaction) throw new Error('Nested storage operation.');
  return db.transaction(() => {
    const value = action();
    if (value && typeof (value as { then?: unknown }).then === 'function') {
      throw new Error('Storage transactions must be synchronous.');
    }
    return value;
  }).immediate();
}

export function nextVersion(db: Database.Database): number {
  const current = projectMeta(db).state_version;
  if (!Number.isSafeInteger(current) || current >= Number.MAX_SAFE_INTEGER) {
    throw new ProtocolError('PROJECT_UNAVAILABLE', 'Project version exhausted.');
  }
  const next = current + 1;
  db.prepare('UPDATE project_meta SET state_version=? WHERE singleton=1').run(next);
  return next;
}

export function foundationMigration(role: StoreRole): Migration {
  const file = role === 'project' ? '001-initial.sql' : '002-control-foundation.sql';
  let bytes: Buffer;
  try {
    bytes = readFileSync(new URL('./schema/' + file, import.meta.url));
  } catch {
    const embedded = getEmbeddedSchemaSql(file);
    if (embedded === null) throw new Error(`Missing embedded migration: ${file}`);
    bytes = Buffer.from(embedded, 'utf8');
  }
  const sql = bytes.toString('utf8');
  if (!Buffer.from(sql).equals(bytes)) throw new Error('Migration must be exact UTF-8.');
  return { version: role === 'project' ? 1 : 2, sql, digest: digestBytes(bytes) };
}

function checkedManifest(manifest: readonly Migration[], base: Migration): Migration[] {
  if (!Array.isArray(manifest) || manifest.length === 0) throw new Error('Complete migration manifest required.');
  const copies = manifest.map(m => ({ version: m.version, digest: m.digest, sql: m.sql }));
  let prior = 0;
  const digests = new Set<string>();
  for (const m of copies) {
    if (!Number.isSafeInteger(m.version) || m.version <= prior || typeof m.sql !== 'string'
      || digestBytes(Buffer.from(m.sql, 'utf8')) !== m.digest || digests.has(m.digest)) {
      throw new Error('Invalid, changed or out-of-order migration.');
    }
    prior = m.version;
    digests.add(m.digest);
  }
  const first = copies[0]!;
  if (first.version !== base.version || first.digest !== base.digest || first.sql !== base.sql) {
    throw new Error('Manifest does not start with the approved store foundation.');
  }
  return copies;
}

export function migrationHistory(db: Database.Database, base: Migration): Migration[] {
  const rows = db.prepare('SELECT version, digest, sql FROM schema_journal ORDER BY version').all() as Migration[];
  checkedManifest(rows, base);
  return rows;
}

function observe(observer: MigrationObserver | undefined, version: number): void {
  const result: unknown = observer?.({ phase: 'after_sql_before_journal', version });
  if (result && typeof (result as { then?: unknown }).then === 'function') {
    throw new Error('Migration observer must be synchronous.');
  }
}

function checkForeignKeys(db: Database.Database): void {
  const violations = db.pragma('foreign_key_check');
  if (!Array.isArray(violations) || violations.length !== 0) {
    throw new Error('Migration violates foreign keys.');
  }
}

export function initializeDatabase(
  db: Database.Database, base: Migration, initialize: () => void, observer?: MigrationObserver,
): void {
  checkedManifest([base], base);
  atomic(db, () => {
    db.exec(base.sql);
    observe(observer, base.version);
    db.prepare('INSERT INTO schema_journal(version,digest,sql) VALUES(?,?,?)')
      .run(base.version, base.digest, base.sql);
    initialize();
    checkForeignKeys(db);
  });
}

/** Trusted release input only. Validate the complete applied prefix before any DDL. */
export function applyMigrations(
  db: Database.Database, base: Migration, completeManifest: readonly Migration[], observer?: MigrationObserver,
): void {
  const manifest = checkedManifest(completeManifest, base);
  atomic(db, () => {
    const history = migrationHistory(db, base);
    for (let i = 0; i < history.length; i++) {
      const actual = history[i]!;
      const supplied = manifest[i];
      if (!supplied || supplied.version !== actual.version || supplied.digest !== actual.digest
        || supplied.sql !== actual.sql) throw new Error('Manifest changed or omitted applied history.');
    }
    for (const m of manifest.slice(history.length)) {
      db.exec(m.sql);
      if (!db.inTransaction) throw new Error('Migration escaped its transaction.');
      observe(observer, m.version);
      checkForeignKeys(db);
      db.prepare('INSERT INTO schema_journal(version,digest,sql) VALUES(?,?,?)')
        .run(m.version, m.digest, m.sql);
    }
  });
}

export interface RawReceipt {
  project_id: string; attempt_id: string; source_namespace: string;
  native_receipt_id: string; kind: 'result' | 'usage' | 'effect';
  received_at: string; media_type: string; bytes: Uint8Array;
}
export interface ReceiptIntake {
  receipt_id: string; original: ArtifactRef; validation: 'pending' | 'valid' | 'rejected' | 'conflict';
}
export interface ReceiptRow extends ReceiptIntake {
  project_id: string; attempt_id: string; source_namespace: string;
  native_receipt_id: string; kind: string; received_at: string;
  state_version: number; conflicting_originals: ArtifactRef[];
}
interface StoredReceipt {
  receipt_id: string; project_id: string; attempt_id: string; source_namespace: string;
  native_receipt_id: string; kind: string; received_at: string; original_upload_id: string;
  validation: ReceiptIntake['validation']; state_version: number;
}

function uploadRef(db: Database.Database, id: string): ArtifactRef {
  const ref = db.prepare('SELECT digest,byte_length,media_type FROM artifact_uploads WHERE upload_id=?')
    .get(id) as ArtifactRef | undefined;
  if (!ref) throw new ProtocolError('EVIDENCE_INVALID', 'Missing receipt original.');
  return { ...ref };
}

export function receiptRow(db: Database.Database, row: StoredReceipt): ReceiptRow {
  const original = uploadRef(db, row.original_upload_id);
  const variants = db.prepare('SELECT upload_id FROM receipt_originals WHERE receipt_id=? AND digest<>? ORDER BY digest')
    .all(row.receipt_id, original.digest) as { upload_id: string }[];
  const { original_upload_id: _upload, ...fields } = row;
  return { ...fields, original, conflicting_originals: variants.map(v => uploadRef(db, v.upload_id)) };
}

export function* receiptRows(db: Database.Database): IterableIterator<StoredReceipt> {
  const query = db.prepare('SELECT * FROM receipts WHERE receipt_id>? ORDER BY receipt_id LIMIT 100');
  let after = '';
  for (;;) {
    // Complete each SQLite statement before callers query or write this connection.
    const batch = query.all(after) as StoredReceipt[];
    if (!batch.length) return;
    for (const row of batch) { after = row.receipt_id; yield row; }
  }
}

export async function appendRawReceipt(
  db: Database.Database, artifacts: ArtifactStore, projectId: string, input: RawReceipt,
): Promise<ReceiptIntake> {
  // The caller supplies raw claims; no local attempt is created or inferred.
  const r = { ...input };
  assertUuid(r.project_id);
  assertUuid(r.attempt_id);
  if (r.project_id !== projectId || !['result', 'usage', 'effect'].includes(r.kind)
    || typeof r.source_namespace !== 'string' || !r.source_namespace
    || typeof r.native_receipt_id !== 'string' || !r.native_receipt_id
    || typeof r.received_at !== 'string' || !Number.isFinite(Date.parse(r.received_at))
    || typeof r.media_type !== 'string' || !(r.bytes instanceof Uint8Array)) {
    throw new ProtocolError('INVALID_ARGUMENT', 'Invalid raw receipt.');
  }
  const original: ArtifactRef = {
    digest: digestBytes(r.bytes), byte_length: String(r.bytes.byteLength), media_type: r.media_type,
  };
  const uploadId = randomUUID();
  // Snapshot mutable input chunks as the artifact writer consumes them.
  async function* source() { yield r.bytes; }
  await artifacts.putArtifact(uploadId, source(), original);
  return atomic<ReceiptIntake>(db, () => {
    let row = db.prepare('SELECT * FROM receipts WHERE source_namespace=? AND native_receipt_id=? AND kind=?')
      .get(r.source_namespace, r.native_receipt_id, r.kind) as StoredReceipt | undefined;
    if (!row) {
      const version = nextVersion(db);
      const receiptId = randomUUID();
      db.prepare('INSERT INTO receipts VALUES(?,?,?,?,?,?,?,?,?,?)').run(
        receiptId, projectId, r.attempt_id, r.source_namespace, r.native_receipt_id, r.kind,
        r.received_at, uploadId, 'pending', version,
      );
      db.prepare('INSERT INTO receipt_originals VALUES(?,?,?)').run(receiptId, original.digest, uploadId);
      return { receipt_id: receiptId, original, validation: 'pending' };
    }
    const known = db.prepare('SELECT 1 FROM receipt_originals WHERE receipt_id=? AND digest=?')
      .get(row.receipt_id, original.digest);
    if (!known) {
      const version = nextVersion(db);
      db.prepare('INSERT INTO receipt_originals VALUES(?,?,?)').run(row.receipt_id, original.digest, uploadId);
      db.prepare("UPDATE receipts SET validation='conflict',state_version=? WHERE receipt_id=?")
        .run(version, row.receipt_id);
      row = { ...row, validation: 'conflict', state_version: version };
    }
    return { receipt_id: row.receipt_id, original: uploadRef(db, row.original_upload_id), validation: row.validation };
  });
}
