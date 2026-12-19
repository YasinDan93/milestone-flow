// Cross-OS read-only reviewer isolation, executable resolution, process-tree cleanup,
// and safe host-verified changed-file context builder for tool-less CLI reviewers.
// Pure erasable TypeScript; works uniformly across macOS, Linux, and Windows.

import { spawnSync } from 'node:child_process';
import { accessSync, constants, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { terminateProcessTree } from '../../adapters/codex/codex-worker-parsing.ts';
import { resolveCanonicalPathForDeny } from '../../adapters/reviewers/codex-reviewer-sandbox.ts';
import { ProtocolError } from '../../protocol/errors.ts';
import { decodeStrictUtf8TextOrNull } from '../../application/review-evidence.ts';
import {
  isMacSeatbeltAvailable,
  prepareReadDenyOverlaySession,
  prepareSandboxedSpawn,
  type ReadDenyOverlaySession,
  type SandboxedSpawnPlan,
} from '../macos/sandbox-exec.ts';

export type CrossOsReviewerIsolationMode =
  | 'toolless_first_party'
  | 'generic_sandboxed';

export interface CrossOsReviewerIsolationSession {
  readonly platform: NodeJS.Platform;
  readonly sandbox_applied: boolean;
  readonly mechanism: string;
  readonly private_tmp_dir: string | null;
  wrap(executable: string, argv: readonly string[]): { command: string; argv: string[] };
  cleanup(): void;
}

const SECRET_REDACTION_PATTERNS: readonly RegExp[] = [
  /mf-(?:ctrl|eff)-[A-Za-z0-9_-]{8,}/g,
  /Bearer\s+[A-Za-z0-9._-]{12,}/gi,
  new RegExp(`\\b${['sk', '-'].join('')}[A-Za-z0-9_-]{16,}`, 'g'),
  new RegExp(`\\b${['gh', 'p_'].join('')}[A-Za-z0-9]{20,}`, 'g'),
  new RegExp(`\\b${['AK', 'IA'].join('')}[0-9A-Z]{16}\\b`, 'g'),
  /-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----/g,
];

export function redactReviewContextText(text: string): string {
  let out = text;
  for (const re of SECRET_REDACTION_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, '[REDACTED]');
  }
  return out;
}

function realpathNativeOrFallback(p: string): string {
  const fn = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;
  return fn(p);
}

interface DevIno {
  dev: number | bigint;
  ino: number | bigint;
}

function statDevInoOrNull(p: string): DevIno | null {
  try {
    const st = lstatSync(p);
    return { dev: st.dev, ino: st.ino };
  } catch {
    return null;
  }
}

function sameDevIno(a: DevIno | null, b: DevIno | null): boolean {
  return Boolean(a && b && a.dev === b.dev && a.ino === b.ino);
}

function isSameOrInsidePath(candidate: string, parent: string): boolean {
  const caseFold = process.platform === 'darwin' || process.platform === 'win32';
  const c = caseFold ? candidate.toLowerCase() : candidate;
  const p = caseFold ? parent.toLowerCase() : parent;
  if (c === p) return true;
  const suffix = p.endsWith(sep) ? p : `${p}${sep}`;
  return c.startsWith(suffix);
}

/** Fail closed with FORBIDDEN if `safeWorkspace` equals or sits inside any `denied_read_paths` entry
 * (checked via both native realpath + case-insensitive matching and physical dev/inode comparison). */
export function assertWorkspaceNoDeniedOverlap(
  safeWorkspace: string,
  deniedReadPaths: readonly string[],
): void {
  const wsCanonical = realpathNativeOrFallback(safeWorkspace);
  const wsAncestorInodes: DevIno[] = [];
  let cur = wsCanonical;
  for (;;) {
    const id = statDevInoOrNull(cur);
    if (id) wsAncestorInodes.push(id);
    const parent = resolve(cur, '..');
    if (parent === cur) break;
    cur = parent;
  }
  for (const deniedRaw of deniedReadPaths) {
    const { canonical: deniedReal, raw_normalized: deniedNorm } = resolveCanonicalPathForDeny(deniedRaw);
    let deniedNative = deniedReal;
    try {
      deniedNative = realpathNativeOrFallback(deniedReal);
    } catch {
      /* may not exist yet */
    }
    const deniedIno = statDevInoOrNull(deniedNative) ?? statDevInoOrNull(deniedReal);
    const inodeOverlap = deniedIno !== null && wsAncestorInodes.some((a) => sameDevIno(a, deniedIno));
    if (
      inodeOverlap ||
      isSameOrInsidePath(wsCanonical, deniedNative) ||
      isSameOrInsidePath(wsCanonical, deniedReal) ||
      isSameOrInsidePath(wsCanonical, deniedNorm)
    ) {
      throw new ProtocolError(
        'FORBIDDEN',
        `Reviewer workspace_dir "${wsCanonical}" overlaps denied_read_paths entry "${deniedNative}".`,
      );
    }
  }
}

/** Cross-platform executable resolver supporting explicit absolute paths, PATH lookup,
 * platform-specific Windows extensions (`.exe`, `.cmd`, `.bat`), and dialect fallback paths. */
export function resolveCrossOsExecutable(
  explicit: string | undefined,
  binaryNames: readonly string[],
  extraCandidates: readonly string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const winExts =
    process.platform === 'win32'
      ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM')
          .split(';')
          .map((e) => e.trim())
          .filter((e) => e.startsWith('.'))
      : [''];

  const expandCandidates = (raw: string): string[] => {
    if (process.platform !== 'win32') return [raw];
    const lower = raw.toLowerCase();
    if (winExts.some((ext) => lower.endsWith(ext.toLowerCase()))) return [raw];
    return [raw, ...winExts.map((ext) => `${raw}${ext}`)];
  };

  const candidates: string[] = [];
  if (explicit && explicit.trim()) {
    const trimmed = explicit.trim();
    if (trimmed.includes('\0') || trimmed.includes('\n') || trimmed.includes('\r')) {
      return null;
    }
    if (isAbsolute(trimmed)) {
      candidates.push(...expandCandidates(trimmed));
    } else {
      for (const dir of (env.PATH ?? '').split(delimiter)) {
        if (dir && isAbsolute(dir)) {
          candidates.push(...expandCandidates(join(dir, trimmed)));
        }
      }
    }
  } else {
    for (const dir of (env.PATH ?? '').split(delimiter)) {
      if (!dir || !isAbsolute(dir)) continue;
      for (const bin of binaryNames) {
        candidates.push(...expandCandidates(join(dir, bin)));
      }
    }
    for (const extra of extraCandidates) {
      if (extra && isAbsolute(extra)) {
        candidates.push(...expandCandidates(extra));
      }
    }
  }

  for (const candidate of candidates) {
    try {
      const resolved = realpathSync(candidate);
      const st = lstatSync(resolved);
      if (!st.isFile()) continue;
      if (process.platform !== 'win32') {
        accessSync(resolved, constants.X_OK);
      }
      return resolved;
    } catch {
      /* try next candidate */
    }
  }
  return null;
}

/** Cross-platform process-tree terminator (POSIX negative-PID process group + Windows `taskkill /T /F`). */
export async function terminateCrossOsProcessTree(pid: number | undefined): Promise<void> {
  if (!pid || !Number.isSafeInteger(pid) || pid <= 1) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        timeout: 5000,
        windowsHide: true,
      });
      return;
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* ignore ESRCH */
      }
      return;
    }
  }
  await terminateProcessTree(pid);
}

/** Prepare OS-appropriate isolation for a CLI reviewer:
 * - `toolless_first_party` (`claude`, `grok`, future tool-less dialects):
 *   - macOS: wraps with Seatbelt read-deny + read-only workspace overlay when available (preserving HTTPS model transport);
 *     fails closed if `denied_read_paths` is non-empty and Seatbelt is unavailable without explicit nested test override.
 *   - Linux / Windows: runs with strict host-verified context + zero-tool CLI flags + zero-tool stream audit +
 *     strict pre/post directory snapshot (`cross_os_toolless_strict_readonly`).
 * - `generic_sandboxed`:
 *   - macOS: strict Seatbelt read-only + deny-network sandbox (`prepareSandboxedSpawn`).
 *   - Non-macOS: fails closed unless `allow_unsandboxed_when_nested` is explicitly enabled. */
export function prepareCrossOsReviewerIsolation(input: {
  mode: CrossOsReviewerIsolationMode;
  workspace_dir: string;
  denied_read_paths: readonly string[];
  allow_unsandboxed_when_nested?: boolean;
  platform_override?: NodeJS.Platform;
}): CrossOsReviewerIsolationSession {
  const plat = input.platform_override ?? process.platform;
  const safeWs = realpathSync(input.workspace_dir);
  assertWorkspaceNoDeniedOverlap(safeWs, input.denied_read_paths);

  if (input.mode === 'toolless_first_party') {
    if (plat === 'darwin') {
      if (isMacSeatbeltAvailable()) {
        const overlay: ReadDenyOverlaySession = prepareReadDenyOverlaySession({
          workspace_dir: safeWs,
          denied_read_paths: input.denied_read_paths,
          allow_unsandboxed_when_nested: Boolean(input.allow_unsandboxed_when_nested),
        });
        return {
          platform: plat,
          sandbox_applied: overlay.sandbox_applied,
          mechanism: overlay.sandbox_applied
            ? 'macos_seatbelt_read_deny_overlay+toolless_strict'
            : 'unsandboxed_nested_test_override+toolless_strict',
          private_tmp_dir: null,
          wrap: (exe, argv) => overlay.wrap(exe, argv),
          cleanup: () => overlay.cleanup(),
        };
      }
      if (input.denied_read_paths.length > 0 && !input.allow_unsandboxed_when_nested) {
        throw new ProtocolError(
          'UNSUPPORTED_CAPABILITY',
          'macOS Seatbelt (/usr/bin/sandbox-exec) is unavailable to enforce denied_read_paths on this reviewer.',
        );
      }
      return {
        platform: plat,
        sandbox_applied: false,
        mechanism: input.allow_unsandboxed_when_nested
          ? 'unsandboxed_nested_test_override+toolless_strict'
          : 'toolless_cli_strict_no_tools',
        private_tmp_dir: null,
        wrap: (exe, argv) => ({ command: exe, argv: [...argv] }),
        cleanup: () => {},
      };
    }

    // Linux & Windows: tool-less first-party reviewers run with zero tools + host-verified packet + strict tree snapshot.
    return {
      platform: plat,
      sandbox_applied: false,
      mechanism: 'cross_os_toolless_strict_readonly',
      private_tmp_dir: null,
      wrap: (exe, argv) => ({ command: exe, argv: [...argv] }),
      cleanup: () => {},
    };
  }

  // `generic_sandboxed` mode: preserves strict Seatbelt read-only + deny-network semantics.
  if (plat === 'darwin' || input.allow_unsandboxed_when_nested) {
    let lastPlan: SandboxedSpawnPlan | null = null;
    const probePlan = prepareSandboxedSpawn({
      executable: '/usr/bin/true',
      argv: [],
      workspace_dir: safeWs,
      mode: 'readOnly',
      ...(input.denied_read_paths.length > 0 ? { denied_read_paths: input.denied_read_paths } : {}),
      allow_unsandboxed_when_nested: Boolean(input.allow_unsandboxed_when_nested),
    });
    const activePlans: SandboxedSpawnPlan[] = [probePlan];
    return {
      platform: plat,
      sandbox_applied: probePlan.sandbox_applied,
      mechanism: probePlan.sandbox_applied ? 'macos_seatbelt_readonly_no_network' : 'unsandboxed_nested_test_override',
      private_tmp_dir: probePlan.private_tmp_dir,
      wrap: (exe, argv) => {
        lastPlan = prepareSandboxedSpawn({
          executable: exe,
          argv,
          workspace_dir: safeWs,
          mode: 'readOnly',
          ...(input.denied_read_paths.length > 0 ? { denied_read_paths: input.denied_read_paths } : {}),
          allow_unsandboxed_when_nested: Boolean(input.allow_unsandboxed_when_nested),
        });
        activePlans.push(lastPlan);
        return { command: lastPlan.command, argv: lastPlan.argv };
      },
      cleanup: () => {
        for (const p of activePlans) {
          try {
            p.cleanup();
          } catch {
            /* ignore cleanup error */
          }
        }
      },
    };
  }

  throw new ProtocolError(
    'UNSUPPORTED_CAPABILITY',
    `Generic untrusted CLI reviewer requires OS sandbox isolation on ${plat}; use a verified toolless dialect or enable container isolation.`,
  );
}

/** Verify every path segment relative to `safeWorkspace` has zero symlinks, zero `..` traversal,
 * zero hardlinks (`nlink > 1`), and does not overlap any `deniedReadPaths` entry (by native path or physical dev/inode). */
function resolveSafeWorkspaceFile(
  safeWorkspace: string,
  relPath: string,
  deniedCanonical: readonly string[],
  deniedInodes: readonly DevIno[],
): string | null {
  if (!relPath || relPath.includes('\0') || relPath.includes('\n') || relPath.includes('\r')) return null;
  if (isAbsolute(relPath) || relPath.startsWith('~') || /^[A-Za-z]:/.test(relPath)) return null;
  const normalized = normalize(relPath).split('\\').join('/');
  const segments = normalized.split('/').filter((s) => s.length > 0 && s !== '.');
  if (segments.length === 0 || segments.some((s) => s === '..')) return null;

  let cur = safeWorkspace;
  for (const seg of segments) {
    cur = join(cur, seg);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      return null;
    }
    if (st.isSymbolicLink()) return null;
    if (deniedInodes.some((d) => d.dev === st.dev && d.ino === st.ino)) return null;
  }
  const finalReal = realpathNativeOrFallback(cur);
  if (!isSameOrInsidePath(finalReal, safeWorkspace) || finalReal === safeWorkspace) return null;
  const finalStat = lstatSync(finalReal);
  if (!finalStat.isFile()) return null;
  // Reject hardlinks (nlink > 1) so an in-workspace hardlink pointing to an external/denied file can never be inlined!
  if (finalStat.nlink > 1) return null;
  if (deniedInodes.some((d) => d.dev === finalStat.dev && d.ino === finalStat.ino)) return null;
  for (const denied of deniedCanonical) {
    if (isSameOrInsidePath(finalReal, denied)) return null;
  }
  return finalReal;
}

export interface HostVerifiedTruncatedFile {
  path: string;
  included_bytes: number;
  total_bytes: number;
}

export interface HostVerifiedContextResult {
  prompt: string;
  included_files: string[];
  deleted_files: string[];
  truncated_files: HostVerifiedTruncatedFile[];
  skipped_files: Array<{ path: string; reason: string }>;
  incomplete_coverage: boolean;
}

export { buildCompactUnifiedDiff } from '../../application/review-evidence.ts';

function validateSafeDeletedWorkspaceRelPath(
  safeWorkspace: string,
  relPath: string,
  deniedCanonical: readonly string[],
  deniedInodes: readonly DevIno[],
): boolean {
  if (!relPath || relPath.includes('\0') || isAbsolute(relPath)) return false;
  const segs = relPath.split(/[\\/]+/);
  if (segs.some((s) => s === '..')) return false;
  const candidate = resolve(safeWorkspace, relPath);
  if (!isSameOrInsidePath(candidate, safeWorkspace)) return false;
  for (const denied of deniedCanonical) {
    if (isSameOrInsidePath(candidate, denied)) return false;
  }
  try {
    lstatSync(candidate);
    return false;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return false;
  }
  if (deniedInodes.length > 0) {
    let cur = dirname(candidate);
    while (cur && isSameOrInsidePath(cur, safeWorkspace)) {
      const st = statDevInoOrNull(cur);
      if (st && deniedInodes.some((d) => d.dev === st.dev && d.ino === st.ino)) return false;
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return true;
}

/** Build a self-contained read-only review prompt for tool-less CLI reviewers (`claude`, `grok`, future dialects)
 * by safely inlining `changed_files` read directly by the host inside `safeWorkspace`, strictly refusing
 * symlinks, hardlinks (`nlink > 1`), escapes, `denied_read_paths` (including APFS case-variants via dev/inode),
 * binary blobs, and raw secret markers. Supports verified `deleted_files` and host-computed `file_diffs` for
 * large (>48 KiB) or deleted files while still failing closed on remaining partial coverage. */
export function buildHostVerifiedReviewContextPrompt(input: {
  base_prompt: string;
  workspace_dir: string;
  changed_files: readonly string[];
  deleted_files?: readonly string[];
  file_diffs?: Readonly<Record<string, string>>;
  denied_read_paths?: readonly string[];
  max_file_bytes?: number;
  max_total_bytes?: number;
}): HostVerifiedContextResult {
  const safeWs = realpathNativeOrFallback(input.workspace_dir);
  const maxFileBytes = Math.max(1024, input.max_file_bytes ?? 48 * 1024);
  const maxTotalBytes = Math.max(maxFileBytes, input.max_total_bytes ?? 256 * 1024);
  const deniedCanonical: string[] = [];
  const deniedInodes: DevIno[] = [];
  for (const p of input.denied_read_paths ?? []) {
    const resolved = resolveCanonicalPathForDeny(p);
    let nativePath = resolved.canonical;
    try {
      nativePath = realpathNativeOrFallback(resolved.canonical);
    } catch {
      /* may not exist yet */
    }
    deniedCanonical.push(nativePath);
    if (resolved.canonical !== nativePath) deniedCanonical.push(resolved.canonical);
    if (resolved.raw_normalized !== nativePath && resolved.raw_normalized !== resolved.canonical) {
      deniedCanonical.push(resolved.raw_normalized);
    }
    const ino = statDevInoOrNull(nativePath) ?? statDevInoOrNull(resolved.canonical);
    if (ino) deniedInodes.push(ino);
  }

  const deletedSet = new Set(
    (input.deleted_files ?? []).filter((f): f is string => typeof f === 'string' && f.trim().length > 0),
  );
  const uniqueFiles = [
    ...new Set(
      input.changed_files.filter(
        (f) => typeof f === 'string' && f.trim().length > 0 && !deletedSet.has(f),
      ),
    ),
  ];
  const uniqueDeleted = [...deletedSet];
  if (uniqueFiles.length === 0 && uniqueDeleted.length === 0) {
    return {
      prompt: input.base_prompt,
      included_files: [],
      deleted_files: [],
      truncated_files: [],
      skipped_files: [],
      incomplete_coverage: false,
    };
  }

  const included: string[] = [];
  const verifiedDeleted: string[] = [];
  const truncatedFiles: HostVerifiedTruncatedFile[] = [];
  const skipped: Array<{ path: string; reason: string }> = [];
  const sections: string[] = [];
  let usedBytes = 0;

  for (const rel of uniqueFiles) {
    if (usedBytes >= maxTotalBytes) {
      skipped.push({ path: rel, reason: 'total_budget_exceeded' });
      continue;
    }
    const resolved = resolveSafeWorkspaceFile(safeWs, rel, deniedCanonical, deniedInodes);
    if (!resolved) {
      skipped.push({ path: rel, reason: 'unsafe_or_missing_file' });
      continue;
    }
    let rawBuf: Buffer;
    try {
      rawBuf = readFileSync(resolved);
    } catch {
      skipped.push({ path: rel, reason: 'unreadable' });
      continue;
    }
    const decodedText = decodeStrictUtf8TextOrNull(rawBuf);
    if (decodedText === null) {
      skipped.push({ path: rel, reason: 'binary_file' });
      continue;
    }

    const remaining = Math.min(maxFileBytes, maxTotalBytes - usedBytes);
    const exceedsBudget = rawBuf.length > remaining;
    if (exceedsBudget) {
      const rawDiff = input.file_diffs?.[rel];
      if (typeof rawDiff === 'string' && rawDiff.length > 0) {
        const diffBuf = Buffer.from(rawDiff, 'utf8');
        if (diffBuf.length <= remaining) {
          const safeDiff = redactReviewContextText(rawDiff);
          usedBytes += diffBuf.length;
          included.push(rel);
          sections.push(
            `### FILE DIFF (complete patch for ${rawBuf.length}-byte file): ${rel}\n` +
              '```diff\n' +
              safeDiff +
              (safeDiff.endsWith('\n') ? '' : '\n') +
              '```',
          );
          continue;
        }
      }
    }

    const sliceBuf = exceedsBudget ? rawBuf.subarray(0, remaining) : rawBuf;
    const text = redactReviewContextText(exceedsBudget ? sliceBuf.toString('utf8') : decodedText);
    usedBytes += sliceBuf.length;
    if (exceedsBudget) {
      truncatedFiles.push({
        path: rel,
        included_bytes: sliceBuf.length,
        total_bytes: rawBuf.length,
      });
    } else {
      included.push(rel);
    }
    sections.push(
      `### FILE: ${rel}${exceedsBudget ? ` (truncated to ${sliceBuf.length}/${rawBuf.length} bytes)` : ''}\n` +
        '```\n' +
        text +
        (text.endsWith('\n') ? '' : '\n') +
        '```',
    );
  }

  for (const rel of uniqueDeleted) {
    if (!validateSafeDeletedWorkspaceRelPath(safeWs, rel, deniedCanonical, deniedInodes)) {
      skipped.push({ path: rel, reason: 'unsafe_or_missing_file' });
      continue;
    }
    const rawDiff = input.file_diffs?.[rel];
    if (typeof rawDiff === 'string' && rawDiff.length > 0) {
      const remaining = Math.min(maxFileBytes, maxTotalBytes - usedBytes);
      const diffBuf = Buffer.from(rawDiff, 'utf8');
      if (remaining <= 0) {
        skipped.push({ path: rel, reason: 'total_budget_exceeded' });
        continue;
      }
      if (diffBuf.length > remaining) {
        truncatedFiles.push({
          path: rel,
          included_bytes: remaining,
          total_bytes: diffBuf.length,
        });
        const safeSlice = redactReviewContextText(diffBuf.subarray(0, remaining).toString('utf8'));
        usedBytes += remaining;
        sections.push(
          `### DELETED FILE DIFF (truncated to ${remaining}/${diffBuf.length} bytes): ${rel}\n` +
            '```diff\n' +
            safeSlice +
            (safeSlice.endsWith('\n') ? '' : '\n') +
            '```',
        );
        continue;
      }
      const safeDiff = redactReviewContextText(rawDiff);
      usedBytes += diffBuf.length;
      verifiedDeleted.push(rel);
      sections.push(
        `### DELETED FILE (verified absent in candidate workspace): ${rel}\n` +
          '```diff\n' +
          safeDiff +
          (safeDiff.endsWith('\n') ? '' : '\n') +
          '```',
      );
    } else {
      // P1-3: Fail closed when a deleted file's pre-deletion diff is unavailable (e.g. >2 MiB, binary, or no base workspace).
      // Note: empty 0-byte deleted text files DO produce a non-empty `@@ -1,0 +0,0 @@` diff and pass cleanly above.
      skipped.push({ path: rel, reason: 'deleted_file_diff_unavailable' });
    }
  }

  const incompleteCoverage = truncatedFiles.length > 0 || skipped.length > 0;
  if (sections.length === 0) {
    return {
      prompt: input.base_prompt,
      included_files: [],
      deleted_files: verifiedDeleted,
      truncated_files: truncatedFiles,
      skipped_files: skipped,
      incomplete_coverage: incompleteCoverage,
    };
  }

  const prompt = [
    input.base_prompt.trimEnd(),
    '',
    '--- HOST-VERIFIED READ-ONLY CHANGED FILES SNAPSHOT ---',
    'The following file contents were verified and attached directly by Milestone Flow. Do not attempt tool calls.',
    ...sections,
    ...(truncatedFiles.length > 0
      ? [`Truncated files: ${truncatedFiles.map((t) => `${t.path} (${t.included_bytes}/${t.total_bytes} bytes)`).join(', ')}`]
      : []),
    ...(skipped.length > 0
      ? [`Skipped files: ${skipped.map((s) => `${s.path} (${s.reason})`).join(', ')}`]
      : []),
    '--- END CHANGED FILES SNAPSHOT ---',
  ].join('\n');

  return {
    prompt,
    included_files: included,
    deleted_files: verifiedDeleted,
    truncated_files: truncatedFiles,
    skipped_files: skipped,
    incomplete_coverage: incompleteCoverage,
  };
}
