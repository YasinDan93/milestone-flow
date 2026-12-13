import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import type Database from 'better-sqlite3';
import { canonicalStringify } from '../protocol/canonical-json.ts';
import { ProtocolError } from '../protocol/errors.ts';
import { assertRecord } from '../protocol/records.ts';
import type { ArtifactRef } from '../protocol/records.ts';
import { assertUuid } from '../protocol/scalars.ts';
import { atomic } from './project-store.ts';

export interface PlatformFiles {
  write(handle: FileHandle, bytes: Uint8Array): Promise<void>;
  flush(handle: FileHandle): Promise<void>;
  rename(source: string, target: string): Promise<void>;
  syncDirectory(directoryPath: string): Promise<void>;
}
interface ArtifactRow { digest: string; byte_length: string; storage_name: string }
interface CompletedUpload extends ArtifactRef { storage_name: string }
const CHUNK = 1024 * 1024;

function checkedRef(value: ArtifactRef): ArtifactRef {
  assertRecord('ArtifactRef', value);
  return JSON.parse(canonicalStringify(value)) as ArtifactRef;
}
function sameRef(a: ArtifactRef, b: ArtifactRef): boolean {
  return a.digest === b.digest && a.byte_length === b.byte_length && a.media_type === b.media_type;
}
function invalidBytes(): never {
  throw new ProtocolError('EVIDENCE_INVALID', 'Artifact length, digest or publication is invalid.');
}

export class ArtifactStore {
  private readonly db: Database.Database;
  private readonly root: string;
  private readonly files: PlatformFiles | undefined;
  private readonly checkOpen: () => void;

  constructor(db: Database.Database, root: string, files: PlatformFiles | undefined, checkOpen: () => void) {
    this.db = db; this.root = root; this.files = files; this.checkOpen = checkOpen;
  }

  private path(name: string): string {
    const path = join(this.root, name);
    const rel = relative(this.root, path);
    if (!name || isAbsolute(name) || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
      return invalidBytes();
    }
    return path;
  }

  private async verifyFile(name: string, expected: ArtifactRef): Promise<void> {
    const handle = await open(this.path(name), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile() || stat.size !== BigInt(expected.byte_length)) invalidBytes();
      const hash = createHash('sha256');
      const buffer = Buffer.allocUnsafe(CHUNK);
      let size = 0n;
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (!bytesRead) break;
        size += BigInt(bytesRead);
        hash.update(buffer.subarray(0, bytesRead));
      }
      if (size !== BigInt(expected.byte_length) || 'sha256:' + hash.digest('hex') !== expected.digest) invalidBytes();
    } finally { await handle.close(); }
  }

  private completed(uploadId: string): CompletedUpload | undefined {
    return this.db.prepare('SELECT u.digest,u.byte_length,u.media_type,a.storage_name '
      + 'FROM artifact_uploads u JOIN artifacts a ON a.digest=u.digest WHERE u.upload_id=?')
      .get(uploadId) as CompletedUpload | undefined;
  }

  async verifyUpload(uploadId: string, expectedValue: ArtifactRef): Promise<void> {
    this.checkOpen();
    assertUuid(uploadId);
    const expected = checkedRef(expectedValue);
    const row = this.completed(uploadId);
    if (!row || !sameRef(row, expected)) invalidBytes();
    await this.verifyFile(row.storage_name, expected);
    this.checkOpen();
  }

  async putArtifact(uploadId: string, source: AsyncIterable<Uint8Array>, expectedValue: ArtifactRef): Promise<ArtifactRef> {
    this.checkOpen();
    assertUuid(uploadId);
    const expected = checkedRef(expectedValue);
    const files = this.files;
    if (!files) throw new ProtocolError('PROJECT_UNAVAILABLE', 'A qualified PlatformFiles port is required.');
    const limit = BigInt(expected.byte_length);
    const known = this.db.prepare('SELECT digest,byte_length,storage_name FROM artifacts WHERE digest=?')
      .get(expected.digest) as ArtifactRow | undefined;
    if (known && known.byte_length !== expected.byte_length) invalidBytes();
    // Exclusive private directory gives rename a fresh destination, including
    // concurrent publications of the same digest. No accepted object is replaced.
    const publication = expected.digest.slice(7) + '-' + randomUUID();
    const directory = this.path(publication);
    const temporary = join(directory, 'pending');
    const destination = join(directory, 'content');
    let handle: FileHandle | undefined;
    if (!known) {
      await mkdir(directory, { mode: 0o700 });
      handle = await open(temporary, 'wx', 0o600);
    }
    const hash = createHash('sha256');
    let size = 0n;
    try {
      // Even a deduplicated digest must consume and verify this upload's stream.
      for await (const incoming of source) {
        if (!(incoming instanceof Uint8Array)) invalidBytes();
        for (let offset = 0; offset < incoming.byteLength; offset += CHUNK) {
          // The source cannot mutate a buffer while the port awaits its write.
          const chunk = Buffer.from(incoming.subarray(offset, offset + CHUNK));
          size += BigInt(chunk.length);
          if (size > limit) invalidBytes();
          hash.update(chunk);
          if (handle) await files.write(handle, chunk);
        }
      }
      if (size !== limit || 'sha256:' + hash.digest('hex') !== expected.digest) invalidBytes();
      if (handle) await files.flush(handle);
    } finally { if (handle) await handle.close(); }
    if (!known) {
      await files.rename(temporary, destination);
      await files.syncDirectory(directory);
      await files.syncDirectory(this.root);
    }
    this.checkOpen();
    const storageName = known?.storage_name ?? publication + '/content';
    // Verify the published bytes, not just the buffers handed to the file port.
    await this.verifyFile(storageName, expected);
    const prior = this.db.prepare('SELECT digest,byte_length,storage_name FROM artifacts WHERE digest=?')
      .get(expected.digest) as ArtifactRow | undefined;
    if (prior && prior.storage_name !== storageName) {
      if (prior.byte_length !== expected.byte_length) invalidBytes();
      await this.verifyFile(prior.storage_name, expected);
    }
    this.checkOpen();
    atomic(this.db, () => {
      this.db.prepare('INSERT INTO artifacts(digest,byte_length,storage_name,created_at) VALUES(?,?,?,?) '
        + 'ON CONFLICT(digest) DO NOTHING')
        .run(expected.digest, expected.byte_length, storageName, new Date().toISOString());
      const completed = this.completed(uploadId);
      if (completed) {
        if (!sameRef(completed, expected)) {
          throw new ProtocolError('IDEMPOTENCY_CONFLICT', 'Upload identity already completed with another artifact.');
        }
      } else {
        this.db.prepare('INSERT INTO artifact_uploads VALUES(?,?,?,?,?)')
          .run(uploadId, expected.digest, expected.byte_length, expected.media_type, new Date().toISOString());
      }
    });
    return expected;
  }

  /** Called only by the transaction capability after verifyUpload completed. */
  register(uploadId: string, expectedValue: ArtifactRef, stateVersion: number): { artifact: ArtifactRef } {
    const expected = checkedRef(expectedValue);
    const completed = this.completed(uploadId);
    if (!completed || !sameRef(completed, expected)) invalidBytes();
    this.db.prepare('INSERT INTO registrations(upload_id,artifact,state_version) VALUES(?,?,?)')
      .run(uploadId, canonicalStringify(expected), stateVersion);
    return { artifact: expected };
  }

  async *readArtifact(expectedValue: ArtifactRef): AsyncIterable<Uint8Array> {
    this.checkOpen();
    const expected = checkedRef(expectedValue);
    const row = this.db.prepare('SELECT digest,byte_length,storage_name FROM artifacts WHERE digest=?')
      .get(expected.digest) as ArtifactRow | undefined;
    if (!row || row.byte_length !== expected.byte_length) invalidBytes();
    await this.verifyFile(row.storage_name, expected);
    const handle = await open(this.path(row.storage_name), constants.O_RDONLY | constants.O_NOFOLLOW);
    const hash = createHash('sha256');
    let size = 0n;
    try {
      for (;;) {
        const buffer = Buffer.allocUnsafe(CHUNK);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (!bytesRead) break;
        size += BigInt(bytesRead);
        if (size > BigInt(expected.byte_length)) invalidBytes();
        const chunk = buffer.subarray(0, bytesRead);
        hash.update(chunk);
        yield chunk;
      }
      if (size !== BigInt(expected.byte_length) || 'sha256:' + hash.digest('hex') !== expected.digest) invalidBytes();
    } finally { await handle.close(); }
  }
}
