// Shared runtime primitives for Manual Mode 2b (snapshots, POSIX symlink chain validation,
// Stage B drift detection & persistent invalidation, readonly predecessor normalization,
// cross-store settlement journal reconciliation, and pure-expiry presentation refresh).
// Safe for BOTH CLI (`manual-decisions.ts`) and MCP (`core-tools.ts`) to import without
// ever importing `manual-decisions.ts` (preserving AC-2a-23 static import boundary).
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { createHash, randomUUID } from "node:crypto";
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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type Database from "better-sqlite3";
import { resolveExistingPathPosixOrder } from "../host/shared/trusted-paths.ts";
import { canonicalDigest, canonicalStringify } from "../protocol/canonical-json.ts";
import { ProtocolError } from "../protocol/errors.ts";
import { assertRelPath } from "../protocol/scalars.ts";
import { getEmbeddedSchemaSql } from "../storage/embedded-schemas.ts";
import { atomic } from "../storage/project-store.ts";
import type { StoredAutonomousPlanBody } from "./autonomous-runner-plan.ts";
import { DEFAULT_ACCEPTANCE_TTL_SECONDS } from "./acceptance.ts";
import type { PromotedFileSnapshot } from "./promotion.ts";

export const MANUAL_SNAPSHOT_SKIP_DIRS = new Set<string>([".git", ".milestone-flow", "node_modules"]);
const MAX_FROZEN_SYMLINK_HOPS = 40;
const MAX_FROZEN_PATH_STEPS = 1024;

export interface ManualProtectedScopeEntry {
  readonly path: string;
  readonly kind: "missing" | "file" | "directory" | "symlink";
  readonly present: boolean;
  readonly sha256: string | null;
  readonly mode: number | null;
  readonly target: string | null;
}

export interface ManualWorkspaceInputEntry {
  readonly path: string;
  readonly kind: "file" | "directory" | "symlink";
  readonly sha256: string | null;
  readonly mode: number | null;
  readonly target: string | null;
}

export interface ManualCapturedFileData {
  readonly bytes: Buffer;
  readonly mode: number;
  readonly sha256: string;
}

export type ManualResolvedScopePath =
  | { readonly kind: "missing" }
  | { readonly kind: "file"; readonly onDiskRel: string }
  | { readonly kind: "directory"; readonly onDiskRel: string }
  | { readonly kind: "symlink"; readonly onDiskRel: string }
  | { readonly kind: "ancestor_symlink"; readonly ancestorRel: string }
  | { readonly kind: "ancestor_file"; readonly ancestorRel: string }
  | { readonly kind: "ancestor_special"; readonly ancestorRel: string }
  | { readonly kind: "leaf_special" };

export interface ManualFullWorkspaceSnapshot {
  readonly formal_real: string;
  readonly candidate_digest: string;
  readonly verification_input_digest: string;
  readonly scope_paths: readonly string[];
  readonly candidate_files_json_entries: readonly unknown[];
  readonly secret_scan_paths: readonly string[];
  readonly inputManifest: readonly ManualWorkspaceInputEntry[];
  readonly filesByPath: ReadonlyMap<string, ManualCapturedFileData>;
  readonly dirsByPath: ReadonlyMap<string, number>;
  readonly symlinksByPath: ReadonlyMap<string, string>;
  readonly resolvedScopePaths: ReadonlyMap<string, ManualResolvedScopePath>;
}

export interface ManualProtectedScopeCaptureOk {
  readonly ok: true;
  readonly roots: readonly string[];
  readonly entries: readonly ManualProtectedScopeEntry[];
  readonly scope_digest: string;
  readonly presentation_digest: string;
}

export interface ManualProtectedScopeCaptureDrift {
  readonly ok: false;
  readonly drift_kind: "type_changed";
  readonly path: string;
}

export type ManualProtectedScopeCaptureResult =
  | ManualProtectedScopeCaptureOk
  | ManualProtectedScopeCaptureDrift;

export interface ManualSettlementBodyRecord {
  readonly journal_id: string;
  readonly review_receipt_id: string;
  readonly project_id: string;
  readonly run_id: string;
  readonly attempt_id: string;
  readonly reservation_id: string;
  readonly account_reservation_id: string;
  readonly units_charged: number;
  readonly reason: string;
  readonly settled_at: string;
}

export interface ManualSettlementResultRecord {
  readonly status: "settled";
  readonly journal_id: string;
  readonly review_receipt_id: string;
  readonly units_charged: number;
}

export interface ManualDriftInvalidationSummary {
  readonly drifted: boolean;
  readonly drifted_cards: readonly string[];
  readonly invalidated_cards: readonly string[];
  readonly invalidated_packages: readonly string[];
  readonly discarded_attempts: readonly string[];
  readonly released_journals: readonly string[];
}

export function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function tableExists(db: Database.Database, name: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1").get(name),
  );
}

function readManual2bSchemaSql(): string {
  try {
    return readFileSync(
      new URL("../storage/schema/020-manual-review-acceptance.sql", import.meta.url),
      "utf8",
    );
  } catch {
    const embedded = getEmbeddedSchemaSql("020-manual-review-acceptance.sql");
    if (embedded !== null) {
      return embedded;
    }
    throw new Error("Missing embedded schema: 020-manual-review-acceptance.sql");
  }
}

/** Idempotently apply 020-manual-review-acceptance.sql on write paths ONLY (never call from read-only previews). */
export function ensureManual2bSchema(projectDb: Database.Database): void {
  const hasAll =
    tableExists(projectDb, "manual_review_requests") &&
    tableExists(projectDb, "manual_review_receipts") &&
    tableExists(projectDb, "manual_settlement_journal");
  if (hasAll) {
    return;
  }
  const sql = readManual2bSchemaSql();
  projectDb.exec(sql);
}

export function stripTrailingSlash(p: string): string {
  let out = p;
  while (out.length > 1 && out.endsWith("/")) {
    out = out.slice(0, -1);
  }
  return out;
}

export function normalizeDeclaredRelPaths(paths: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const raw of paths) {
    const clean = stripTrailingSlash(raw);
    assertRelPath(clean);
    unique.add(clean);
  }
  return [...unique].sort(compareCodeUnit);
}

export function isPathAuthorizedByAllowedScope(
  relPath: string,
  allowedPaths: readonly string[],
): boolean {
  const cleanRel = stripTrailingSlash(relPath);
  for (const rawAllowed of allowedPaths) {
    const cleanAllowed = stripTrailingSlash(rawAllowed);
    if (cleanRel === cleanAllowed || cleanRel.startsWith(`${cleanAllowed}/`)) {
      return true;
    }
  }
  return false;
}

function containsSkippedSegment(relPath: string): boolean {
  const parts = relPath.split("/");
  for (let i = 0; i < parts.length; i += 1) {
    if (MANUAL_SNAPSHOT_SKIP_DIRS.has(parts[i]!)) {
      return true;
    }
  }
  return false;
}

interface WalkedWorkspaceTree {
  readonly inputManifest: ManualWorkspaceInputEntry[];
  readonly filesByPath: Map<string, ManualCapturedFileData>;
  readonly dirsByPath: Map<string, number>;
  readonly symlinksByPath: Map<string, string>;
  readonly fileRelByIdentity: Map<string, string>;
  readonly dirRelByIdentity: Map<string, string>;
  readonly symlinkRelByIdentity: Map<string, string>;
}

function walkWorkspaceFullSingleRead(formalReal: string): WalkedWorkspaceTree {
  const inputManifest: ManualWorkspaceInputEntry[] = [];
  const filesByPath = new Map<string, ManualCapturedFileData>();
  const dirsByPath = new Map<string, number>();
  const symlinksByPath = new Map<string, string>();
  const fileRelByIdentity = new Map<string, string>();
  const dirRelByIdentity = new Map<string, string>();
  const symlinkRelByIdentity = new Map<string, string>();

  const walk = (curRel: string): void => {
    const curAbs = curRel.length > 0 ? join(formalReal, curRel) : formalReal;
    const names = readdirSync(curAbs).sort(compareCodeUnit);
    for (let i = 0; i < names.length; i += 1) {
      const name = names[i]!;
      if (MANUAL_SNAPSHOT_SKIP_DIRS.has(name)) {
        continue;
      }
      const rel = curRel.length > 0 ? `${curRel}/${name}` : name;
      const abs = join(formalReal, rel);
      const st = lstatSync(abs, { bigint: true });
      const idKey = `${st.dev}:${st.ino}`;
      if (st.isSymbolicLink()) {
        const target = readlinkSync(abs);
        symlinksByPath.set(rel, target);
        symlinkRelByIdentity.set(idKey, rel);
        inputManifest.push({
          path: rel,
          kind: "symlink",
          sha256: null,
          mode: null,
          target,
        });
        continue;
      }
      if (st.isDirectory()) {
        const mode = Number(st.mode & 0o777n);
        dirsByPath.set(rel, mode);
        dirRelByIdentity.set(idKey, rel);
        inputManifest.push({
          path: rel,
          kind: "directory",
          sha256: null,
          mode,
          target: null,
        });
        walk(rel);
        continue;
      }
      if (st.isFile()) {
        const bytes = readFileSync(abs);
        const sha256 = "sha256:" + createHash("sha256").update(bytes).digest("hex");
        const mode = Number(st.mode & 0o777n);
        const prevRel = fileRelByIdentity.get(idKey);
        if (prevRel !== undefined) {
          const prevData = filesByPath.get(prevRel);
          if (!prevData || prevData.sha256 !== sha256 || prevData.mode !== mode) {
            throw new ProtocolError(
              "VERSION_CONFLICT",
              `Workspace file changed during snapshot capture: ${rel}`,
              "CANDIDATE_DRIFTED",
            );
          }
        } else {
          fileRelByIdentity.set(idKey, rel);
        }
        filesByPath.set(rel, { bytes, mode, sha256 });
        inputManifest.push({
          path: rel,
          kind: "file",
          sha256,
          mode,
          target: null,
        });
        continue;
      }
      throw new ProtocolError(
        "EVIDENCE_INVALID",
        `Unsupported special file type in workspace: ${rel}`,
        "UNSUPPORTED_FILE_TYPE",
      );
    }
  };

  walk("");
  inputManifest.sort((a, b) => compareCodeUnit(a.path, b.path));
  return {
    inputManifest,
    filesByPath,
    dirsByPath,
    symlinksByPath,
    fileRelByIdentity,
    dirRelByIdentity,
    symlinkRelByIdentity,
  };
}

/** Resolve a declared relative path against the already-captured single-read workspace tree.
 * Exact on-disk spelling matches use ZERO extra syscalls; missing/case-variant/Unicode-variant
 * paths fall back to metadata-only `lstatSync(..., { bigint: true })` and bind strictly by
 * `(dev, ino)` to the already-captured frozen entry (ZERO extra `readFileSync` calls!). */
function resolveScopeRootAgainstWalked(
  formalReal: string,
  rootRel: string,
  walked: WalkedWorkspaceTree,
): ManualResolvedScopePath {
  const parts = rootRel.split("/");
  let exactAncestorsOk = true;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const ancRel = parts.slice(0, i + 1).join("/");
    if (walked.symlinksByPath.has(ancRel)) {
      return { kind: "ancestor_symlink", ancestorRel: ancRel };
    }
    if (walked.filesByPath.has(ancRel)) {
      return { kind: "ancestor_file", ancestorRel: ancRel };
    }
    if (!walked.dirsByPath.has(ancRel)) {
      exactAncestorsOk = false;
      break;
    }
  }
  if (exactAncestorsOk) {
    if (walked.filesByPath.has(rootRel)) {
      return { kind: "file", onDiskRel: rootRel };
    }
    if (walked.dirsByPath.has(rootRel)) {
      return { kind: "directory", onDiskRel: rootRel };
    }
    if (walked.symlinksByPath.has(rootRel)) {
      return { kind: "symlink", onDiskRel: rootRel };
    }
  }

  let cur = formalReal;
  for (let i = 0; i < parts.length; i += 1) {
    cur = join(cur, parts[i]!);
    let st;
    try {
      st = lstatSync(cur, { bigint: true });
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return { kind: "missing" };
      }
      throw err;
    }
    const curRel = parts.slice(0, i + 1).join("/");
    const idKey = `${st.dev}:${st.ino}`;
    if (i < parts.length - 1) {
      if (st.isSymbolicLink()) {
        return { kind: "ancestor_symlink", ancestorRel: curRel };
      }
      if (st.isFile()) {
        return { kind: "ancestor_file", ancestorRel: curRel };
      }
      if (!st.isDirectory()) {
        return { kind: "ancestor_special", ancestorRel: curRel };
      }
      if (!walked.dirRelByIdentity.has(idKey)) {
        throw new ProtocolError(
          "VERSION_CONFLICT",
          `Workspace directory changed or skipped during snapshot capture: ${curRel}`,
          "CANDIDATE_DRIFTED",
        );
      }
    } else {
      if (st.isSymbolicLink()) {
        const onDiskRel = walked.symlinkRelByIdentity.get(idKey);
        if (onDiskRel === undefined) {
          throw new ProtocolError(
            "VERSION_CONFLICT",
            `Workspace symlink changed during snapshot capture: ${rootRel}`,
            "CANDIDATE_DRIFTED",
          );
        }
        return { kind: "symlink", onDiskRel };
      }
      if (st.isDirectory()) {
        const onDiskRel = walked.dirRelByIdentity.get(idKey);
        if (onDiskRel === undefined) {
          throw new ProtocolError(
            "VERSION_CONFLICT",
            `Workspace directory changed or skipped during snapshot capture: ${rootRel}`,
            "CANDIDATE_DRIFTED",
          );
        }
        return { kind: "directory", onDiskRel };
      }
      if (st.isFile()) {
        const onDiskRel = walked.fileRelByIdentity.get(idKey);
        if (onDiskRel === undefined) {
          throw new ProtocolError(
            "VERSION_CONFLICT",
            `Workspace file changed during snapshot capture: ${rootRel}`,
            "CANDIDATE_DRIFTED",
          );
        }
        return { kind: "file", onDiskRel };
      }
      return { kind: "leaf_special" };
    }
  }
  return { kind: "missing" };
}

function assertResolvedCandidateScopePath(
  relPath: string,
  resolved: ManualResolvedScopePath,
  forbidDirectoryLeaf: boolean,
): { readonly present: boolean; readonly isDirectory: boolean } {
  switch (resolved.kind) {
    case "ancestor_symlink":
      throw new ProtocolError(
        "FORBIDDEN",
        `Symlink is forbidden inside candidate scope: ${resolved.ancestorRel}`,
        "SYMLINK_FORBIDDEN",
      );
    case "ancestor_special":
      throw new ProtocolError(
        "EVIDENCE_INVALID",
        `Unsupported special file type in candidate scope: ${resolved.ancestorRel}`,
        "UNSUPPORTED_FILE_TYPE",
      );
    case "ancestor_file":
      throw new ProtocolError("FORBIDDEN", `Non-directory parent in candidate scope: ${relPath}`);
    case "symlink":
      throw new ProtocolError(
        "FORBIDDEN",
        `Symlink is forbidden inside candidate scope: ${relPath}`,
        "SYMLINK_FORBIDDEN",
      );
    case "leaf_special":
      throw new ProtocolError(
        "EVIDENCE_INVALID",
        `Unsupported special file type in candidate scope: ${relPath}`,
        "UNSUPPORTED_FILE_TYPE",
      );
    case "directory":
      if (forbidDirectoryLeaf) {
        throw new ProtocolError("FORBIDDEN", `Non-regular file is forbidden inside candidate scope: ${relPath}`);
      }
      return { present: true, isDirectory: true };
    case "file":
      return { present: true, isDirectory: false };
    case "missing":
      return { present: false, isDirectory: false };
  }
}

function collectScopeEntriesFromWalkedTree(
  roots: readonly string[],
  walked: WalkedWorkspaceTree,
  resolvedScopePaths: ReadonlyMap<string, ManualResolvedScopePath>,
  forbidSymlinks: boolean,
): { readonly entries: ManualProtectedScopeEntry[]; readonly secretScanPaths: string[] } {
  const sortedRoots = normalizeDeclaredRelPaths(roots);
  const byPath = new Map<string, ManualProtectedScopeEntry>();
  const secretScanSet = new Set<string>();

  for (const rootRel of sortedRoots) {
    if (containsSkippedSegment(rootRel)) {
      throw new ProtocolError("FORBIDDEN", `Skipped internal directory cannot be declared: ${rootRel}`);
    }
    const resolved = resolvedScopePaths.get(rootRel) ?? { kind: "missing" as const };
    switch (resolved.kind) {
      case "ancestor_symlink":
        throw new ProtocolError(
          "FORBIDDEN",
          `Symlink is forbidden along scope ancestor: ${resolved.ancestorRel}`,
          "SYMLINK_FORBIDDEN",
        );
      case "ancestor_special":
        throw new ProtocolError(
          "EVIDENCE_INVALID",
          `Unsupported special file along scope ancestor: ${resolved.ancestorRel}`,
          "UNSUPPORTED_FILE_TYPE",
        );
      case "leaf_special":
        throw new ProtocolError(
          "EVIDENCE_INVALID",
          `Unsupported special file type in scope: ${rootRel}`,
          "UNSUPPORTED_FILE_TYPE",
        );
      case "ancestor_file":
      case "missing":
        byPath.set(rootRel, {
          path: rootRel,
          kind: "missing",
          present: false,
          sha256: null,
          mode: null,
          target: null,
        });
        break;
      case "symlink": {
        if (forbidSymlinks) {
          throw new ProtocolError(
            "FORBIDDEN",
            `Symlink is forbidden inside candidate scope: ${rootRel}`,
            "SYMLINK_FORBIDDEN",
          );
        }
        const target = walked.symlinksByPath.get(resolved.onDiskRel);
        if (target === undefined) {
          throw new ProtocolError("EVIDENCE_INVALID", `Missing captured symlink target for ${rootRel}`);
        }
        byPath.set(rootRel, {
          path: rootRel,
          kind: "symlink",
          present: true,
          sha256: null,
          mode: null,
          target,
        });
        break;
      }
      case "file": {
        const captured = walked.filesByPath.get(resolved.onDiskRel);
        if (!captured) {
          throw new ProtocolError("EVIDENCE_INVALID", `Missing captured file bytes for ${rootRel}`);
        }
        byPath.set(rootRel, {
          path: rootRel,
          kind: "file",
          present: true,
          sha256: captured.sha256,
          mode: captured.mode,
          target: null,
        });
        secretScanSet.add(resolved.onDiskRel);
        break;
      }
      case "directory": {
        const dirMode = walked.dirsByPath.get(resolved.onDiskRel);
        if (dirMode === undefined) {
          throw new ProtocolError("EVIDENCE_INVALID", `Missing captured directory metadata for ${rootRel}`);
        }
        byPath.set(rootRel, {
          path: rootRel,
          kind: "directory",
          present: true,
          sha256: null,
          mode: dirMode,
          target: null,
        });
        const prefix = `${resolved.onDiskRel}/`;
        for (const item of walked.inputManifest) {
          if (!item.path.startsWith(prefix)) continue;
          const emittedPath = `${rootRel}/${item.path.slice(prefix.length)}`;
          if (item.kind === "symlink") {
            if (forbidSymlinks) {
              throw new ProtocolError(
                "FORBIDDEN",
                `Symlink is forbidden inside candidate scope: ${emittedPath}`,
                "SYMLINK_FORBIDDEN",
              );
            }
            byPath.set(emittedPath, {
              path: emittedPath,
              kind: "symlink",
              present: true,
              sha256: null,
              mode: null,
              target: item.target,
            });
          } else if (item.kind === "directory") {
            byPath.set(emittedPath, {
              path: emittedPath,
              kind: "directory",
              present: true,
              sha256: null,
              mode: item.mode,
              target: null,
            });
          } else {
            byPath.set(emittedPath, {
              path: emittedPath,
              kind: "file",
              present: true,
              sha256: item.sha256,
              mode: item.mode,
              target: null,
            });
            secretScanSet.add(item.path);
          }
        }
        break;
      }
    }
  }

  return {
    entries: [...byPath.values()].sort((a, b) => compareCodeUnit(a.path, b.path)),
    secretScanPaths: [...secretScanSet].sort(compareCodeUnit),
  };
}

/** Single-read full workspace capture for Manual Mode 2b Stage A (supports regular files,
 * directory write scopes, empty directories, directory modes, symlinks, readonly zero-scope cards,
 * and case/Unicode-equivalent filesystem path aliases resolved strictly by physical inode identity). */
export function captureManualVerificationSnapshot(
  formalRoot: string,
  options: {
    readonly cardMode: "write" | "read";
    readonly allowedPaths: readonly string[];
    readonly explicitScopePaths?: readonly string[];
    readonly extraAliasRoots?: readonly string[];
  },
): ManualFullWorkspaceSnapshot {
  const formalReal = resolveExistingPathPosixOrder(formalRoot);
  const walked = walkWorkspaceFullSingleRead(formalReal);

  const normalizedAllowed = normalizeDeclaredRelPaths(options.allowedPaths);
  const resolvedScopePaths = new Map<string, ManualResolvedScopePath>();
  const resolveMemo = (relPath: string): ManualResolvedScopePath => {
    const existing = resolvedScopePaths.get(relPath);
    if (existing !== undefined) return existing;
    const resolved = resolveScopeRootAgainstWalked(formalReal, relPath, walked);
    resolvedScopePaths.set(relPath, resolved);
    return resolved;
  };

  if (options.extraAliasRoots !== undefined && options.extraAliasRoots.length > 0) {
    const normalizedExtra = normalizeDeclaredRelPaths(options.extraAliasRoots);
    for (const relPath of normalizedExtra) {
      if (!containsSkippedSegment(relPath)) {
        resolveMemo(relPath);
      }
    }
  }

  // Case 1: Read-only card with empty allowed_paths
  if (options.cardMode === "read" && normalizedAllowed.length === 0) {
    if (options.explicitScopePaths !== undefined && options.explicitScopePaths.length > 0) {
      throw new ProtocolError(
        "FORBIDDEN",
        `Read-only card with empty allowed_paths cannot submit scope_paths.`,
        "OUT_OF_SCOPE_PATH",
      );
    }
    const candidateDigest = canonicalDigest({ version: 2, entries: [] });
    const verificationInputDigest = canonicalDigest({
      version: 2,
      kind: "manual_verification_input",
      candidate_digest: candidateDigest,
      inputs: walked.inputManifest,
    });
    return {
      formal_real: formalReal,
      candidate_digest: candidateDigest,
      verification_input_digest: verificationInputDigest,
      scope_paths: [],
      candidate_files_json_entries: [],
      secret_scan_paths: [],
      inputManifest: walked.inputManifest,
      filesByPath: walked.filesByPath,
      dirsByPath: walked.dirsByPath,
      symlinksByPath: walked.symlinksByPath,
      resolvedScopePaths,
    };
  }

  // Case 2: Explicit scope_paths supplied by caller
  if (options.explicitScopePaths !== undefined) {
    if (options.explicitScopePaths.length === 0) {
      throw new ProtocolError("INVALID_ARGUMENT", "scope_paths must be a non-empty array of relative file paths.");
    }
    const cleanExplicit: string[] = [];
    for (const raw of options.explicitScopePaths) {
      if (typeof raw !== "string" || !raw.trim()) {
        throw new ProtocolError("INVALID_ARGUMENT", "Every path in scope_paths must be a non-empty string.");
      }
      const clean = stripTrailingSlash(raw);
      assertRelPath(clean);
      if (!isPathAuthorizedByAllowedScope(clean, normalizedAllowed)) {
        throw new ProtocolError(
          "FORBIDDEN",
          `Submitted path "${clean}" is outside card allowed_paths.`,
          "OUT_OF_SCOPE_PATH",
        );
      }
      cleanExplicit.push(clean);
    }
    const sortedExplicit = [...new Set(cleanExplicit)].sort(compareCodeUnit);
    for (const relPath of normalizedAllowed) {
      if (!containsSkippedSegment(relPath)) {
        resolveMemo(relPath);
      }
    }
    const entries: PromotedFileSnapshot[] = [];
    const detailed: Array<PromotedFileSnapshot & { readonly byte_length: number | null }> = [];
    const secretScanPaths: string[] = [];

    for (const relPath of sortedExplicit) {
      if (containsSkippedSegment(relPath)) {
        throw new ProtocolError("FORBIDDEN", `Skipped internal directory cannot be declared: ${relPath}`);
      }
      const resolved = resolveMemo(relPath);
      assertResolvedCandidateScopePath(relPath, resolved, true);
      if (resolved.kind !== "file") {
        const snap: PromotedFileSnapshot = { path: relPath, present: false, sha256: null, mode: null };
        entries.push(snap);
        detailed.push({ ...snap, byte_length: null });
      } else {
        const captured = walked.filesByPath.get(resolved.onDiskRel)!;
        const snap: PromotedFileSnapshot = {
          path: relPath,
          present: true,
          sha256: captured.sha256,
          mode: captured.mode,
        };
        entries.push(snap);
        detailed.push({ ...snap, byte_length: captured.bytes.length });
        secretScanPaths.push(resolved.onDiskRel);
      }
    }

    const candidateDigest = canonicalDigest({ version: 2, entries });
    const verificationInputDigest = canonicalDigest({
      version: 2,
      kind: "manual_verification_input",
      candidate_digest: candidateDigest,
      inputs: walked.inputManifest,
    });
    return {
      formal_real: formalReal,
      candidate_digest: candidateDigest,
      verification_input_digest: verificationInputDigest,
      scope_paths: sortedExplicit,
      candidate_files_json_entries: detailed,
      secret_scan_paths: [...new Set(secretScanPaths)].sort(compareCodeUnit),
      inputManifest: walked.inputManifest,
      filesByPath: walked.filesByPath,
      dirsByPath: walked.dirsByPath,
      symlinksByPath: walked.symlinksByPath,
      resolvedScopePaths,
    };
  }

  // Case 3 / 4: Omitted scope_paths — check if any declared allowed_path is currently a directory
  if (normalizedAllowed.length === 0) {
    throw new ProtocolError("INVALID_ARGUMENT", "Candidate snapshot requires at least one scope path.");
  }
  let hasDirectoryRoot = false;
  for (const relPath of normalizedAllowed) {
    if (containsSkippedSegment(relPath)) {
      throw new ProtocolError("FORBIDDEN", `Skipped internal directory cannot be declared: ${relPath}`);
    }
    const resolved = resolveMemo(relPath);
    const info = assertResolvedCandidateScopePath(relPath, resolved, false);
    if (info.isDirectory) {
      hasDirectoryRoot = true;
    }
  }

  if (hasDirectoryRoot) {
    const collected = collectScopeEntriesFromWalkedTree(normalizedAllowed, walked, resolvedScopePaths, true);
    const candidateDigest = canonicalDigest({
      version: 3,
      kind: "manual_candidate_scope",
      roots: normalizedAllowed,
      entries: collected.entries,
    });
    const verificationInputDigest = canonicalDigest({
      version: 2,
      kind: "manual_verification_input",
      candidate_digest: candidateDigest,
      inputs: walked.inputManifest,
    });
    return {
      formal_real: formalReal,
      candidate_digest: candidateDigest,
      verification_input_digest: verificationInputDigest,
      scope_paths: normalizedAllowed,
      candidate_files_json_entries: collected.entries,
      secret_scan_paths: collected.secretScanPaths,
      inputManifest: walked.inputManifest,
      filesByPath: walked.filesByPath,
      dirsByPath: walked.dirsByPath,
      symlinksByPath: walked.symlinksByPath,
      resolvedScopePaths,
    };
  }

  // Case 4: Omitted scope_paths and all declared allowed_paths are regular/missing files (v2 compatible)
  const entries: PromotedFileSnapshot[] = [];
  const detailed: Array<PromotedFileSnapshot & { readonly byte_length: number | null }> = [];
  const secretScanPaths: string[] = [];
  for (const relPath of normalizedAllowed) {
    const resolved = resolvedScopePaths.get(relPath)!;
    if (resolved.kind !== "file") {
      const snap: PromotedFileSnapshot = { path: relPath, present: false, sha256: null, mode: null };
      entries.push(snap);
      detailed.push({ ...snap, byte_length: null });
    } else {
      const captured = walked.filesByPath.get(resolved.onDiskRel)!;
      const snap: PromotedFileSnapshot = {
        path: relPath,
        present: true,
        sha256: captured.sha256,
        mode: captured.mode,
      };
      entries.push(snap);
      detailed.push({ ...snap, byte_length: captured.bytes.length });
      secretScanPaths.push(resolved.onDiskRel);
    }
  }
  const candidateDigest = canonicalDigest({ version: 2, entries });
  const verificationInputDigest = canonicalDigest({
    version: 2,
    kind: "manual_verification_input",
    candidate_digest: candidateDigest,
    inputs: walked.inputManifest,
  });
  return {
    formal_real: formalReal,
    candidate_digest: candidateDigest,
    verification_input_digest: verificationInputDigest,
    scope_paths: normalizedAllowed,
    candidate_files_json_entries: detailed,
    secret_scan_paths: [...new Set(secretScanPaths)].sort(compareCodeUnit),
    inputManifest: walked.inputManifest,
    filesByPath: walked.filesByPath,
    dirsByPath: walked.dirsByPath,
    symlinksByPath: walked.symlinksByPath,
    resolvedScopePaths,
  };
}

/** Re-capture live workspace snapshot matching the exact submit mode of a stored manual submission
 * (read-only zero-scope, explicit file sub-selection, or omitted default/directory expansion). */
export function captureLiveSnapshotForManualSubmission(
  formalRoot: string,
  cardSpec: { readonly mode?: "read" | "write"; readonly allowed_paths: readonly string[] },
  storedScopePaths: readonly string[],
  extraAliasRoots?: readonly string[],
): ManualFullWorkspaceSnapshot {
  const cardMode: "read" | "write" = cardSpec.mode === "read" ? "read" : "write";
  const normalizedAllowed = normalizeDeclaredRelPaths(cardSpec.allowed_paths);
  if (cardMode === "read" && normalizedAllowed.length === 0) {
    return captureManualVerificationSnapshot(formalRoot, {
      cardMode: "read",
      allowedPaths: [],
      ...(extraAliasRoots !== undefined ? { extraAliasRoots } : {}),
    });
  }
  const normalizedStored = normalizeDeclaredRelPaths(storedScopePaths);
  const matchesAllowedExactly =
    canonicalStringify(normalizedStored) === canonicalStringify(normalizedAllowed);
  return captureManualVerificationSnapshot(formalRoot, {
    cardMode,
    allowedPaths: normalizedAllowed,
    ...(matchesAllowedExactly ? {} : { explicitScopePaths: normalizedStored }),
    ...(extraAliasRoots !== undefined ? { extraAliasRoots } : {}),
  });
}

/** Capture a protected scope baseline (allowed_paths, extra_readonly_paths, or union for presentation)
 * using ONLY `lstatSync` before reading files so FIFOs/sockets/devices NEVER block! */
export function captureManualProtectedScope(
  formalRoot: string,
  roots: readonly string[],
  options: {
    readonly forbidSymlinks: boolean;
    readonly allowSpecialAsDrift: boolean;
  },
): ManualProtectedScopeCaptureResult {
  const formalReal = resolveExistingPathPosixOrder(formalRoot);
  const sortedRoots = normalizeDeclaredRelPaths(roots);
  const byPath = new Map<string, ManualProtectedScopeEntry>();

  const walkDir = (dirRel: string): ManualProtectedScopeCaptureDrift | null => {
    const dirAbs = join(formalReal, dirRel);
    const names = readdirSync(dirAbs).sort(compareCodeUnit);
    for (let i = 0; i < names.length; i += 1) {
      const name = names[i]!;
      if (MANUAL_SNAPSHOT_SKIP_DIRS.has(name)) {
        continue;
      }
      const rel = `${dirRel}/${name}`;
      const abs = join(formalReal, rel);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) {
        if (options.forbidSymlinks) {
          if (options.allowSpecialAsDrift) {
            return { ok: false, drift_kind: "type_changed", path: rel };
          }
          throw new ProtocolError(
            "FORBIDDEN",
            `Symlink is forbidden inside protected write scope: ${rel}`,
            "SYMLINK_FORBIDDEN",
          );
        }
        byPath.set(rel, {
          path: rel,
          kind: "symlink",
          present: true,
          sha256: null,
          mode: null,
          target: readlinkSync(abs),
        });
      } else if (st.isDirectory()) {
        byPath.set(rel, {
          path: rel,
          kind: "directory",
          present: true,
          sha256: null,
          mode: st.mode & 0o777,
          target: null,
        });
        const subDrift = walkDir(rel);
        if (subDrift !== null) return subDrift;
      } else if (st.isFile()) {
        const bytes = readFileSync(abs);
        byPath.set(rel, {
          path: rel,
          kind: "file",
          present: true,
          sha256: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
          mode: st.mode & 0o777,
          target: null,
        });
      } else {
        if (options.allowSpecialAsDrift) {
          return { ok: false, drift_kind: "type_changed", path: rel };
        }
        throw new ProtocolError(
          "EVIDENCE_INVALID",
          `Unsupported special file type in protected scope: ${rel}`,
          "UNSUPPORTED_FILE_TYPE",
        );
      }
    }
    return null;
  };

  for (const rootRel of sortedRoots) {
    if (containsSkippedSegment(rootRel)) {
      if (options.allowSpecialAsDrift) {
        return { ok: false, drift_kind: "type_changed", path: rootRel };
      }
      throw new ProtocolError("FORBIDDEN", `Skipped internal path forbidden: ${rootRel}`);
    }
    const parts = rootRel.split("/");
    let cur = formalReal;
    let missing = false;
    for (let i = 0; i < parts.length; i += 1) {
      cur = join(cur, parts[i]!);
      let st;
      try {
        st = lstatSync(cur);
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          missing = true;
          break;
        }
        throw err;
      }
      const curRel = parts.slice(0, i + 1).join("/");
      if (i < parts.length - 1) {
        if (st.isSymbolicLink()) {
          if (options.allowSpecialAsDrift) {
            return { ok: false, drift_kind: "type_changed", path: curRel };
          }
          throw new ProtocolError(
            "FORBIDDEN",
            `Symlink is forbidden along scope ancestor: ${curRel}`,
            "SYMLINK_FORBIDDEN",
          );
        }
        if (!st.isDirectory()) {
          if (st.isFile()) {
            missing = true;
            break;
          }
          if (options.allowSpecialAsDrift) {
            return { ok: false, drift_kind: "type_changed", path: curRel };
          }
          throw new ProtocolError(
            "EVIDENCE_INVALID",
            `Unsupported special file along scope ancestor: ${curRel}`,
            "UNSUPPORTED_FILE_TYPE",
          );
        }
      } else {
        if (st.isSymbolicLink()) {
          if (options.forbidSymlinks) {
            if (options.allowSpecialAsDrift) {
              return { ok: false, drift_kind: "type_changed", path: rootRel };
            }
            throw new ProtocolError(
              "FORBIDDEN",
              `Symlink is forbidden inside protected write scope: ${rootRel}`,
              "SYMLINK_FORBIDDEN",
            );
          }
          byPath.set(rootRel, {
            path: rootRel,
            kind: "symlink",
            present: true,
            sha256: null,
            mode: null,
            target: readlinkSync(cur),
          });
        } else if (st.isDirectory()) {
          byPath.set(rootRel, {
            path: rootRel,
            kind: "directory",
            present: true,
            sha256: null,
            mode: st.mode & 0o777,
            target: null,
          });
          const subDrift = walkDir(rootRel);
          if (subDrift !== null) return subDrift;
        } else if (st.isFile()) {
          const bytes = readFileSync(cur);
          byPath.set(rootRel, {
            path: rootRel,
            kind: "file",
            present: true,
            sha256: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
            mode: st.mode & 0o777,
            target: null,
          });
        } else {
          if (options.allowSpecialAsDrift) {
            return { ok: false, drift_kind: "type_changed", path: rootRel };
          }
          throw new ProtocolError(
            "EVIDENCE_INVALID",
            `Unsupported special file type in protected scope: ${rootRel}`,
            "UNSUPPORTED_FILE_TYPE",
          );
        }
      }
    }
    if (missing) {
      byPath.set(rootRel, {
        path: rootRel,
        kind: "missing",
        present: false,
        sha256: null,
        mode: null,
        target: null,
      });
    }
  }

  const entries = [...byPath.values()].sort((a, b) => compareCodeUnit(a.path, b.path));
  const scopeDigest = canonicalDigest({
    version: 1,
    kind: "manual_protected_scope",
    roots: sortedRoots,
    entries,
  });
  const presentationDigest = canonicalDigest({
    version: 3,
    kind: "manual_milestone_candidate",
    scope_roots: sortedRoots,
    entries,
  });

  return {
    ok: true,
    roots: sortedRoots,
    entries,
    scope_digest: scopeDigest,
    presentation_digest: presentationDigest,
  };
}

/** Build protected scope & v3 presentation baseline EXCLUSIVELY from an already-validated
 * in-memory `ManualFullWorkspaceSnapshot` (ZERO additional disk reads or TOCTOU window!). */
export function buildManualProtectedScopeFromSnapshot(
  snap: Pick<ManualFullWorkspaceSnapshot, "filesByPath" | "dirsByPath" | "symlinksByPath" | "inputManifest"> & {
    readonly resolvedScopePaths?: ReadonlyMap<string, ManualResolvedScopePath>;
  },
  roots: readonly string[],
  options: { readonly forbidSymlinks: boolean },
): ManualProtectedScopeCaptureOk {
  const sortedRoots = normalizeDeclaredRelPaths(roots);
  const byPath = new Map<string, ManualProtectedScopeEntry>();

  const resolveExactInMemory = (rootRel: string): ManualResolvedScopePath => {
    const preResolved = snap.resolvedScopePaths?.get(rootRel);
    if (preResolved !== undefined) {
      return preResolved;
    }
    const parts = rootRel.split("/");
    for (let i = 0; i < parts.length - 1; i += 1) {
      const ancRel = parts.slice(0, i + 1).join("/");
      if (snap.symlinksByPath.has(ancRel)) {
        return { kind: "ancestor_symlink", ancestorRel: ancRel };
      }
      if (!snap.dirsByPath.has(ancRel)) {
        return { kind: "missing" };
      }
    }
    if (snap.symlinksByPath.has(rootRel)) {
      return { kind: "symlink", onDiskRel: rootRel };
    }
    if (snap.dirsByPath.has(rootRel)) {
      return { kind: "directory", onDiskRel: rootRel };
    }
    if (snap.filesByPath.has(rootRel)) {
      return { kind: "file", onDiskRel: rootRel };
    }
    return { kind: "missing" };
  };

  for (const rootRel of sortedRoots) {
    if (containsSkippedSegment(rootRel)) {
      throw new ProtocolError("FORBIDDEN", `Skipped internal path forbidden: ${rootRel}`);
    }
    const resolved = resolveExactInMemory(rootRel);
    switch (resolved.kind) {
      case "ancestor_symlink":
        throw new ProtocolError(
          "FORBIDDEN",
          `Symlink is forbidden along scope ancestor: ${resolved.ancestorRel}`,
          "SYMLINK_FORBIDDEN",
        );
      case "ancestor_special":
        throw new ProtocolError(
          "EVIDENCE_INVALID",
          `Unsupported special file along scope ancestor: ${resolved.ancestorRel}`,
          "UNSUPPORTED_FILE_TYPE",
        );
      case "leaf_special":
        throw new ProtocolError(
          "EVIDENCE_INVALID",
          `Unsupported special file type in protected scope: ${rootRel}`,
          "UNSUPPORTED_FILE_TYPE",
        );
      case "ancestor_file":
      case "missing":
        byPath.set(rootRel, {
          path: rootRel,
          kind: "missing",
          present: false,
          sha256: null,
          mode: null,
          target: null,
        });
        break;
      case "symlink": {
        if (options.forbidSymlinks) {
          throw new ProtocolError(
            "FORBIDDEN",
            `Symlink is forbidden inside protected write scope: ${rootRel}`,
            "SYMLINK_FORBIDDEN",
          );
        }
        byPath.set(rootRel, {
          path: rootRel,
          kind: "symlink",
          present: true,
          sha256: null,
          mode: null,
          target: snap.symlinksByPath.get(resolved.onDiskRel)!,
        });
        break;
      }
      case "directory": {
        byPath.set(rootRel, {
          path: rootRel,
          kind: "directory",
          present: true,
          sha256: null,
          mode: snap.dirsByPath.get(resolved.onDiskRel)!,
          target: null,
        });
        const prefix = `${resolved.onDiskRel}/`;
        for (const item of snap.inputManifest) {
          if (!item.path.startsWith(prefix)) continue;
          const emittedPath = `${rootRel}/${item.path.slice(prefix.length)}`;
          if (item.kind === "symlink") {
            if (options.forbidSymlinks) {
              throw new ProtocolError(
                "FORBIDDEN",
                `Symlink is forbidden inside protected write scope: ${emittedPath}`,
                "SYMLINK_FORBIDDEN",
              );
            }
            byPath.set(emittedPath, {
              path: emittedPath,
              kind: "symlink",
              present: true,
              sha256: null,
              mode: null,
              target: item.target,
            });
          } else if (item.kind === "directory") {
            byPath.set(emittedPath, {
              path: emittedPath,
              kind: "directory",
              present: true,
              sha256: null,
              mode: item.mode,
              target: null,
            });
          } else {
            byPath.set(emittedPath, {
              path: emittedPath,
              kind: "file",
              present: true,
              sha256: item.sha256,
              mode: item.mode,
              target: null,
            });
          }
        }
        break;
      }
      case "file": {
        const fileData = snap.filesByPath.get(resolved.onDiskRel)!;
        byPath.set(rootRel, {
          path: rootRel,
          kind: "file",
          present: true,
          sha256: fileData.sha256,
          mode: fileData.mode,
          target: null,
        });
        break;
      }
    }
  }

  const entries = [...byPath.values()].sort((a, b) => compareCodeUnit(a.path, b.path));
  const scopeDigest = canonicalDigest({
    version: 1,
    kind: "manual_protected_scope",
    roots: sortedRoots,
    entries,
  });
  const presentationDigest = canonicalDigest({
    version: 3,
    kind: "manual_milestone_candidate",
    scope_roots: sortedRoots,
    entries,
  });

  return {
    ok: true,
    roots: sortedRoots,
    entries,
    scope_digest: scopeDigest,
    presentation_digest: presentationDigest,
  };
}

export type FrozenSymlinkValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly path: string; readonly target: string };

function isAsciiAlphaCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

export function isWindowsDriveAbsolutePath(rawPath: string): boolean {
  return (
    rawPath.length >= 3 &&
    isAsciiAlphaCode(rawPath.charCodeAt(0)) &&
    rawPath.charCodeAt(1) === 58 &&
    (rawPath.charCodeAt(2) === 92 || rawPath.charCodeAt(2) === 47)
  );
}

function normalizeWindowsSlashes(rawPath: string): string {
  return rawPath.replaceAll("\\", "/");
}

function stripTrailingSlashesPreservingRoot(normPath: string, isWinDrive: boolean): string {
  const minLen = isWinDrive ? 3 : 1;
  let end = normPath.length;
  while (end > minLen && normPath.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return normPath.slice(0, end);
}

function extractRelativeTailWithinRoot(
  rawPath: string,
  formalReal: string,
): { readonly isAbsolutePath: boolean; readonly withinRoot: boolean; readonly relPosix: string } {
  const formalIsWin = isWindowsDriveAbsolutePath(formalReal);
  if (formalIsWin) {
    if (isWindowsDriveAbsolutePath(rawPath)) {
      const formalNorm = stripTrailingSlashesPreservingRoot(normalizeWindowsSlashes(formalReal), true);
      const rawNorm = stripTrailingSlashesPreservingRoot(normalizeWindowsSlashes(rawPath), true);
      const formalLower = formalNorm.toLowerCase();
      const rawLower = rawNorm.toLowerCase();
      if (rawLower === formalLower) {
        return { isAbsolutePath: true, withinRoot: true, relPosix: "" };
      }
      const formalPrefixLower = formalLower.endsWith("/") ? formalLower : `${formalLower}/`;
      if (rawLower.startsWith(formalPrefixLower)) {
        return { isAbsolutePath: true, withinRoot: true, relPosix: rawNorm.slice(formalPrefixLower.length) };
      }
      return { isAbsolutePath: true, withinRoot: false, relPosix: "" };
    }
    if (rawPath.startsWith("/") || rawPath.startsWith("\\")) {
      return { isAbsolutePath: true, withinRoot: false, relPosix: "" };
    }
    return { isAbsolutePath: false, withinRoot: false, relPosix: "" };
  }

  if (rawPath.startsWith("/")) {
    const formalNorm = stripTrailingSlashesPreservingRoot(formalReal, false);
    const formalPrefix = formalNorm === "/" ? "/" : `${formalNorm}/`;
    if (rawPath === formalNorm) {
      return { isAbsolutePath: true, withinRoot: true, relPosix: "" };
    }
    if (rawPath.startsWith(formalPrefix)) {
      return { isAbsolutePath: true, withinRoot: true, relPosix: rawPath.slice(formalPrefix.length) };
    }
    return { isAbsolutePath: true, withinRoot: false, relPosix: "" };
  }
  if (isWindowsDriveAbsolutePath(rawPath)) {
    return { isAbsolutePath: true, withinRoot: false, relPosix: "" };
  }
  return { isAbsolutePath: false, withinRoot: false, relPosix: "" };
}

/** Remap a host workspace path (POSIX or Windows drive-letter + backslash/slash) into the
 * container mount path (`/workspace` or `/workspace/<posix-rel>`). Paths outside `formalReal`
 * or bare command names (e.g. `node`, `/bin/sh`) are returned unchanged. */
export function remapWorkspacePathForContainer(
  rawPath: string,
  formalReal: string,
  containerRoot = "/workspace",
): string {
  const extracted = extractRelativeTailWithinRoot(rawPath, formalReal);
  if (!extracted.isAbsolutePath || !extracted.withinRoot) {
    return rawPath;
  }
  const cleanRoot = stripTrailingSlashesPreservingRoot(containerRoot, false);
  if (extracted.relPosix.length === 0) {
    return cleanRoot;
  }
  return `${cleanRoot}/${extracted.relPosix}`;
}

/** Remap a validated frozen symlink target for snapshot materialization (POSIX or Windows host).
 * In `containerMountMode`, absolute targets inside `formalReal` map to `/workspace/...` and
 * Windows-style relative backslash separators are normalized to `/` for Linux container resolution. */
export function remapFrozenSymlinkTarget(
  rawTarget: string,
  formalReal: string,
  targetRoot: string,
  containerMountMode: boolean,
): string {
  const extracted = extractRelativeTailWithinRoot(rawTarget, formalReal);
  if (extracted.isAbsolutePath && extracted.withinRoot) {
    const targetIsWin = isWindowsDriveAbsolutePath(targetRoot);
    const cleanRoot = stripTrailingSlashesPreservingRoot(
      targetIsWin ? normalizeWindowsSlashes(targetRoot) : targetRoot,
      targetIsWin,
    );
    return extracted.relPosix.length === 0 ? cleanRoot : `${cleanRoot}/${extracted.relPosix}`;
  }
  if (containerMountMode && isWindowsDriveAbsolutePath(formalReal)) {
    return normalizeWindowsSlashes(rawTarget);
  }
  return rawTarget;
}

/** Purely in-memory POSIX/Windows segment-by-segment symlink chain validation over frozen snapshot entries.
 * Never collapses `..` lexically before expanding intermediate symlinks, and verifies remapped
 * absolute targets stay strictly within snapshot root. */
export function validateFrozenSnapshotSymlinks(
  formalReal: string,
  snap: Pick<ManualFullWorkspaceSnapshot, "filesByPath" | "dirsByPath" | "symlinksByPath">,
): FrozenSymlinkValidationResult {
  const formalIsWin = isWindowsDriveAbsolutePath(formalReal);

  const lookupFrozenKind = (relPath: string): "file" | "directory" | "symlink" | "missing" => {
    if (snap.symlinksByPath.has(relPath)) return "symlink";
    if (snap.dirsByPath.has(relPath)) return "directory";
    if (snap.filesByPath.has(relPath)) return "file";
    return "missing";
  };

  const splitRawSegments = (raw: string): string[] =>
    (formalIsWin ? normalizeWindowsSlashes(raw) : raw).split("/");

  const sortedLinks = [...snap.symlinksByPath.entries()].sort((a, b) => compareCodeUnit(a[0], b[0]));
  for (const [linkRel, rawTarget] of sortedLinks) {
    if (typeof rawTarget !== "string" || rawTarget.length === 0 || rawTarget.includes("\0")) {
      return { ok: false, path: linkRel, target: rawTarget };
    }

    let cursor: string[];
    let queue: string[];
    const initExt = extractRelativeTailWithinRoot(rawTarget, formalReal);
    if (initExt.isAbsolutePath) {
      if (!initExt.withinRoot) {
        return { ok: false, path: linkRel, target: rawTarget };
      }
      cursor = [];
      queue = initExt.relPosix.length > 0 ? initExt.relPosix.split("/") : [];
    } else {
      const parentRel = dirname(linkRel);
      cursor = parentRel === "." || parentRel === "" ? [] : parentRel.split("/");
      queue = splitRawSegments(rawTarget);
    }

    let hops = 0;
    let steps = 0;
    let enteredMissing = false;

    while (queue.length > 0) {
      steps += 1;
      if (steps > MAX_FROZEN_PATH_STEPS) {
        return { ok: false, path: linkRel, target: rawTarget };
      }
      const seg = queue.shift()!;
      if (seg === "" || seg === ".") {
        continue;
      }
      if (seg === "..") {
        // Cannot prove POSIX resolution of `..` after a missing segment or escaping above root.
        if (enteredMissing || cursor.length === 0) {
          return { ok: false, path: linkRel, target: rawTarget };
        }
        cursor.pop();
        continue;
      }

      if (enteredMissing) {
        // Plain forward segment under a missing in-root directory stays inside root.
        cursor.push(seg);
        continue;
      }

      const candidateRel = cursor.length > 0 ? `${cursor.join("/")}/${seg}` : seg;
      const kind = lookupFrozenKind(candidateRel);
      if (kind === "symlink") {
        hops += 1;
        if (hops > MAX_FROZEN_SYMLINK_HOPS) {
          return { ok: false, path: linkRel, target: rawTarget };
        }
        const hopTarget = snap.symlinksByPath.get(candidateRel)!;
        if (hopTarget.length === 0 || hopTarget.includes("\0")) {
          return { ok: false, path: linkRel, target: rawTarget };
        }
        const hopExt = extractRelativeTailWithinRoot(hopTarget, formalReal);
        if (hopExt.isAbsolutePath) {
          if (!hopExt.withinRoot) {
            return { ok: false, path: linkRel, target: rawTarget };
          }
          cursor = [];
          const hopSegs = hopExt.relPosix.length > 0 ? hopExt.relPosix.split("/") : [];
          queue = [...hopSegs, ...queue];
        } else {
          // Relative hop resolves from directory containing the symlink (`cursor` is already that parent!)
          const hopSegs = splitRawSegments(hopTarget);
          queue = [...hopSegs, ...queue];
        }
        continue;
      }

      if (kind === "directory") {
        cursor.push(seg);
        continue;
      }

      if (kind === "file") {
        // Check if any meaningful segment remains after a regular file (cannot traverse through file).
        const hasRemaining = queue.some((rem) => rem !== "" && rem !== ".");
        if (hasRemaining) {
          return { ok: false, path: linkRel, target: rawTarget };
        }
        cursor.push(seg);
        continue;
      }

      // Missing segment: allowed ONLY if all subsequent segments are plain forward names (no `..`).
      enteredMissing = true;
      cursor.push(seg);
    }
  }

  return { ok: true };
}

/** Materialize an isolated ephemeral verification workspace EXCLUSIVELY from frozen memory
 * bytes, preserving empty directories, exact directory permissions, and validated symlinks. */
export function materializeManualVerificationSnapshot(
  controlRoot: string,
  formalReal: string,
  snap: ManualFullWorkspaceSnapshot,
  options?: { readonly containerMountMode?: boolean },
):
  | { readonly ok: false; readonly path: string; readonly target: string }
  | { readonly ok: true; readonly snapshotDir: string; readonly cleanup: () => void } {
  const containerMountMode = options?.containerMountMode === true;
  const linkCheck = validateFrozenSnapshotSymlinks(formalReal, snap);
  if (!linkCheck.ok) {
    return linkCheck;
  }

  const baseDir = join(controlRoot, "mcp-verify-snapshots");
  mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  const snapshotDir = resolveExistingPathPosixOrder(mkdtempSync(join(baseDir, "snap-")));
  chmodSync(snapshotDir, containerMountMode ? 0o755 : 0o700);

  const dirsSortedByDepthAsc = [...snap.dirsByPath.entries()].sort((a, b) => {
    const da = a[0].split("/").length;
    const db = b[0].split("/").length;
    return da !== db ? da - db : compareCodeUnit(a[0], b[0]);
  });

  const cleanup = (): void => {
    try {
      for (const [rel] of dirsSortedByDepthAsc) {
        try {
          chmodSync(join(snapshotDir, rel), 0o700);
        } catch {
          // Best-effort restore write bit before rmSync.
        }
      }
      rmSync(snapshotDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  };

  try {
    // 1. Create all directories shallow-to-deep with 0700 so child files/symlinks can be written.
    for (const [rel] of dirsSortedByDepthAsc) {
      mkdirSync(join(snapshotDir, rel), { recursive: true, mode: 0o700 });
    }

    // 2. Write all regular files from frozen memory and apply exact permissions
    //    (in containerMountMode, grant read/exec bits to rootless UID 65534 while Docker mounts `:ro`).
    for (const [rel, fileData] of snap.filesByPath.entries()) {
      const dst = join(snapshotDir, rel);
      mkdirSync(dirname(dst), { recursive: true, mode: containerMountMode ? 0o755 : 0o700 });
      writeFileSync(dst, fileData.bytes);
      const effectiveMode = containerMountMode
        ? (fileData.mode & 0o100) !== 0
          ? (fileData.mode & 0o777) | 0o555
          : (fileData.mode & 0o777) | 0o444
        : fileData.mode;
      chmodSync(dst, effectiveMode);
    }

    // 3. Recreate validated symlinks (remapping formalReal-prefixed POSIX or Windows absolute targets into snapshotDir or /workspace).
    const symlinkTargetRoot = containerMountMode ? "/workspace" : snapshotDir;
    for (const [rel, rawTarget] of snap.symlinksByPath.entries()) {
      const dst = join(snapshotDir, rel);
      mkdirSync(dirname(dst), { recursive: true, mode: containerMountMode ? 0o755 : 0o700 });
      const materializedTarget = remapFrozenSymlinkTarget(rawTarget, formalReal, symlinkTargetRoot, containerMountMode);
      symlinkSync(materializedTarget, dst);
    }

    // 4. Apply exact original directory modes deep-to-shallow.
    for (let i = dirsSortedByDepthAsc.length - 1; i >= 0; i -= 1) {
      const [rel, mode] = dirsSortedByDepthAsc[i]!;
      const effectiveDirMode = containerMountMode ? (mode & 0o777) | 0o555 : mode;
      chmodSync(join(snapshotDir, rel), effectiveDirMode);
    }

    return { ok: true, snapshotDir, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

/** Idempotently strip read-only predecessors from `steps.promotions` in manual-mode runs
 * (compat for existing 2a runs that copied all `depends_on` into `steps.promotions`),
 * restoring any step blocked solely by `definition_conflict:promotion_required_on_readonly_predecessor:*`. */
export function normalizeManualReadonlyPromotionDepsInTx(
  projectDb: Database.Database,
  runId: string,
): void {
  if (!tableExists(projectDb, "steps")) return;
  const rows = projectDb
    .prepare(
      "SELECT node_id, mode, promotions, lifecycle, active_attempt_id, disposition FROM steps WHERE run_id=?",
    )
    .all(runId) as Array<{
    node_id: string;
    mode: string;
    promotions: string;
    lifecycle: string;
    active_attempt_id: string | null;
    disposition: string | null;
  }>;
  if (rows.length === 0) return;

  const readNodes = new Set<string>();
  for (const r of rows) {
    if (r.mode === "read") {
      readNodes.add(r.node_id);
    }
  }
  if (readNodes.size === 0) return;

  for (const r of rows) {
    let proms: string[] = [];
    try {
      const parsed = JSON.parse(r.promotions) as unknown;
      if (Array.isArray(parsed)) {
        proms = parsed.filter((x): x is string => typeof x === "string");
      }
    } catch {
      continue;
    }
    const filtered = proms.filter((p) => !readNodes.has(p));
    const promsChanged = filtered.length !== proms.length;
    const isReadonlyBlocked =
      r.lifecycle === "blocked" &&
      r.active_attempt_id === null &&
      typeof r.disposition === "string" &&
      r.disposition.startsWith("definition_conflict:promotion_required_on_readonly_predecessor:");

    if (promsChanged || isReadonlyBlocked) {
      if (isReadonlyBlocked) {
        projectDb
          .prepare(
            "UPDATE steps SET promotions=?, lifecycle='pending', disposition=NULL WHERE run_id=? AND node_id=?",
          )
          .run(JSON.stringify(filtered), runId, r.node_id);
      } else {
        projectDb
          .prepare("UPDATE steps SET promotions=? WHERE run_id=? AND node_id=?")
          .run(JSON.stringify(filtered), runId, r.node_id);
      }
    }
  }
}

export function buildManualSettleEvidence(args: {
  readonly journal_id: string;
  readonly review_receipt_id: string;
  readonly project_id: string;
  readonly run_id: string;
  readonly attempt_id: string;
  readonly reservation_id: string;
  readonly account_reservation_id: string;
  readonly reason: string;
  readonly settled_at: string;
}): { readonly settlement_body: string; readonly settlement_result: string } {
  const bodyObj: ManualSettlementBodyRecord = {
    journal_id: args.journal_id,
    review_receipt_id: args.review_receipt_id,
    project_id: args.project_id,
    run_id: args.run_id,
    attempt_id: args.attempt_id,
    reservation_id: args.reservation_id,
    account_reservation_id: args.account_reservation_id,
    units_charged: 1,
    reason: args.reason,
    settled_at: args.settled_at,
  };
  const resultObj: ManualSettlementResultRecord = {
    status: "settled",
    journal_id: args.journal_id,
    review_receipt_id: args.review_receipt_id,
    units_charged: 1,
  };
  return {
    settlement_body: JSON.stringify(bodyObj),
    settlement_result: JSON.stringify(resultObj),
  };
}

export function buildManualReleaseEvidence(args: {
  readonly journal_id: string;
  readonly project_id: string;
  readonly run_id: string;
  readonly attempt_id: string;
  readonly reservation_id: string;
  readonly account_reservation_id: string;
  readonly reason: string;
  readonly released_at: string;
}): { readonly settlement_body: string; readonly settlement_result: string } {
  return {
    settlement_body: JSON.stringify({
      journal_id: args.journal_id,
      project_id: args.project_id,
      run_id: args.run_id,
      attempt_id: args.attempt_id,
      reservation_id: args.reservation_id,
      account_reservation_id: args.account_reservation_id,
      units_charged: 0,
      reason: args.reason,
      released_at: args.released_at,
    }),
    settlement_result: JSON.stringify({
      status: "released",
      journal_id: args.journal_id,
      units_charged: 0,
    }),
  };
}

function parseJsonObjectSafe(raw: string | null | undefined): Record<string, unknown> | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function verifySettledEvidenceMatch(
  rawBody: string | null | undefined,
  rawResult: string | null | undefined,
  journal: {
    readonly journal_id: string;
    readonly review_receipt_id: string | null;
    readonly project_id: string;
    readonly run_id: string;
    readonly attempt_id: string;
    readonly reservation_id: string;
    readonly account_reservation_id: string;
    readonly units_charged: number;
  },
): boolean {
  const body = parseJsonObjectSafe(rawBody);
  const res = parseJsonObjectSafe(rawResult);
  if (!body || !res) return false;
  if (
    body.journal_id !== journal.journal_id ||
    body.review_receipt_id !== journal.review_receipt_id ||
    body.units_charged !== journal.units_charged ||
    body.attempt_id !== journal.attempt_id ||
    body.run_id !== journal.run_id ||
    body.project_id !== journal.project_id
  ) {
    return false;
  }
  if (
    res.status !== "settled" ||
    res.journal_id !== journal.journal_id ||
    res.review_receipt_id !== journal.review_receipt_id ||
    res.units_charged !== journal.units_charged
  ) {
    return false;
  }
  return true;
}

/** Reconcile ALL pending `manual_settlement_journal` entries across project & control DBs.
 * MUST execute BEFORE `reconcileOrphanedBudgetHolds`. Fails closed with `SETTLEMENT_MISMATCH`
 * on any missing/mismatched reservation or incomplete settlement proof! */
export function reconcileManualSettlementJournal(
  projectDb: Database.Database,
  controlDb: Database.Database | null | undefined,
): string[] {
  if (!tableExists(projectDb, "manual_settlement_journal")) {
    return [];
  }
  const pendingRows = projectDb
    .prepare(
      `SELECT journal_id, project_id, run_id, attempt_id, reservation_id, account_reservation_id,
              review_receipt_id, action, units_charged, reason, settlement_body, settlement_result
       FROM manual_settlement_journal
       WHERE status='pending_control_settlement'
       ORDER BY rowid ASC`,
    )
    .all() as Array<{
    journal_id: string;
    project_id: string;
    run_id: string;
    attempt_id: string;
    reservation_id: string;
    account_reservation_id: string;
    review_receipt_id: string | null;
    action: "settle" | "release";
    units_charged: number;
    reason: string;
    settlement_body: string;
    settlement_result: string;
  }>;

  if (pendingRows.length === 0) {
    return [];
  }
  if (!controlDb || !tableExists(controlDb, "account_reservations")) {
    throw new ProtocolError(
      "CONFLICT",
      "Control database account_reservations table unavailable during manual settlement reconciliation.",
      "SETTLEMENT_MISMATCH",
    );
  }

  const reconciled: string[] = [];
  for (const row of pendingRows) {
    const projRes = projectDb
      .prepare(
        `SELECT reservation_id, project_id, run_id, attempt_id, status, settlement_body, settlement_result, blocked_reason
         FROM budget_reservations
         WHERE reservation_id=?
         LIMIT 1`,
      )
      .get(row.reservation_id) as
      | {
          reservation_id: string;
          project_id: string;
          run_id: string;
          attempt_id: string;
          status: string;
          settlement_body: string | null;
          settlement_result: string | null;
          blocked_reason: string | null;
        }
      | undefined;

    if (
      !projRes ||
      projRes.project_id !== row.project_id ||
      projRes.run_id !== row.run_id ||
      projRes.attempt_id !== row.attempt_id
    ) {
      throw new ProtocolError(
        "CONFLICT",
        `Project budget_reservations mismatch for manual settlement journal "${row.journal_id}".`,
        "SETTLEMENT_MISMATCH",
      );
    }

    const acctRes = controlDb
      .prepare(
        `SELECT reservation_id, project_id, run_id, attempt_id, status, settlement_body, settlement_result, blocked_reason
         FROM account_reservations
         WHERE reservation_id=?
         LIMIT 1`,
      )
      .get(row.account_reservation_id) as
      | {
          reservation_id: string;
          project_id: string;
          run_id: string;
          attempt_id: string;
          status: string;
          settlement_body: string | null;
          settlement_result: string | null;
          blocked_reason: string | null;
        }
      | undefined;

    if (
      !acctRes ||
      acctRes.project_id !== row.project_id ||
      acctRes.run_id !== row.run_id ||
      acctRes.attempt_id !== row.attempt_id ||
      acctRes.reservation_id !== row.account_reservation_id
    ) {
      throw new ProtocolError(
        "CONFLICT",
        `Control account_reservations identity mismatch for manual settlement journal "${row.journal_id}".`,
        "SETTLEMENT_MISMATCH",
      );
    }

    const nowIso = new Date().toISOString();

    if (row.action === "settle") {
      if (
        projRes.status !== "settled" ||
        !verifySettledEvidenceMatch(projRes.settlement_body, projRes.settlement_result, row)
      ) {
        throw new ProtocolError(
          "CONFLICT",
          `Project settlement proof mismatch for journal "${row.journal_id}".`,
          "SETTLEMENT_MISMATCH",
        );
      }

      if (acctRes.status === "held") {
        const up = atomic(controlDb, () =>
          controlDb
            .prepare(
              `UPDATE account_reservations
               SET status='settled', phase='confirmed', settlement_body=?, settlement_result=?, blocked_reason=NULL
               WHERE reservation_id=? AND status='held'`,
            )
            .run(row.settlement_body, row.settlement_result, row.account_reservation_id),
        );
        if (up.changes !== 1) {
          throw new ProtocolError(
            "CONFLICT",
            `Failed to settle control reservation "${row.account_reservation_id}".`,
            "SETTLEMENT_MISMATCH",
          );
        }
      } else if (acctRes.status === "settled") {
        if (!verifySettledEvidenceMatch(acctRes.settlement_body, acctRes.settlement_result, row)) {
          throw new ProtocolError(
            "CONFLICT",
            `Control reservation "${row.account_reservation_id}" settled evidence does not match journal "${row.journal_id}".`,
            "SETTLEMENT_MISMATCH",
          );
        }
      } else {
        throw new ProtocolError(
          "CONFLICT",
          `Control reservation "${row.account_reservation_id}" is in status "${acctRes.status}", expected "held" or matching "settled".`,
          "SETTLEMENT_MISMATCH",
        );
      }
    } else {
      // action === 'release'
      if (projRes.status !== "released") {
        throw new ProtocolError(
          "CONFLICT",
          `Project reservation "${row.reservation_id}" expected released for journal "${row.journal_id}".`,
          "SETTLEMENT_MISMATCH",
        );
      }
      if (acctRes.status === "held") {
        const up = atomic(controlDb, () =>
          controlDb
            .prepare(
              `UPDATE account_reservations
               SET status='released', blocked_reason=?
               WHERE reservation_id=? AND status='held'`,
            )
            .run(row.reason, row.account_reservation_id),
        );
        if (up.changes !== 1) {
          throw new ProtocolError(
            "CONFLICT",
            `Failed to release control reservation "${row.account_reservation_id}".`,
            "SETTLEMENT_MISMATCH",
          );
        }
      } else if (acctRes.status === "released") {
        if (acctRes.blocked_reason !== row.reason) {
          throw new ProtocolError(
            "CONFLICT",
            `Control reservation "${row.account_reservation_id}" released reason mismatch for journal "${row.journal_id}".`,
            "SETTLEMENT_MISMATCH",
          );
        }
      } else {
        throw new ProtocolError(
          "CONFLICT",
          `Control reservation "${row.account_reservation_id}" is in status "${acctRes.status}", expected "held" or "released".`,
          "SETTLEMENT_MISMATCH",
        );
      }
    }

    atomic(projectDb, () => {
      projectDb
        .prepare(
          `UPDATE manual_settlement_journal
           SET status='completed', completed_at=?
           WHERE journal_id=? AND status='pending_control_settlement'`,
        )
        .run(nowIso, row.journal_id);
    });
    reconciled.push(row.journal_id);
  }

  return reconciled;
}

export function getCardlessPackageIds(plan: StoredAutonomousPlanBody): string[] {
  const withCards = new Set<string>(plan.cards.map((c) => c.package_id));
  return plan.packages.filter((pkgId) => !withCards.has(pkgId)).sort(compareCodeUnit);
}

/** Read-only Stage B drift detection across ALL active `manual_review_receipts` of `runId`.
 * Uses `lstat` ONLY before reads; special files (FIFO/socket/device) count as `type_changed` drift. */
export function detectManualPostReviewDriftReadOnly(
  projectDb: Database.Database,
  runId: string,
  formalRoot: string,
): { readonly drifted: boolean; readonly drifted_cards: readonly string[]; readonly drifted_paths: readonly string[] } {
  if (!tableExists(projectDb, "manual_review_receipts")) {
    return { drifted: false, drifted_cards: [], drifted_paths: [] };
  }
  const activeRows = projectDb
    .prepare(
      `SELECT review_receipt_id, card_id, step_id, package_id,
              scope_digest, dependency_digest, scope_snapshot_json, dependency_snapshot_json
       FROM manual_review_receipts
       WHERE run_id=? AND status='active'
       ORDER BY recorded_at ASC, rowid ASC`,
    )
    .all(runId) as Array<{
    review_receipt_id: string;
    card_id: string;
    step_id: string;
    package_id: string;
    scope_digest: string;
    dependency_digest: string;
    scope_snapshot_json: string;
    dependency_snapshot_json: string;
  }>;

  if (activeRows.length === 0) {
    return { drifted: false, drifted_cards: [], drifted_paths: [] };
  }

  const runRow = projectDb
    .prepare("SELECT frozen_body FROM runs WHERE run_id=? LIMIT 1")
    .get(runId) as { frozen_body: string } | undefined;
  const plan = runRow ? (JSON.parse(runRow.frozen_body) as StoredAutonomousPlanBody) : null;
  const cardById = new Map((plan?.cards ?? []).map((c) => [c.card_id, c]));

  const driftedCards: string[] = [];
  const driftedPaths = new Set<string>();

  for (const row of activeRows) {
    const cardSpec = cardById.get(row.card_id);
    const allowedPaths = cardSpec?.allowed_paths ?? [];
    const extraReadonly = Array.isArray(cardSpec?.extra_readonly_paths)
      ? cardSpec!.extra_readonly_paths
      : [];

    const scopeLive = captureManualProtectedScope(formalRoot, allowedPaths, {
      forbidSymlinks: true,
      allowSpecialAsDrift: true,
    });
    if (!scopeLive.ok) {
      driftedCards.push(row.card_id);
      driftedPaths.add(scopeLive.path);
      continue;
    }
    const expectedScopeEntries = JSON.parse(row.scope_snapshot_json) as ManualProtectedScopeEntry[];
    if (
      scopeLive.scope_digest !== row.scope_digest ||
      canonicalStringify(scopeLive.entries) !== canonicalStringify(expectedScopeEntries)
    ) {
      driftedCards.push(row.card_id);
      for (const p of diffProtectedEntries(expectedScopeEntries, scopeLive.entries)) {
        driftedPaths.add(p);
      }
      continue;
    }

    const depLive = captureManualProtectedScope(formalRoot, extraReadonly, {
      forbidSymlinks: false,
      allowSpecialAsDrift: true,
    });
    if (!depLive.ok) {
      driftedCards.push(row.card_id);
      driftedPaths.add(depLive.path);
      continue;
    }
    const expectedDepEntries = JSON.parse(row.dependency_snapshot_json) as ManualProtectedScopeEntry[];
    if (
      depLive.scope_digest !== row.dependency_digest ||
      canonicalStringify(depLive.entries) !== canonicalStringify(expectedDepEntries)
    ) {
      driftedCards.push(row.card_id);
      for (const p of diffProtectedEntries(expectedDepEntries, depLive.entries)) {
        driftedPaths.add(p);
      }
    }
  }

  return {
    drifted: driftedCards.length > 0,
    drifted_cards: [...new Set(driftedCards)].sort(compareCodeUnit),
    drifted_paths: [...driftedPaths].sort(compareCodeUnit),
  };
}

function diffProtectedEntries(
  expected: readonly ManualProtectedScopeEntry[],
  actual: readonly ManualProtectedScopeEntry[],
): string[] {
  const expMap = new Map(expected.map((e) => [e.path, e]));
  const actMap = new Map(actual.map((e) => [e.path, e]));
  const paths = new Set<string>([...expMap.keys(), ...actMap.keys()]);
  const changed: string[] = [];
  for (const p of paths) {
    const a = expMap.get(p);
    const b = actMap.get(p);
    if (!a || !b || canonicalStringify(a) !== canonicalStringify(b)) {
      changed.push(p);
    }
  }
  return changed.sort(compareCodeUnit);
}

/** Check Stage B drift for ALL active reviewed cards AND commit the full persistent invalidation
 * cascade (revoking checkpoints, discarding claimed downstream attempts + releasing their holds,
 * invalidating receipts/acceptances/package_integrations/cardless packages, marking presentations
 * stale, and setting runs.wait_reason='candidate_reverification_required').
 * MUST be called inside the manual write lock! Commits independently so caller rejections never roll it back! */
export function applyManualPostReviewDriftInvalidation(
  projectDb: Database.Database,
  controlDb: Database.Database | null | undefined,
  runId: string,
  formalRoot: string,
  options?: { readonly alreadyInTx?: boolean },
): ManualDriftInvalidationSummary {
  const detected = detectManualPostReviewDriftReadOnly(projectDb, runId, formalRoot);
  if (!detected.drifted) {
    return {
      drifted: false,
      drifted_cards: [],
      invalidated_cards: [],
      invalidated_packages: [],
      discarded_attempts: [],
      released_journals: [],
    };
  }

  const runRow = projectDb
    .prepare("SELECT project_id, frozen_body FROM runs WHERE run_id=? LIMIT 1")
    .get(runId) as { project_id: string; frozen_body: string } | undefined;
  if (!runRow) {
    return {
      drifted: false,
      drifted_cards: [],
      invalidated_cards: [],
      invalidated_packages: [],
      discarded_attempts: [],
      released_journals: [],
    };
  }
  const plan = JSON.parse(runRow.frozen_body) as StoredAutonomousPlanBody;
  const allSteps = projectDb
    .prepare("SELECT node_id, dependencies, lifecycle, active_attempt_id FROM steps WHERE run_id=?")
    .all(runId) as Array<{
    node_id: string;
    dependencies: string;
    lifecycle: string;
    active_attempt_id: string | null;
  }>;

  const stepByCard = new Map(plan.cards.map((c) => [c.card_id, c.step_id]));
  const cardByStep = new Map(plan.cards.map((c) => [c.step_id, c]));

  const affectedSteps = new Set<string>();
  const affectedCards = new Set<string>();
  const affectedPackages = new Set<string>(getCardlessPackageIds(plan));

  for (const cid of detected.drifted_cards) {
    const sid = stepByCard.get(cid);
    const spec = sid ? cardByStep.get(sid) : undefined;
    if (sid) affectedSteps.add(sid);
    affectedCards.add(cid);
    if (spec) affectedPackages.add(spec.package_id);
  }

  // Compute transitive downstream closure from durable `steps.dependencies`.
  let grew = true;
  while (grew) {
    grew = false;
    for (const s of allSteps) {
      let deps: string[] = [];
      try {
        deps = JSON.parse(s.dependencies) as string[];
      } catch {
        deps = [];
      }
      if (deps.some((d) => affectedSteps.has(d)) && !affectedSteps.has(s.node_id)) {
        affectedSteps.add(s.node_id);
        const mapped = cardByStep.get(s.node_id);
        if (mapped) {
          affectedCards.add(mapped.card_id);
          affectedPackages.add(mapped.package_id);
        }
        grew = true;
      }
    }
  }

  const nowIso = new Date().toISOString();
  const discardedAttempts: string[] = [];
  const releaseReason = "upstream_post_review_drift_cancelled";

  const runMutation = (): void => {
    ensureManual2bSchema(projectDb);

    // 1. Delete checkpoints & discard any live attempts on affected steps.
    for (const stepId of affectedSteps) {
      projectDb
        .prepare("DELETE FROM step_checkpoints WHERE run_id=? AND node_id=?")
        .run(runId, stepId);

      const liveAttempts = projectDb
        .prepare(
          `SELECT attempt_id, execution_session_ref
           FROM attempts
           WHERE run_id=? AND step_id=? AND status IN ('prepared','active')`,
        )
        .all(runId, stepId) as Array<{ attempt_id: string; execution_session_ref: string }>;

      for (const att of liveAttempts) {
        projectDb
          .prepare("UPDATE attempts SET status='discarded' WHERE attempt_id=? AND status IN ('prepared','active')")
          .run(att.attempt_id);
        projectDb
          .prepare("UPDATE execution_sessions SET status='closed' WHERE execution_session_ref=?")
          .run(att.execution_session_ref);
        projectDb
          .prepare("UPDATE outbox SET delivery='retired', updated_at=? WHERE attempt_id=? AND delivery <> 'retired'")
          .run(nowIso, att.attempt_id);
        projectDb
          .prepare(
            `UPDATE manual_review_requests
             SET status='cancelled', decided_at=?
             WHERE run_id=? AND attempt_id=? AND status='pending'`,
          )
          .run(nowIso, runId, att.attempt_id);

        // Release project budget reservation + write durable release journal for control DB sync.
        const heldProj = projectDb
          .prepare(
            `SELECT reservation_id, project_id
             FROM budget_reservations
             WHERE run_id=? AND attempt_id=? AND status='held'
             LIMIT 1`,
          )
          .get(runId, att.attempt_id) as { reservation_id: string; project_id: string } | undefined;

        const outboxRow = projectDb
          .prepare("SELECT reservation_id, account_reservation_id FROM outbox WHERE attempt_id=? LIMIT 1")
          .get(att.attempt_id) as
          | { reservation_id: string | null; account_reservation_id: string | null }
          | undefined;

        if (heldProj) {
          projectDb
            .prepare(
              `UPDATE budget_reservations
               SET status='released', blocked_reason=?
               WHERE reservation_id=? AND status='held'`,
            )
            .run(releaseReason, heldProj.reservation_id);

          let acctResId = outboxRow?.account_reservation_id ?? null;
          if (!acctResId && controlDb && tableExists(controlDb, "account_reservations")) {
            const cRow = controlDb
              .prepare(
                "SELECT reservation_id FROM account_reservations WHERE run_id=? AND attempt_id=? AND status='held' LIMIT 1",
              )
              .get(runId, att.attempt_id) as { reservation_id: string } | undefined;
            acctResId = cRow?.reservation_id ?? null;
          }

          if (acctResId) {
            const existingJ = projectDb
              .prepare("SELECT 1 FROM manual_settlement_journal WHERE attempt_id=? LIMIT 1")
              .get(att.attempt_id);
            if (!existingJ) {
              const journalId = randomUUID();
              const ev = buildManualReleaseEvidence({
                journal_id: journalId,
                project_id: runRow.project_id,
                run_id: runId,
                attempt_id: att.attempt_id,
                reservation_id: heldProj.reservation_id,
                account_reservation_id: acctResId,
                reason: releaseReason,
                released_at: nowIso,
              });
              projectDb
                .prepare(
                  `INSERT INTO manual_settlement_journal(
                     journal_id, project_id, run_id, attempt_id, reservation_id, account_reservation_id,
                     review_receipt_id, action, units_charged, reason, settlement_body, settlement_result,
                     status, created_at, completed_at)
                   VALUES(?,?,?,?,?,?,NULL,'release',0,?,?,?,'pending_control_settlement',?,NULL)`,
                )
                .run(
                  journalId,
                  runRow.project_id,
                  runId,
                  att.attempt_id,
                  heldProj.reservation_id,
                  acctResId,
                  releaseReason,
                  ev.settlement_body,
                  ev.settlement_result,
                  nowIso,
                );
            }
          }
        }
        discardedAttempts.push(att.attempt_id);
      }
    }

    // 2. Compute completed status map for unaffected steps to decide ready vs pending.
    const completedUnaffected = new Set<string>();
    for (const s of allSteps) {
      if (!affectedSteps.has(s.node_id) && s.lifecycle === "completed") {
        completedUnaffected.add(s.node_id);
      }
    }

    for (const s of allSteps) {
      if (!affectedSteps.has(s.node_id)) continue;
      let deps: string[] = [];
      try {
        deps = JSON.parse(s.dependencies) as string[];
      } catch {
        deps = [];
      }
      const allDepsStillCompleted = deps.every((d) => !affectedSteps.has(d) && completedUnaffected.has(d));
      const nextLifecycle = allDepsStillCompleted ? "ready" : "pending";
      projectDb
        .prepare(
          `UPDATE steps
           SET lifecycle=?, active_attempt_id=NULL, disposition='post_review_drift'
           WHERE run_id=? AND node_id=?`,
        )
        .run(nextLifecycle, runId, s.node_id);
    }

    // 3. Invalidate active manual_review_receipts & card_acceptances.
    for (const cardId of affectedCards) {
      projectDb
        .prepare(
          `UPDATE manual_review_receipts
           SET status='invalidated', invalidated_reason='post_review_drift', invalidated_at=?
           WHERE run_id=? AND card_id=? AND status='active'`,
        )
        .run(nowIso, runId, cardId);
      if (tableExists(projectDb, "card_acceptances")) {
        projectDb
          .prepare(
            `UPDATE card_acceptances
             SET status='invalidated', invalidated_reason='post_review_drift', invalidated_at=?
             WHERE run_id=? AND card_id=? AND status='accepted'`,
          )
          .run(nowIso, runId, cardId);
      }
    }

    // 4. Invalidate affected packages AND all cardless packages.
    if (tableExists(projectDb, "package_integrations")) {
      for (const pkgId of affectedPackages) {
        projectDb
          .prepare(
            `UPDATE package_integrations
             SET status='invalidated', invalidated_reason='post_review_drift'
             WHERE run_id=? AND package_id=? AND status='passed'`,
          )
          .run(runId, pkgId);
      }
    }

    // 5. Mark active presentations stale and mark run as candidate_reverification_required.
    if (tableExists(projectDb, "acceptance_presentations")) {
      projectDb
        .prepare(
          `UPDATE acceptance_presentations
           SET status='stale', decided_at=?
           WHERE run_id=? AND status='presented'`,
        )
        .run(nowIso, runId);
    }
    projectDb
      .prepare(
        `UPDATE runs
         SET wait_reason='candidate_reverification_required'
         WHERE run_id=? AND intent='running'`,
      )
      .run(runId);
  };

  if (options?.alreadyInTx) {
    runMutation();
  } else {
    atomic(projectDb, runMutation);
  }

  let releasedJournals: string[] = [];
  if (!options?.alreadyInTx && controlDb && discardedAttempts.length > 0) {
    releasedJournals = reconcileManualSettlementJournal(projectDb, controlDb);
  }

  return {
    drifted: true,
    drifted_cards: detected.drifted_cards,
    invalidated_cards: [...affectedCards].sort(compareCodeUnit),
    invalidated_packages: [...affectedPackages].sort(compareCodeUnit),
    discarded_attempts: discardedAttempts,
    released_journals: releasedJournals,
  };
}

export interface ManualPresentationRow {
  readonly presentation_id: string;
  readonly run_id: string;
  readonly project_id: string;
  readonly milestone_id: string;
  readonly challenge_id: string;
  readonly candidate_digest: string;
  readonly scope_paths_json: string;
  readonly expected_packages_json: string;
  readonly expected_files_json: string;
  readonly expires_at: string;
  readonly status: "presented" | "accepted" | "changes_requested" | "stale";
  readonly created_at: string;
}

/** Verify a manual v3 presentation against live disk (read-only, lstat-first). */
export function verifyManualPresentationLiveReadOnly(
  projectDb: Database.Database,
  pres: ManualPresentationRow,
  formalRoot: string,
): {
  readonly ok: boolean;
  readonly live_digest: string | null;
  readonly drifted_paths: readonly string[];
  readonly reason: string | null;
} {
  // First verify all active reviewed cards still match their scope & dependency baselines.
  const cardDrift = detectManualPostReviewDriftReadOnly(projectDb, pres.run_id, formalRoot);
  if (cardDrift.drifted) {
    return {
      ok: false,
      live_digest: null,
      drifted_paths: cardDrift.drifted_paths,
      reason: "live_workspace_differs_from_reviewed_candidate",
    };
  }

  const scopeRoots = JSON.parse(pres.scope_paths_json) as string[];
  const expectedEntries = JSON.parse(pres.expected_files_json) as ManualProtectedScopeEntry[];
  const live = captureManualProtectedScope(formalRoot, scopeRoots, {
    forbidSymlinks: false,
    allowSpecialAsDrift: true,
  });
  if (!live.ok) {
    return {
      ok: false,
      live_digest: null,
      drifted_paths: [live.path],
      reason: "live_workspace_differs_from_reviewed_candidate",
    };
  }
  if (
    live.presentation_digest !== pres.candidate_digest ||
    canonicalStringify(live.entries) !== canonicalStringify(expectedEntries)
  ) {
    return {
      ok: false,
      live_digest: live.presentation_digest,
      drifted_paths: diffProtectedEntries(expectedEntries, live.entries),
      reason: "live_workspace_differs_from_reviewed_candidate",
    };
  }

  return {
    ok: true,
    live_digest: live.presentation_digest,
    drifted_paths: [],
    reason: null,
  };
}

/** Create a new manual v3 `acceptance_presentations` row inside an active project transaction.
 * When `frozenSnap` is supplied, builds the presentation strictly from memory (zero disk rescan). */
export function createManualPresentationInTx(args: {
  readonly projectDb: Database.Database;
  readonly runId: string;
  readonly projectId: string;
  readonly plan: StoredAutonomousPlanBody;
  readonly formalRoot: string;
  readonly frozenSnap?: ManualFullWorkspaceSnapshot;
  readonly challengeTtlSeconds?: number;
}): {
  readonly presentation_id: string;
  readonly challenge_id: string;
  readonly candidate_digest: string;
  readonly confirm_prefix: string;
  readonly expires_at: string;
  readonly scope_paths: readonly string[];
  readonly expected_packages: readonly string[];
  readonly entries: readonly ManualProtectedScopeEntry[];
} {
  const rootsSet = new Set<string>();
  for (const card of args.plan.cards) {
    for (const p of card.allowed_paths) rootsSet.add(stripTrailingSlash(p));
    if (Array.isArray(card.extra_readonly_paths)) {
      for (const p of card.extra_readonly_paths) rootsSet.add(stripTrailingSlash(p));
    }
  }
  const sortedRoots = [...rootsSet].sort(compareCodeUnit);
  const captured: ManualProtectedScopeCaptureResult = args.frozenSnap
    ? buildManualProtectedScopeFromSnapshot(args.frozenSnap, sortedRoots, { forbidSymlinks: false })
    : captureManualProtectedScope(args.formalRoot, sortedRoots, {
        forbidSymlinks: false,
        allowSpecialAsDrift: false,
      });
  if (!captured.ok) {
    throw new ProtocolError("VERSION_CONFLICT", `Protected scope drifted while presenting: ${captured.path}`);
  }

  const expectedPackages = [...new Set(args.plan.packages)].sort(compareCodeUnit);
  const presentationId = randomUUID();
  const challengeId = randomUUID();
  const nowIso = new Date().toISOString();
  const ttlSec = args.challengeTtlSeconds ?? DEFAULT_ACCEPTANCE_TTL_SECONDS;
  const expiresAt = new Date(Date.now() + ttlSec * 1000).toISOString();

  args.projectDb
    .prepare("UPDATE acceptance_presentations SET status='stale', decided_at=? WHERE run_id=? AND status='presented'")
    .run(nowIso, args.runId);

  args.projectDb
    .prepare(
      `UPDATE runs
       SET wait_reason=NULL
       WHERE run_id=? AND wait_reason IN ('candidate_reverification_required', 'candidate_reverification_in_progress', 'presentation_expired')`,
    )
    .run(args.runId);

  args.projectDb
    .prepare(
      `INSERT INTO acceptance_presentations(
         presentation_id, run_id, project_id, milestone_id, challenge_id, candidate_digest,
         scope_paths_json, expected_packages_json, expected_files_json, expires_at,
         status, decision_receipt_id, feedback_text, created_at, decided_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,'presented',NULL,NULL,?,NULL)`,
    )
    .run(
      presentationId,
      args.runId,
      args.projectId,
      args.plan.milestone_id,
      challengeId,
      captured.presentation_digest,
      JSON.stringify(captured.roots),
      JSON.stringify(expectedPackages),
      JSON.stringify(captured.entries),
      expiresAt,
      nowIso,
    );

  return {
    presentation_id: presentationId,
    challenge_id: challengeId,
    candidate_digest: captured.presentation_digest,
    confirm_prefix: captured.presentation_digest.slice(7, 15),
    expires_at: expiresAt,
    scope_paths: captured.roots,
    expected_packages: expectedPackages,
    entries: captured.entries,
  };
}

/** Verify complete authoritative readiness of a manual milestone run inside a transaction:
 * 1) all steps completed, 2) every card has an active manual_review_receipts row,
 * 3) every card has a matching accepted card_acceptances row (attempt_id, promotion_id, candidate_digest),
 * 4) every declared package (including cardless packages) has a latest package_integrations row
 *    with status === 'passed' and exact matching card_digests_json! */
export function verifyManualMilestoneCompletenessInTx(
  projectDb: Database.Database,
  runId: string,
  plan: StoredAutonomousPlanBody,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const stepRows = projectDb
    .prepare("SELECT node_id, lifecycle FROM steps WHERE run_id=?")
    .all(runId) as Array<{ readonly node_id: string; readonly lifecycle: string }>;
  if (stepRows.length !== plan.cards.length || stepRows.some((s) => s.lifecycle !== "completed")) {
    return { ok: false, reason: "incomplete_steps" };
  }

  const activeReceipts = projectDb
    .prepare(
      "SELECT card_id, attempt_id, promotion_id, candidate_digest FROM manual_review_receipts WHERE run_id=? AND status='active'",
    )
    .all(runId) as Array<{
    readonly card_id: string;
    readonly attempt_id: string;
    readonly promotion_id: string | null;
    readonly candidate_digest: string;
  }>;
  const receiptByCard = new Map(activeReceipts.map((r) => [r.card_id, r]));
  if (receiptByCard.size !== plan.cards.length) {
    return { ok: false, reason: "missing_active_review_receipt" };
  }
  for (const card of plan.cards) {
    if (!receiptByCard.has(card.card_id)) {
      return { ok: false, reason: "missing_active_review_receipt" };
    }
  }

  const acceptedCards = projectDb
    .prepare(
      "SELECT card_id, package_id, attempt_id, promotion_id, candidate_digest FROM card_acceptances WHERE run_id=? AND status='accepted'",
    )
    .all(runId) as Array<{
    readonly card_id: string;
    readonly package_id: string;
    readonly attempt_id: string;
    readonly promotion_id: string;
    readonly candidate_digest: string;
  }>;
  if (acceptedCards.length !== plan.cards.length) {
    return { ok: false, reason: "invalidated_card_acceptance" };
  }
  const acceptedByCard = new Map(acceptedCards.map((c) => [c.card_id, c]));
  for (const card of plan.cards) {
    const rec = receiptByCard.get(card.card_id)!;
    const acc = acceptedByCard.get(card.card_id);
    if (
      !acc ||
      acc.attempt_id !== rec.attempt_id ||
      acc.promotion_id !== rec.promotion_id ||
      acc.candidate_digest !== rec.candidate_digest
    ) {
      return { ok: false, reason: "card_acceptance_mismatch" };
    }
  }

  for (const pkgId of plan.packages) {
    const latestPkg = projectDb
      .prepare(
        "SELECT status, card_digests_json FROM package_integrations WHERE run_id=? AND package_id=? ORDER BY recorded_at DESC, rowid DESC LIMIT 1",
      )
      .get(runId, pkgId) as { readonly status: string; readonly card_digests_json: string } | undefined;
    if (!latestPkg || latestPkg.status !== "passed") {
      return { ok: false, reason: `package_not_passed:${pkgId}` };
    }
    const pkgCards = acceptedCards.filter((c) => c.package_id === pkgId);
    const expectedDigests = Object.fromEntries(pkgCards.map((c) => [c.card_id, c.candidate_digest]));
    let recordedDigests: Record<string, string>;
    try {
      recordedDigests = JSON.parse(latestPkg.card_digests_json) as Record<string, string>;
    } catch {
      return { ok: false, reason: `package_digest_invalid:${pkgId}` };
    }
    if (canonicalStringify(recordedDigests) !== canonicalStringify(expectedDigests)) {
      return { ok: false, reason: `package_digest_mismatch:${pkgId}` };
    }
  }

  return { ok: true };
}

/** Verify all cards, receipts, packages, and steps are valid and unchanged for a manual run,
 * then issue a fresh active presentation for a purely expired (`presented` expired OR `stale`
 * with `wait_reason='presentation_expired'`) presentation! Refuses if any receipt is invalidated
 * or live disk drifted (committing Stage B invalidation on newly detected drift). */
export function refreshManualExpiredPresentation(args: {
  readonly projectDb: Database.Database;
  readonly controlDb: Database.Database | null | undefined;
  readonly runId: string;
  readonly projectId: string;
  readonly formalRoot: string;
  readonly pres: ManualPresentationRow;
  readonly runWaitReason: string | null;
  readonly challengeTtlSeconds?: number;
}):
  | { readonly ok: true; readonly presentation: ManualPresentationRow; readonly live_digest: string }
  | {
      readonly ok: false;
      readonly drifted: boolean;
      readonly reason: string;
      readonly drifted_paths: readonly string[];
      readonly live_digest: string | null;
    } {
  const nowMs = Date.now();
  const isPresentedExpired =
    args.pres.status === "presented" &&
    (!Number.isFinite(Date.parse(args.pres.expires_at)) || Date.parse(args.pres.expires_at) <= nowMs);
  const isPureExpiredStale =
    args.pres.status === "stale" && args.runWaitReason === "presentation_expired";

  if (!isPresentedExpired && !isPureExpiredStale) {
    return {
      ok: false,
      drifted: false,
      reason: `presentation_not_refreshable:${args.pres.status}`,
      drifted_paths: [],
      live_digest: null,
    };
  }

  const runRow = args.projectDb
    .prepare("SELECT intent, frozen_body FROM runs WHERE run_id=? LIMIT 1")
    .get(args.runId) as { intent: string; frozen_body: string } | undefined;
  if (!runRow || runRow.intent !== "running") {
    return { ok: false, drifted: false, reason: "run_not_running", drifted_paths: [], live_digest: null };
  }
  const plan = JSON.parse(runRow.frozen_body) as StoredAutonomousPlanBody;

  const complete = verifyManualMilestoneCompletenessInTx(args.projectDb, args.runId, plan);
  if (!complete.ok) {
    return { ok: false, drifted: false, reason: complete.reason, drifted_paths: [], live_digest: null };
  }

  // Re-verify live workspace against presentation v3 digest & active card baselines!
  const liveCheck = verifyManualPresentationLiveReadOnly(args.projectDb, args.pres, args.formalRoot);
  if (!liveCheck.ok) {
    applyManualPostReviewDriftInvalidation(args.projectDb, args.controlDb, args.runId, args.formalRoot);
    return {
      ok: false,
      drifted: true,
      reason: liveCheck.reason ?? "live_workspace_differs_from_reviewed_candidate",
      drifted_paths: liveCheck.drifted_paths,
      live_digest: liveCheck.live_digest,
    };
  }

  // All checks passed! Issue brand-new active presentation preserving old expired row as stale.
  const created = atomic(args.projectDb, () => {
    const fresh = createManualPresentationInTx({
      projectDb: args.projectDb,
      runId: args.runId,
      projectId: args.projectId,
      plan,
      formalRoot: args.formalRoot,
      ...(args.challengeTtlSeconds !== undefined ? { challengeTtlSeconds: args.challengeTtlSeconds } : {}),
    });
    if (fresh.candidate_digest !== args.pres.candidate_digest) {
      throw new ProtocolError("VERSION_CONFLICT", "Renewed presentation digest differed from expired candidate.");
    }
    return args.projectDb
      .prepare(
        `SELECT presentation_id, run_id, project_id, milestone_id, challenge_id, candidate_digest,
                scope_paths_json, expected_packages_json, expected_files_json, expires_at, status, created_at
         FROM acceptance_presentations
         WHERE presentation_id=?`,
      )
      .get(fresh.presentation_id) as ManualPresentationRow;
  });

  return { ok: true, presentation: created, live_digest: liveCheck.live_digest! };
}
