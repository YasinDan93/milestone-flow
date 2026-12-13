// Full-workspace single-read verification snapshot for MCP candidate review & promotion.
// Binds BOTH candidate scope files (`candidate_digest` v2) AND all non-candidate workspace
// context files (`verification_input_digest` v1) in ONE single read into memory, then materializes
// isolated verification workspaces EXCLUSIVELY from those frozen in-memory bytes (ZERO second reads
// from the mutable formal workspace during materialization!).
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { resolveExistingPathPosixOrder } from '../host/shared/trusted-paths.ts';
import { canonicalDigest } from '../protocol/canonical-json.ts';
import { ProtocolError } from '../protocol/errors.ts';
import { assertRelPath } from '../protocol/scalars.ts';
import type { PromotedFileSnapshot } from './promotion.ts';

export const VERIFICATION_SNAPSHOT_SKIP_DIRS = new Set(['.git', '.milestone-flow', 'node_modules']);

export interface VerificationInputManifestEntry {
  readonly path: string;
  readonly kind: 'file' | 'symlink';
  readonly sha256: string | null;
  readonly mode: number | null;
  readonly target: string | null;
}

export interface FullMcpVerificationSnapshot {
  readonly candidate_digest: string;
  readonly verification_input_digest: string;
  readonly entries: readonly PromotedFileSnapshot[];
  readonly detailed: ReadonlyArray<PromotedFileSnapshot & { readonly byte_length: number | null }>;
  readonly inputManifest: readonly VerificationInputManifestEntry[];
  readonly allFilesByPath: ReadonlyMap<string, { readonly bytes: Buffer; readonly mode: number }>;
}

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function walkWorkspaceSingleRead(
  realRoot: string,
  curRel: string,
  manifestOut: VerificationInputManifestEntry[],
  filesOut: Map<string, { readonly bytes: Buffer; readonly mode: number }>,
): void {
  const curAbs = curRel.length > 0 ? join(realRoot, curRel) : realRoot;
  const names = readdirSync(curAbs).sort(compareCodeUnit);
  for (let i = 0; i < names.length; i += 1) {
    const name = names[i]!;
    if (curRel.length === 0 && VERIFICATION_SNAPSHOT_SKIP_DIRS.has(name)) {
      continue;
    }
    if (VERIFICATION_SNAPSHOT_SKIP_DIRS.has(name)) {
      continue;
    }
    const rel = curRel.length > 0 ? `${curRel}/${name}` : name;
    const abs = join(realRoot, rel);
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) {
      const target = readlinkSync(abs);
      manifestOut.push({
        path: rel,
        kind: 'symlink',
        sha256: null,
        mode: null,
        target,
      });
      continue;
    }
    if (st.isDirectory()) {
      walkWorkspaceSingleRead(realRoot, rel, manifestOut, filesOut);
      continue;
    }
    if (st.isFile()) {
      const bytes = readFileSync(abs);
      const sha256 = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
      const mode = st.mode & 0o777;
      manifestOut.push({
        path: rel,
        kind: 'file',
        sha256,
        mode,
        target: null,
      });
      filesOut.set(rel, { bytes, mode });
    }
  }
}

/** Single-read strict capture of BOTH:
 * 1. Candidate scope paths (`candidate_digest` v2; strictly forbids symlinks / non-regular files in scope);
 * 2. ALL non-skipped workspace context files (`verification_input_digest` v1; stores exact in-memory bytes). */
export function captureFullVerificationInputSnapshot(
  rootDir: string,
  scopePaths: readonly string[],
): FullMcpVerificationSnapshot {
  const realRoot = resolveExistingPathPosixOrder(rootDir);
  const sortedScope = [...new Set(scopePaths)].sort(compareCodeUnit);
  if (sortedScope.length === 0) {
    throw new ProtocolError('INVALID_ARGUMENT', 'Candidate snapshot requires at least one scope path.');
  }

  // First walk the full workspace tree ONCE into memory (regular files + non-scope symlink metadata).
  const inputManifest: VerificationInputManifestEntry[] = [];
  const allFilesByPath = new Map<string, { readonly bytes: Buffer; readonly mode: number }>();
  walkWorkspaceSingleRead(realRoot, '', inputManifest, allFilesByPath);

  const entries: PromotedFileSnapshot[] = [];
  const detailed: Array<PromotedFileSnapshot & { readonly byte_length: number | null }> = [];
  const manifestByPath = new Map(inputManifest.map((m) => [m.path, m]));

  for (let i = 0; i < sortedScope.length; i += 1) {
    const relPath = sortedScope[i]!;
    assertRelPath(relPath);
    const abs = join(realRoot, relPath);
    const relCheck = relative(realRoot, abs);
    if (!relCheck || relCheck.startsWith('..') || relCheck.includes(`${sep}..${sep}`)) {
      throw new ProtocolError('FORBIDDEN', `Path escapes workspace root: ${relPath}`, 'PATH_ESCAPE');
    }

    // Strictly verify NO intermediate or leaf symlink/non-regular file along scopePath!
    if (existsSync(abs)) {
      const parts = relPath.split('/');
      let walk = realRoot;
      for (let j = 0; j < parts.length; j += 1) {
        walk = join(walk, parts[j]!);
        const segStat = lstatSync(walk);
        if (segStat.isSymbolicLink()) {
          throw new ProtocolError(
            'FORBIDDEN',
            `Symlink is forbidden inside candidate scope: ${parts.slice(0, j + 1).join('/')}`,
            'SYMLINK_FORBIDDEN',
          );
        }
        if (j < parts.length - 1 && !segStat.isDirectory()) {
          throw new ProtocolError('FORBIDDEN', `Non-directory parent in candidate scope: ${relPath}`);
        }
        if (j === parts.length - 1 && !segStat.isFile()) {
          throw new ProtocolError('FORBIDDEN', `Non-regular file is forbidden inside candidate scope: ${relPath}`);
        }
      }
    } else {
      // Also catch dangling leaf symlink (existsSync returns false for broken symlinks!)
      try {
        const leafStat = lstatSync(abs);
        if (leafStat.isSymbolicLink()) {
          throw new ProtocolError(
            'FORBIDDEN',
            `Symlink is forbidden inside candidate scope: ${relPath}`,
            'SYMLINK_FORBIDDEN',
          );
        }
      } catch (err) {
        if (err instanceof ProtocolError) throw err;
      }
    }

    const captured = allFilesByPath.get(relPath);
    const manifestItem = manifestByPath.get(relPath);
    if (!captured || !manifestItem || manifestItem.kind !== 'file') {
      const snap: PromotedFileSnapshot = { path: relPath, present: false, sha256: null, mode: null };
      entries.push(snap);
      detailed.push({ ...snap, byte_length: null });
      continue;
    }

    const snap: PromotedFileSnapshot = {
      path: relPath,
      present: true,
      sha256: manifestItem.sha256,
      mode: manifestItem.mode,
    };
    entries.push(snap);
    detailed.push({ ...snap, byte_length: captured.bytes.length });
  }

  const candidate_digest = canonicalDigest({ version: 2, entries });
  const verification_input_digest = canonicalDigest({
    version: 1,
    candidate_digest,
    inputs: inputManifest,
  });

  return {
    candidate_digest,
    verification_input_digest,
    entries,
    detailed,
    inputManifest,
    allFilesByPath,
  };
}

export function verificationSnapshotsMatchExact(
  a: FullMcpVerificationSnapshot,
  b: FullMcpVerificationSnapshot,
): boolean {
  if (
    a.candidate_digest !== b.candidate_digest ||
    a.verification_input_digest !== b.verification_input_digest ||
    a.entries.length !== b.entries.length ||
    a.inputManifest.length !== b.inputManifest.length
  ) {
    return false;
  }
  for (let i = 0; i < a.entries.length; i += 1) {
    const ea = a.entries[i]!;
    const eb = b.entries[i]!;
    if (
      ea.path !== eb.path ||
      ea.present !== eb.present ||
      ea.sha256 !== eb.sha256 ||
      ea.mode !== eb.mode
    ) {
      return false;
    }
  }
  for (let i = 0; i < a.inputManifest.length; i += 1) {
    const ma = a.inputManifest[i]!;
    const mb = b.inputManifest[i]!;
    if (
      ma.path !== mb.path ||
      ma.kind !== mb.kind ||
      ma.sha256 !== mb.sha256 ||
      ma.mode !== mb.mode ||
      ma.target !== mb.target
    ) {
      return false;
    }
  }
  return true;
}

/** Verify that an isolated materialized snapshot directory still matches EVERY materialized file
 * of `expected` (same candidate_digest, same regular-file hashes/modes, zero extra files or symlinks). */
export function isMaterializedSnapshotUnmodified(
  snapshotDir: string,
  scopePaths: readonly string[],
  expected: FullMcpVerificationSnapshot,
): boolean {
  try {
    const after = captureFullVerificationInputSnapshot(snapshotDir, scopePaths);
    if (after.candidate_digest !== expected.candidate_digest) return false;
    const expectedFiles = expected.inputManifest.filter((e) => e.kind === 'file');
    if (after.inputManifest.length !== expectedFiles.length) return false;
    for (let i = 0; i < expectedFiles.length; i += 1) {
      const a = after.inputManifest[i]!;
      const b = expectedFiles[i]!;
      if (a.path !== b.path || a.kind !== 'file' || a.sha256 !== b.sha256 || a.mode !== b.mode) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/** Materialize an isolated ephemeral verification workspace EXCLUSIVELY from the frozen
 * in-memory bytes of `snapshot` (ZERO reads from the mutable formal workspace!). */
export function materializeVerificationSnapshotFromMemory(
  controlRoot: string,
  snapshot: FullMcpVerificationSnapshot,
): { readonly snapshotDir: string; readonly cleanup: () => void } {
  const baseDir = join(controlRoot, 'mcp-verify-snapshots');
  mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  const snapshotDir = resolveExistingPathPosixOrder(mkdtempSync(join(baseDir, 'snap-')));
  chmodSync(snapshotDir, 0o700);
  try {
    for (const [relPath, fileData] of snapshot.allFilesByPath.entries()) {
      const dst = join(snapshotDir, relPath);
      mkdirSync(dirname(dst), { recursive: true, mode: 0o755 });
      writeFileSync(dst, fileData.bytes);
      chmodSync(dst, fileData.mode);
    }
    return {
      snapshotDir,
      cleanup: () => {
        try {
          rmSync(snapshotDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup of ephemeral verification snapshot.
        }
      },
    };
  } catch (err) {
    try {
      rmSync(snapshotDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error.
    }
    throw err;
  }
}
