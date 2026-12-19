import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import {
  assertWorkerCannotForgeAuthority,
  computeCandidateManifest,
  isAlwaysForbiddenPath,
  type CandidateManifest,
  type ExistingDataBoundaryRule,
  type WorkspaceManifestEntry,
} from '../domain/execution/workspace.ts';
import { canonicalDigest } from '../protocol/canonical-json.ts';
import { ProtocolError } from '../protocol/errors.ts';
import { assertRelPath } from '../protocol/scalars.ts';

const FORMAL_SCAN_SKIP_DIRS = new Set(['.git', '.milestone-flow', 'node_modules']);

function sha256File(filePath: string): { sha256: string; byte_length: number; mode: number } {
  const st = lstatSync(filePath);
  const bytes = readFileSync(filePath);
  return {
    sha256: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
    byte_length: bytes.length,
    mode: st.mode & 0o777,
  };
}

function toPosixRel(root: string, absPath: string): string {
  return relative(root, absPath).split(sep).join('/');
}

/** Walk a directory tree while strictly rejecting symlinks.
 * When `includeAllForAudit: true` (post-worker collection), nothing is silently skipped:
 * any worker-created `.git`, `.milestone-flow`, `.env*`, or `node_modules` file is captured so it
 * triggers explicit out-of-scope / forbidden-path rejection! */
export function scanDirectoryEntries(
  rootDir: string,
  options: { skipDirs?: ReadonlySet<string>; includeAllForAudit?: boolean } = {},
): WorkspaceManifestEntry[] {
  const canonicalRoot = realpathSync(rootDir);
  const skipDirs = options.includeAllForAudit ? new Set<string>() : (options.skipDirs ?? FORMAL_SCAN_SKIP_DIRS);
  const entries: WorkspaceManifestEntry[] = [];

  function walk(dir: string): void {
    const dirents = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const d of dirents) {
      const abs = join(dir, d.name);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) {
        throw new ProtocolError('FORBIDDEN', `Symlink detected inside workspace: ${toPosixRel(canonicalRoot, abs)}`);
      }
      const rel = toPosixRel(canonicalRoot, abs);
      if (st.isDirectory()) {
        if (skipDirs.has(d.name)) continue;
        walk(abs);
      } else if (st.isFile()) {
        if (!options.includeAllForAudit && isAlwaysForbiddenPath(rel)) continue;
        assertRelPath(rel);
        const { sha256, byte_length, mode } = sha256File(abs);
        entries.push({ path: rel, sha256, byte_length, mode });
      } else {
        throw new ProtocolError('FORBIDDEN', `Unsupported special filesystem entry (FIFO/socket/device) detected: ${rel}`);
      }
    }
  }

  walk(canonicalRoot);
  return entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export interface MaterializedWorkspace {
  workspace_ref: string;
  workspace_dir: string;
  base_entries: WorkspaceManifestEntry[];
  base_basis_digest: string;
  allowed_paths: string[];
}

function matchesPrefixList(relPath: string, prefixes: readonly string[]): boolean {
  for (const raw of prefixes) {
    const cleaned = raw.replace(/\/$/, '');
    if (!cleaned) continue;
    if (relPath === cleaned || relPath.startsWith(cleaned + '/')) return true;
  }
  return false;
}

/** Materialize an isolated attempt workspace OUTSIDE the formal repository root.
 * Defaults to explicit frozen input manifest (`allowedPaths` + `extraReadonlyPaths`),
 * excludes `.git`, `.milestone-flow`, `.env*`, `*.pem`, `*.key` at EVERY depth,
 * verifies copied bytes match the formal snapshot, and optionally overlays a prior
 * candidate's in-scope files for repair continuity while keeping `base_entries` anchored
 * to the formal repository basis. */
export function materializeAttemptWorkspace(input: {
  formalRoot: string;
  workspacesRoot: string;
  attemptId: string;
  allowedPaths: readonly string[];
  extraReadonlyPaths?: readonly string[];
  copyAllProjectFiles?: boolean;
  /** Original round-0 formal base entries so repair carry-forward never masks an intervening formal edit! */
  originalBaseEntries?: readonly WorkspaceManifestEntry[];
  /** Prior candidate files carried forward into a repair attempt (path -> { bytes, mode }). */
  repairOverlayFiles?: ReadonlyMap<string, { bytes: Buffer; mode: number }>;
  repairOverlayDeletes?: ReadonlySet<string>;
}): MaterializedWorkspace {
  const formalReal = realpathSync(input.formalRoot);
  mkdirSync(input.workspacesRoot, { recursive: true, mode: 0o700 });
  const wsRootReal = realpathSync(input.workspacesRoot);

  if (wsRootReal === formalReal || wsRootReal.startsWith(formalReal + sep)) {
    throw new ProtocolError('FORBIDDEN', 'Attempt workspaces root must reside outside the formal repository root.');
  }
  if (!/^[A-Za-z0-9._-]+$/.test(input.attemptId)) {
    throw new ProtocolError('INVALID_ARGUMENT', 'attemptId contains invalid characters for workspace isolation.');
  }

  const workspaceDir = join(wsRootReal, input.attemptId);
  if (existsSync(workspaceDir)) {
    throw new ProtocolError('CONFLICT', `Attempt workspace already exists for ${input.attemptId}.`);
  }
  mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });

  const allFormalEntries = scanDirectoryEntries(formalReal);
  const explicitList = [...input.allowedPaths, ...(input.extraReadonlyPaths ?? [])];
  const copyAll = input.copyAllProjectFiles === true;
  const origBaseMap = input.originalBaseEntries
    ? new Map(input.originalBaseEntries.map((e) => [e.path, e]))
    : null;

  const baseEntries: WorkspaceManifestEntry[] = [];
  for (const entry of allFormalEntries) {
    if (isAlwaysForbiddenPath(entry.path)) continue;
    if (!copyAll && !matchesPrefixList(entry.path, explicitList)) continue;
    // If repairing with an original round-0 basis, surface any intervening formal drift immediately!
    if (origBaseMap) {
      const orig = origBaseMap.get(entry.path);
      if (orig && (orig.sha256 !== entry.sha256 || orig.mode !== entry.mode)) {
        throw new ProtocolError('PATH_CONFLICT', `Formal file "${entry.path}" changed since original base snapshot.`);
      }
    }
    const srcPath = join(formalReal, entry.path);
    const dstPath = join(workspaceDir, entry.path);
    mkdirSync(dirname(dstPath), { recursive: true, mode: 0o700 });
    copyFileSync(srcPath, dstPath);
    chmodSync(dstPath, entry.mode);
    const copied = sha256File(dstPath);
    if (copied.sha256 !== entry.sha256) {
      throw new ProtocolError('VERSION_CONFLICT', `Formal file changed during workspace materialization: ${entry.path}`);
    }
    baseEntries.push(entry);
  }
  // If originalBaseEntries had entries now absent from formalRoot, anchor to originalBaseEntries so 3-way promotion detects conflict.
  const effectiveBase = input.originalBaseEntries ? [...input.originalBaseEntries] : baseEntries;

  if (input.repairOverlayDeletes) {
    for (const delPath of input.repairOverlayDeletes) {
      assertRelPath(delPath);
      const target = join(workspaceDir, delPath);
      if (existsSync(target)) rmSync(target, { force: true });
    }
  }
  if (input.repairOverlayFiles) {
    for (const [relPath, file] of input.repairOverlayFiles) {
      assertRelPath(relPath);
      if (isAlwaysForbiddenPath(relPath)) continue;
      const target = join(workspaceDir, relPath);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, file.bytes);
      chmodSync(target, file.mode);
    }
  }

  const baseBasisDigest = canonicalDigest(effectiveBase);
  return {
    workspace_ref: input.attemptId,
    workspace_dir: workspaceDir,
    base_entries: effectiveBase,
    base_basis_digest: baseBasisDigest,
    allowed_paths: [...input.allowedPaths],
  };
}

export interface CollectedCandidate {
  manifest: CandidateManifest;
  files_by_path: Map<string, Buffer>;
  modes_by_path: Map<string, number>;
  valid: boolean;
  rejection_reasons: string[];
}

/** Inspect an isolated attempt workspace after worker completion without silently omitting
 * undeclared directories or forbidden paths. Enforces AttemptWriteScope + D01 fail-closed rules. */
export function collectCandidateFromWorkspace(input: {
  attempt_id: string;
  run_id: string;
  step_id: string;
  workspace_dir: string;
  base_entries: readonly WorkspaceManifestEntry[];
  allowed_paths: readonly string[];
  existing_data_rules?: readonly ExistingDataBoundaryRule[];
  worker_structured_output?: unknown;
}): CollectedCandidate {
  if (input.worker_structured_output !== undefined) {
    assertWorkerCannotForgeAuthority(input.worker_structured_output);
  }

  const wsReal = realpathSync(input.workspace_dir);
  // Audit EVERYTHING in the worker workspace — zero silent skips!
  const afterEntries = scanDirectoryEntries(wsReal, { includeAllForAudit: true });
  const filesByPath = new Map<string, Buffer>();
  const modesByPath = new Map<string, number>();
  const textByPath = new Map<string, string>();
  const uninspectablePaths = new Set<string>();

  const baseMap = new Map(input.base_entries.map((e) => [e.path, e]));
  for (const entry of afterEntries) {
    const prev = baseMap.get(entry.path);
    if (!prev || prev.sha256 !== entry.sha256 || prev.mode !== entry.mode) {
      const buf = readFileSync(join(wsReal, entry.path));
      filesByPath.set(entry.path, buf);
      modesByPath.set(entry.path, entry.mode);
      if (buf.length <= 2 * 1024 * 1024 && !buf.includes(0)) {
        textByPath.set(entry.path, buf.toString('utf8'));
      } else {
        uninspectablePaths.add(entry.path);
      }
    }
  }

  const manifest = computeCandidateManifest({
    attempt_id: input.attempt_id,
    run_id: input.run_id,
    step_id: input.step_id,
    base_entries: input.base_entries,
    after_entries: afterEntries,
    allowed_paths: input.allowed_paths,
    changed_text_by_path: textByPath,
    uninspectable_paths: uninspectablePaths,
    ...(input.existing_data_rules ? { existing_data_rules: input.existing_data_rules } : {}),
  });

  const rejectionReasons: string[] = [];
  if (manifest.out_of_scope_paths.length > 0) {
    rejectionReasons.push(`out_of_scope_paths:${manifest.out_of_scope_paths.join(',')}`);
  }
  if (manifest.existing_data_violations.length > 0) {
    rejectionReasons.push(`existing_data_violations:${manifest.existing_data_violations.join(',')}`);
  }

  if (rejectionReasons.length > 0) {
    for (const bad of manifest.out_of_scope_paths) {
      filesByPath.delete(bad);
      modesByPath.delete(bad);
    }
  }

  return {
    manifest,
    files_by_path: filesByPath,
    modes_by_path: modesByPath,
    valid: rejectionReasons.length === 0,
    rejection_reasons: rejectionReasons,
  };
}

/** Reconstruct a spotless verification workspace containing ONLY verified base entries
 * plus verified in-scope candidate changes (eliminating any undeclared worker artifacts
 * and excluding untrusted repository `.agents/` hook/rule configs by default). */
export function materializeCleanVerificationWorkspace(input: {
  formalRoot: string;
  verifyRoot: string;
  verificationId: string;
  base_entries: readonly WorkspaceManifestEntry[];
  candidate: CollectedCandidate;
  /** Exclude repository `.agents/` entries from the verification/review snapshot by default so
   * untrusted repository `.agents/hooks.json` or rules cannot execute during isolated review. */
  excludeAgentsDir?: boolean;
}): { verify_dir: string; cleanup(): void } {
  const formalReal = realpathSync(input.formalRoot);
  mkdirSync(input.verifyRoot, { recursive: true, mode: 0o700 });
  const verifyDir = join(realpathSync(input.verifyRoot), input.verificationId);
  mkdirSync(verifyDir, { recursive: true, mode: 0o700 });

  const excludeAgentsDir = input.excludeAgentsDir !== false;
  const isAgentConfigPath = (relPath: string): boolean =>
    relPath === '.agents' || relPath.startsWith('.agents/');

  const deletedSet = new Set(
    input.candidate.manifest.changes.filter((c) => c.change === 'deleted').map((c) => c.path),
  );
  for (const base of input.base_entries) {
    if (deletedSet.has(base.path)) continue;
    if (input.candidate.files_by_path.has(base.path)) continue;
    if (excludeAgentsDir && isAgentConfigPath(base.path)) continue;
    const src = join(formalReal, base.path);
    const st = lstatSync(src);
    if (st.isSymbolicLink() || !st.isFile()) {
      rmSync(verifyDir, { recursive: true, force: true });
      throw new ProtocolError('VERSION_CONFLICT', `Frozen input "${base.path}" is no longer a regular file.`);
    }
    const dst = join(verifyDir, base.path);
    mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
    copyFileSync(src, dst);
    chmodSync(dst, base.mode);
    const actual = sha256File(dst);
    if (actual.sha256 !== base.sha256 || (st.mode & 0o777) !== base.mode) {
      rmSync(verifyDir, { recursive: true, force: true });
      throw new ProtocolError('VERSION_CONFLICT', `Frozen input "${base.path}" drifted in formal repo before verification.`);
    }
  }
  for (const [relPath, bytes] of input.candidate.files_by_path) {
    if (excludeAgentsDir && isAgentConfigPath(relPath)) continue;
    const dst = join(verifyDir, relPath);
    mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
    writeFileSync(dst, bytes);
    chmodSync(dst, input.candidate.modes_by_path.get(relPath) ?? 0o644);
  }

  return {
    verify_dir: verifyDir,
    cleanup() {
      rmSync(verifyDir, { recursive: true, force: true });
    },
  };
}

export function sealRetiredWorkspace(workspaceDir: string, options: { remove?: boolean } = {}): void {
  if (!existsSync(workspaceDir)) return;
  if (options.remove) {
    rmSync(workspaceDir, { recursive: true, force: true });
    return;
  }
  const walk = (dir: string) => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, d.name);
      if (d.isDirectory()) walk(p);
      else if (d.isFile()) chmodSync(p, 0o400);
    }
    chmodSync(dir, 0o500);
  };
  walk(realpathSync(workspaceDir));
}

export function writeWorkspaceFileForTest(workspaceDir: string, relPath: string, content: string | Buffer, mode?: number): void {
  assertRelPath(relPath);
  const target = join(realpathSync(workspaceDir), relPath);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  writeFileSync(target, content);
  if (mode !== undefined) chmodSync(target, mode);
}
