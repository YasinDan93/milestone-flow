// Path trust, forbidden-root containment, host ID validation, and zero-leak audit logging.
// Realpath + path-segment comparisons only. Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";

export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function isNonEmptyAbsolutePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !hasControlChar(value) &&
    isAbsolute(value)
  );
}

export function isValidHostId(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) {
    return false;
  }
  if (value.trim() !== value || hasControlChar(value)) {
    return false;
  }
  if (value === "." || value === "..") {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (ch === "/" || ch === "\\" || ch === " " || ch === "\t") {
      return false;
    }
  }
  return true;
}

export function isValidPrincipal(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    value.trim() === value &&
    !hasControlChar(value)
  );
}

const MAX_POSIX_SYMLINK_HOPS = 40;
const MAX_POSIX_PATH_STEPS = 4096;

function makePosixErrnoError(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function splitPosixSegmentsPreserveDotDot(rawPath: string): {
  readonly segments: string[];
  readonly hadTrailingSlash: boolean;
} {
  const hadTrailingSlash = rawPath.length > 1 && rawPath.endsWith("/");
  const parts = rawPath.split("/");
  const segments: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i]!;
    if (seg.length === 0) continue;
    segments.push(seg);
  }
  return { segments, hadTrailingSlash };
}

function sameFileIdentity(
  a: { readonly dev: bigint; readonly ino: bigint },
  b: { readonly dev: bigint; readonly ino: bigint },
): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function statIdentityOrNull(p: string): { readonly dev: bigint; readonly ino: bigint } | null {
  try {
    const st = statSync(p, { bigint: true });
    return { dev: st.dev, ino: st.ino };
  } catch {
    return null;
  }
}

function tryVerifyPosixCwdCandidate(
  candidate: string,
  dotSt: { readonly dev: bigint; readonly ino: bigint },
): string | null {
  if (!candidate.startsWith("/") || candidate.includes("\0")) {
    return null;
  }
  try {
    const resolved = resolveExistingPathPosixOrder(candidate);
    const st = statSync(resolved, { bigint: true });
    if (st.isDirectory() && sameFileIdentity(st, dotSt)) {
      return resolved;
    }
  } catch {
    // Candidate does not resolve to the physical current working directory.
  }
  return null;
}

function collectAncestorCandidates(rawPath: string | undefined): readonly string[] {
  if (typeof rawPath !== "string" || !rawPath.startsWith("/") || rawPath.includes("\0")) {
    return [];
  }
  const out: string[] = [];
  let cur = rawPath;
  for (let i = 0; i < MAX_POSIX_PATH_STEPS; i += 1) {
    out.push(cur);
    const parent = dirname(cur);
    if (parent === cur) {
      break;
    }
    cur = parent;
  }
  return out;
}

function walkPosixPhysicalCwdFromDot(
  dotSt: { readonly dev: bigint; readonly ino: bigint },
  hintPaths: readonly (string | undefined)[],
): string | null {
  let rootSt: { readonly dev: bigint; readonly ino: bigint };
  try {
    rootSt = statSync("/", { bigint: true });
  } catch {
    return null;
  }
  if (sameFileIdentity(dotSt, rootSt)) {
    return "/";
  }
  const hintAncestors: string[] = [];
  const seenHints = new Set<string>();
  for (let i = 0; i < hintPaths.length; i += 1) {
    const ancestors = collectAncestorCandidates(hintPaths[i]);
    for (let j = 0; j < ancestors.length; j += 1) {
      const cand = ancestors[j]!;
      if (!seenHints.has(cand)) {
        seenHints.add(cand);
        hintAncestors.push(cand);
      }
    }
  }
  const segments: string[] = [];
  let relCur = ".";
  let curSt = dotSt;
  for (let depth = 0; depth < MAX_POSIX_PATH_STEPS; depth += 1) {
    if (segments.length > 0) {
      for (let i = 0; i < hintAncestors.length; i += 1) {
        const base = tryVerifyPosixCwdCandidate(hintAncestors[i]!, curSt);
        if (base !== null) {
          const built = base === "/" ? `/${segments.join("/")}` : `${base}/${segments.join("/")}`;
          const verified = tryVerifyPosixCwdCandidate(built, dotSt);
          if (verified !== null) {
            return verified;
          }
        }
      }
    }
    if (sameFileIdentity(curSt, rootSt)) {
      const built = `/${segments.join("/")}`;
      return tryVerifyPosixCwdCandidate(built, dotSt);
    }
    const relParent = relCur === "." ? ".." : `${relCur}/..`;
    let parentSt: { readonly dev: bigint; readonly ino: bigint };
    try {
      parentSt = statSync(relParent, { bigint: true });
    } catch {
      return null;
    }
    if (sameFileIdentity(parentSt, curSt)) {
      const built = segments.length === 0 ? "/" : `/${segments.join("/")}`;
      return tryVerifyPosixCwdCandidate(built, dotSt);
    }
    let matchedName: string | null = null;
    try {
      const entries = readdirSync(relParent);
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]!;
        if (entry === "." || entry === "..") continue;
        const entryPath = `${relParent}/${entry}`;
        try {
          const eSt = lstatSync(entryPath, { bigint: true });
          if (eSt.isDirectory() && sameFileIdentity(eSt, curSt)) {
            matchedName = entry;
            break;
          }
        } catch {
          // Ignore unreadable sibling entry.
        }
      }
    } catch {
      return null;
    }
    if (matchedName === null) {
      return null;
    }
    segments.unshift(matchedName);
    relCur = relParent;
    curSt = parentSt;
  }
  return null;
}

/** Resolve and physically verify the current working directory against OS kernel `statSync(".")`
 * `(dev, ino)`. Guards against runtimes (e.g. Bun on POSIX) whose `process.cwd()` strips trailing
 * literal `\` characters and could otherwise anchor relative paths to a sibling directory.
 * Fails closed (`EACCES`) if the physical working directory cannot be proven. */
export function resolveVerifiedWorkingDirectory(): string {
  if (process.platform === "win32") {
    const nativeRp = realpathSync.native ?? realpathSync;
    return nativeRp(process.cwd());
  }
  const dotSt = statSync(".", { bigint: true });
  if (!dotSt.isDirectory()) {
    throw makePosixErrnoError("ENOTDIR", "Current working directory is not a directory");
  }

  const rawCwd = process.cwd();
  const fromCwd = tryVerifyPosixCwdCandidate(rawCwd, dotSt);
  if (fromCwd !== null) {
    return fromCwd;
  }

  const envPwd = process.env.PWD;
  if (typeof envPwd === "string" && envPwd.startsWith("/")) {
    const fromPwd = tryVerifyPosixCwdCandidate(envPwd, dotSt);
    if (fromPwd !== null) {
      return fromPwd;
    }
  }

  if (rawCwd.startsWith("/") && rawCwd.length > 1) {
    let probe = rawCwd;
    for (let k = 0; k < 8; k += 1) {
      probe = `${probe}\\`;
      const recovered = tryVerifyPosixCwdCandidate(probe, dotSt);
      if (recovered !== null) {
        return recovered;
      }
    }
  }

  const walked = walkPosixPhysicalCwdFromDot(dotSt, [rawCwd, envPwd]);
  if (walked !== null) {
    return walked;
  }

  throw makePosixErrnoError("EACCES", "Unable to verify physical working directory identity");
}

function canonicalizeSymlinkFreePosixPath(cleanAbsPath: string): string {
  const nativeRp = realpathSync.native ?? realpathSync;
  try {
    const rp = nativeRp(cleanAbsPath);
    if (!cleanAbsPath.includes("\\")) {
      return rp;
    }
    const a = lstatSync(cleanAbsPath, { bigint: true });
    const b = lstatSync(rp, { bigint: true });
    if (a.dev === b.dev && a.ino === b.ino) {
      return rp;
    }
  } catch (err) {
    if (!cleanAbsPath.includes("\\")) {
      throw err;
    }
  }

  // Symlink-free, `..`-free POSIX path containing literal `\`: guard against runtimes
  // (e.g. Bun on darwin/linux) whose `realpathSync` misinterprets `\` as a separator.
  // Resolve the longest backslash-free prefix in one native call (avoiding sandboxed
  // intermediate system dirs like `/private/var`), then canonicalize from the first
  // backslash segment onward via `readdirSync`, failing closed on EACCES/mismatch.
  const targetSt = lstatSync(cleanAbsPath, { bigint: true });
  const segs = splitPosixSegmentsPreserveDotDot(cleanAbsPath).segments;
  let firstBsIdx = -1;
  for (let i = 0; i < segs.length; i += 1) {
    if (segs[i]!.includes("\\")) {
      firstBsIdx = i;
      break;
    }
  }
  if (firstBsIdx === -1) {
    return nativeRp(cleanAbsPath);
  }
  let prefix = "/";
  if (firstBsIdx > 0) {
    const cleanPrefix = `/${segs.slice(0, firstBsIdx).join("/")}`;
    prefix = nativeRp(cleanPrefix);
  }
  for (let i = firstBsIdx; i < segs.length; i += 1) {
    const seg = segs[i]!;
    const cand = prefix === "/" ? `/${seg}` : `${prefix}/${seg}`;
    const candSt = lstatSync(cand, { bigint: true });
    const entries = readdirSync(prefix);
    let exactSeg: string | null = null;
    if (entries.includes(seg)) {
      exactSeg = seg;
    } else {
      for (let j = 0; j < entries.length; j += 1) {
        const entry = entries[j]!;
        const entryPath = prefix === "/" ? `/${entry}` : `${prefix}/${entry}`;
        try {
          const eSt = lstatSync(entryPath, { bigint: true });
          if (eSt.dev === candSt.dev && eSt.ino === candSt.ino) {
            exactSeg = entry;
            break;
          }
        } catch {
          // Skip unreadable sibling entry.
        }
      }
    }
    if (exactSeg === null) {
      throw makePosixErrnoError("EACCES", "Unable to canonicalize path segment");
    }
    prefix = prefix === "/" ? `/${exactSeg}` : `${prefix}/${exactSeg}`;
  }
  const finalSt = lstatSync(prefix, { bigint: true });
  if (finalSt.dev !== targetSt.dev || finalSt.ino !== targetSt.ino) {
    throw makePosixErrnoError("ENOENT", "Canonicalized path identity mismatch");
  }
  return prefix;
}

/** Resolve an existing path following exact OS kernel left-to-right POSIX symlink expansion
 * before processing `..` components. Avoids lexical `..` folding in Node JS `realpathSync`
 * AND Bun's `realpathSync` / `realpathSync.native`. Preserves on-disk canonical casing on
 * case-insensitive volumes (APFS/HFS+) and preserves OS errno codes (`ENOENT`, `ENOTDIR`, `ELOOP`). */
export function resolveExistingPathPosixOrder(rawPath: string): string {
  if (typeof rawPath !== "string" || rawPath.length === 0 || rawPath.includes("\0")) {
    throw makePosixErrnoError("ENOENT", "Invalid empty or NUL path");
  }
  if (process.platform === "win32") {
    const nativeRp = realpathSync.native ?? realpathSync;
    return nativeRp(rawPath);
  }

  let cur: string;
  if (rawPath.startsWith("/")) {
    cur = "/";
  } else {
    cur = resolveVerifiedWorkingDirectory();
  }

  const parsed = splitPosixSegmentsPreserveDotDot(rawPath);
  let queue: string[] = parsed.hadTrailingSlash
    ? [...parsed.segments, "."]
    : [...parsed.segments];
  let symlinkHops = 0;
  let steps = 0;

  while (queue.length > 0) {
    steps += 1;
    if (steps > MAX_POSIX_PATH_STEPS) {
      throw makePosixErrnoError("ELOOP", "Too many path resolution steps");
    }
    const seg = queue.shift()!;
    if (seg === ".") {
      const dotTarget = cur === "/" ? "/." : `${cur}/.`;
      const st = lstatSync(dotTarget);
      if (!st.isDirectory()) {
        throw makePosixErrnoError("ENOTDIR", "Not a directory");
      }
      continue;
    }
    if (seg === "..") {
      const dotTarget = cur === "/" ? "/." : `${cur}/.`;
      const st = lstatSync(dotTarget);
      if (!st.isDirectory()) {
        throw makePosixErrnoError("ENOTDIR", "Not a directory");
      }
      if (cur !== "/") {
        cur = dirname(cur);
      }
      continue;
    }
    const next = cur === "/" ? `/${seg}` : `${cur}/${seg}`;
    const st = lstatSync(next);
    if (st.isSymbolicLink()) {
      symlinkHops += 1;
      if (symlinkHops > MAX_POSIX_SYMLINK_HOPS) {
        throw makePosixErrnoError("ELOOP", "Too many levels of symbolic links");
      }
      const linkTarget = readlinkSync(next);
      if (linkTarget.length === 0) {
        throw makePosixErrnoError("ENOENT", "Empty symbolic link target");
      }
      const linkParsed = splitPosixSegmentsPreserveDotDot(linkTarget);
      const prepend = linkParsed.hadTrailingSlash
        ? [...linkParsed.segments, "."]
        : linkParsed.segments;
      if (linkTarget.startsWith("/")) {
        cur = "/";
      }
      queue = prepend.concat(queue);
      continue;
    }
    cur = next;
  }

  return canonicalizeSymlinkFreePosixPath(cur);
}

export function canonicalizeExistingOrParent(rawPath: string, depth = 0): string | null {
  if (depth > 20 || !isNonEmptyAbsolutePath(rawPath) || rawPath.includes("\0")) {
    return null;
  }
  if (process.platform === "win32") {
    const resolved = resolve(rawPath);
    const nativeRp = realpathSync.native ?? realpathSync;
    if (existsSync(resolved)) {
      try {
        return nativeRp(resolved);
      } catch {
        return null;
      }
    }
    const missingTail: string[] = [];
    let cursor = resolved;
    while (true) {
      if (existsSync(cursor)) {
        try {
          const realBase = nativeRp(cursor);
          return missingTail.length > 0 ? join(realBase, ...missingTail) : realBase;
        } catch {
          return null;
        }
      }
      try {
        const st = lstatSync(cursor);
        if (st.isSymbolicLink()) {
          const linkTarget = readlinkSync(cursor);
          const expanded = resolve(dirname(cursor), linkTarget);
          const nextPath = missingTail.length > 0 ? join(expanded, ...missingTail) : expanded;
          return canonicalizeExistingOrParent(nextPath, depth + 1);
        }
      } catch {
        // Entry does not exist; walk up to parent.
      }
      const parent = dirname(cursor);
      if (parent === cursor) {
        return resolved;
      }
      missingTail.unshift(basename(cursor));
      cursor = parent;
    }
  }

  const parsed = splitPosixSegmentsPreserveDotDot(rawPath);
  let cur = "/";
  let queue: string[] = parsed.hadTrailingSlash
    ? [...parsed.segments, "."]
    : [...parsed.segments];
  let symlinkHops = 0;
  let steps = 0;

  while (queue.length > 0) {
    steps += 1;
    if (steps > MAX_POSIX_PATH_STEPS) {
      return null;
    }
    const seg = queue.shift()!;
    if (seg === ".") {
      try {
        const dotTarget = cur === "/" ? "/." : `${cur}/.`;
        if (!lstatSync(dotTarget).isDirectory()) return null;
      } catch {
        return null;
      }
      continue;
    }
    if (seg === "..") {
      try {
        const dotTarget = cur === "/" ? "/." : `${cur}/.`;
        if (!lstatSync(dotTarget).isDirectory()) return null;
      } catch {
        return null;
      }
      if (cur !== "/") {
        cur = dirname(cur);
      }
      continue;
    }
    const next = cur === "/" ? `/${seg}` : `${cur}/${seg}`;
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(next);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") {
        return null;
      }
      // First missing segment encountered: remaining tail MUST NOT contain `..`.
      const tail: string[] = [seg];
      for (let i = 0; i < queue.length; i += 1) {
        const rem = queue[i]!;
        if (rem === "..") {
          return null;
        }
        if (rem === ".") {
          continue;
        }
        tail.push(rem);
      }
      try {
        const realBase = canonicalizeSymlinkFreePosixPath(cur);
        return join(realBase, ...tail);
      } catch {
        return null;
      }
    }
    if (st.isSymbolicLink()) {
      symlinkHops += 1;
      if (symlinkHops > MAX_POSIX_SYMLINK_HOPS) {
        return null;
      }
      let linkTarget: string;
      try {
        linkTarget = readlinkSync(next);
      } catch {
        return null;
      }
      if (linkTarget.length === 0) {
        return null;
      }
      const linkParsed = splitPosixSegmentsPreserveDotDot(linkTarget);
      const prepend = linkParsed.hadTrailingSlash
        ? [...linkParsed.segments, "."]
        : linkParsed.segments;
      if (linkTarget.startsWith("/")) {
        cur = "/";
      }
      queue = prepend.concat(queue);
      continue;
    }
    cur = next;
  }

  try {
    return canonicalizeSymlinkFreePosixPath(cur);
  } catch {
    return null;
  }
}

export function isEqualOrWithin(realTarget: string, realRoot: string): boolean {
  const rel = relative(realRoot, realTarget);
  if (rel === "") {
    return true;
  }
  if (isAbsolute(rel)) {
    return false;
  }
  const firstSegment = rel.split(sep)[0];
  return firstSegment !== "..";
}

export function isStrictlyWithin(realTarget: string, realRoot: string): boolean {
  const rel = relative(realRoot, realTarget);
  if (rel === "" || isAbsolute(rel)) {
    return false;
  }
  const firstSegment = rel.split(sep)[0];
  return firstSegment !== "..";
}

export function normalizeForbiddenRoots(roots: readonly string[]): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < roots.length; i += 1) {
    const raw = roots[i]!;
    if (!isNonEmptyAbsolutePath(raw)) {
      continue;
    }
    const canonical = canonicalizeExistingOrParent(raw);
    const entry = canonical !== null ? canonical : statIdentityOrNull(raw) !== null ? raw : null;
    if (entry !== null && !seen.has(entry)) {
      seen.add(entry);
      out.push(entry);
    }
  }
  return out;
}

export function defaultForbiddenRoots(
  env?: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  const effectiveEnv = env !== undefined ? env : process.env;
  const candidates: string[] = ["/tmp"];
  const envTmp = effectiveEnv.TMPDIR;
  if (isNonEmptyAbsolutePath(envTmp)) {
    candidates.push(envTmp);
  }
  const osTmp = tmpdir();
  if (isNonEmptyAbsolutePath(osTmp)) {
    candidates.push(osTmp);
  }
  return normalizeForbiddenRoots(candidates);
}

export function isEqualOrWithinPhysical(targetPath: string, rootPath: string): boolean {
  const rootId = statIdentityOrNull(rootPath);
  if (rootId === null) {
    return false;
  }
  let cursor = targetPath;
  for (let depth = 0; depth < MAX_POSIX_PATH_STEPS; depth += 1) {
    const curId = statIdentityOrNull(cursor);
    if (curId !== null && curId.dev === rootId.dev && curId.ino === rootId.ino) {
      return true;
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
  return false;
}

export function isPathInAnyRoot(realTarget: string, realRoots: readonly string[]): boolean {
  for (let i = 0; i < realRoots.length; i += 1) {
    const root = realRoots[i]!;
    if (isEqualOrWithin(realTarget, root) || isEqualOrWithinPhysical(realTarget, root)) {
      return true;
    }
  }
  return false;
}

export function splitParentAnchoredPath(
  rawPath: string,
  platform: string = process.platform,
): { readonly parent: string; readonly name: string } | null {
  if (typeof rawPath !== "string" || rawPath.length === 0 || hasControlChar(rawPath)) {
    return null;
  }
  const mod = platform === "win32" ? win32 : posix;
  if (!mod.isAbsolute(rawPath)) {
    return null;
  }
  const parent = mod.dirname(rawPath);
  const name = mod.basename(rawPath);
  if (name.length === 0 || name === "." || name === "..") {
    return null;
  }
  return { parent, name };
}

export function resolveParentAnchoredPath(rawPath: string): string | null {
  if (!isNonEmptyAbsolutePath(rawPath) || rawPath.includes("\0")) {
    return null;
  }
  const split = splitParentAnchoredPath(rawPath, process.platform);
  if (split === null) {
    return null;
  }
  try {
    const realParent = resolveExistingPathPosixOrder(split.parent);
    if (!statSync(realParent).isDirectory()) {
      return null;
    }
    return join(realParent, split.name);
  } catch {
    return null;
  }
}

export type InspectNonSymlinkDirResult =
  | { readonly status: "directory"; readonly realPath: string }
  | { readonly status: "missing"; readonly canonicalPath: string }
  | { readonly status: "symlink"; readonly anchoredPath: string }
  | { readonly status: "invalid" };

type InspectDirStep =
  | { readonly kind: "seg"; readonly value: string }
  | { readonly kind: "end_symlink"; readonly anchoredSymlink: string };

function fileIdentityKeyOrPath(p: string): string {
  try {
    const st = lstatSync(p, { bigint: true });
    return `${st.dev}/${st.ino}`;
  } catch {
    return p;
  }
}

/** Inspect a directory path in exact POSIX left-to-right order while preserving per-segment
 * symlink provenance across `..` traversal. Rejects leaf symlinks (including trailing `/`,
 * `/.`, and `<link>/<subdir>/..` returning to a symlink target) and existing non-directories,
 * while preserving valid equivalent normal directory forms such as `<real-dir>/.` and
 * `<real-dir>/<existing-sub>/..`. */
export function inspectNonSymlinkDirPath(rawPath: string): InspectNonSymlinkDirResult {
  if (!isNonEmptyAbsolutePath(rawPath) || rawPath.includes("\0")) {
    return { status: "invalid" };
  }
  if (process.platform === "win32") {
    const winParsed = win32.parse(rawPath);
    const root = winParsed.root;
    if (!root) {
      return { status: "invalid" };
    }
    const rest = rawPath.slice(root.length);
    const rawParts = rest.split("\\").flatMap((part) => part.split("/"));
    const initSegs: string[] = [];
    for (let i = 0; i < rawParts.length; i += 1) {
      const part = rawParts[i]!;
      if (part.length > 0) initSegs.push(part);
    }
    let cur = root;
    const activeSymlinkOrigins = new Map<string, { readonly origin: string; readonly depth: number }>();
    let queue: InspectDirStep[] = initSegs.map((value) => ({ kind: "seg", value }));
    let symlinkHops = 0;
    let symlinkExpansionDepth = 0;
    let steps = 0;

    while (queue.length > 0) {
      steps += 1;
      if (steps > MAX_POSIX_PATH_STEPS) {
        return { status: "invalid" };
      }
      const step = queue.shift()!;
      if (step.kind === "end_symlink") {
        symlinkExpansionDepth -= 1;
        const idKey = fileIdentityKeyOrPath(cur);
        const prev = activeSymlinkOrigins.get(idKey);
        if (prev === undefined || prev.depth >= symlinkExpansionDepth) {
          activeSymlinkOrigins.set(idKey, { origin: step.anchoredSymlink, depth: symlinkExpansionDepth });
        }
        continue;
      }
      const seg = step.value;
      if (seg === ".") {
        try {
          if (!statSync(cur).isDirectory()) return { status: "invalid" };
        } catch {
          return { status: "invalid" };
        }
        continue;
      }
      if (seg === "..") {
        try {
          if (!statSync(cur).isDirectory()) return { status: "invalid" };
        } catch {
          return { status: "invalid" };
        }
        const idKey = fileIdentityKeyOrPath(cur);
        const prev = activeSymlinkOrigins.get(idKey);
        if (prev !== undefined && prev.depth >= symlinkExpansionDepth) {
          activeSymlinkOrigins.delete(idKey);
        }
        const parent = win32.dirname(cur);
        cur = parent;
        continue;
      }
      const next = win32.join(cur, seg);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(next);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code !== "ENOENT") {
          return { status: "invalid" };
        }
        let outermostEndIdx = -1;
        for (let i = 0; i < queue.length; i += 1) {
          if (queue[i]!.kind === "end_symlink") outermostEndIdx = i;
        }
        if (outermostEndIdx !== -1) {
          for (let i = outermostEndIdx + 1; i < queue.length; i += 1) {
            const rem = queue[i]!;
            if (rem.kind === "seg" && rem.value !== ".") {
              return { status: "invalid" };
            }
          }
          const endStep = queue[outermostEndIdx] as { readonly kind: "end_symlink"; readonly anchoredSymlink: string };
          return { status: "symlink", anchoredPath: endStep.anchoredSymlink };
        }
        const tail: string[] = [seg];
        for (let i = 0; i < queue.length; i += 1) {
          const rem = queue[i]!;
          if (rem.kind !== "seg") continue;
          if (rem.value === "..") return { status: "invalid" };
          if (rem.value === ".") continue;
          tail.push(rem.value);
        }
        try {
          const realBase = resolveExistingPathPosixOrder(cur);
          return { status: "missing", canonicalPath: win32.join(realBase, ...tail) };
        } catch {
          return { status: "invalid" };
        }
      }
      if (st.isSymbolicLink()) {
        symlinkHops += 1;
        if (symlinkHops > MAX_POSIX_SYMLINK_HOPS) {
          return { status: "invalid" };
        }
        let linkTarget: string;
        try {
          linkTarget = readlinkSync(next);
        } catch {
          return { status: "invalid" };
        }
        if (linkTarget.length === 0 || linkTarget.includes("\0")) {
          return { status: "invalid" };
        }
        let anchoredSymlink: string;
        try {
          anchoredSymlink = win32.join(resolveExistingPathPosixOrder(cur), seg);
        } catch {
          return { status: "invalid" };
        }
        const linkWinParsed = win32.isAbsolute(linkTarget) ? win32.parse(linkTarget) : null;
        const linkRest = linkWinParsed ? linkTarget.slice(linkWinParsed.root.length) : linkTarget;
        const linkSegs = linkRest
          .split("\\")
          .flatMap((part) => part.split("/"))
          .filter((part) => part.length > 0);
        const prepend: InspectDirStep[] = linkSegs.map((value) => ({ kind: "seg", value }));
        prepend.push({ kind: "end_symlink", anchoredSymlink });
        if (linkWinParsed && linkWinParsed.root) {
          cur = linkWinParsed.root;
        }
        symlinkExpansionDepth += 1;
        queue = prepend.concat(queue);
        continue;
      }
      const nextKey = fileIdentityKeyOrPath(next);
      const prevNext = activeSymlinkOrigins.get(nextKey);
      if (prevNext !== undefined && prevNext.depth >= symlinkExpansionDepth) {
        activeSymlinkOrigins.delete(nextKey);
      }
      cur = next;
    }

    const symOrigin = activeSymlinkOrigins.get(fileIdentityKeyOrPath(cur));
    if (symOrigin !== undefined) {
      return { status: "symlink", anchoredPath: symOrigin.origin };
    }
    try {
      const finalSt = lstatSync(cur);
      if (finalSt.isSymbolicLink() || !finalSt.isDirectory()) {
        return { status: "invalid" };
      }
      return { status: "directory", realPath: resolveExistingPathPosixOrder(cur) };
    } catch {
      return { status: "invalid" };
    }
  }

  const parsed = splitPosixSegmentsPreserveDotDot(rawPath);
  let cur = "/";
  const activeSymlinkOrigins = new Map<string, { readonly origin: string; readonly depth: number }>();
  let queue: InspectDirStep[] = parsed.segments.map((value) => ({ kind: "seg", value }));
  if (parsed.hadTrailingSlash) {
    queue.push({ kind: "seg", value: "." });
  }
  let symlinkHops = 0;
  let symlinkExpansionDepth = 0;
  let steps = 0;

  while (queue.length > 0) {
    steps += 1;
    if (steps > MAX_POSIX_PATH_STEPS) {
      return { status: "invalid" };
    }
    const step = queue.shift()!;
    if (step.kind === "end_symlink") {
      // Mark the exact resolved destination directory as having been entered through
      // `step.anchoredSymlink` at `symlinkExpansionDepth`, preserving shallower outer provenance.
      symlinkExpansionDepth -= 1;
      const idKey = fileIdentityKeyOrPath(cur);
      const prev = activeSymlinkOrigins.get(idKey);
      if (prev === undefined || prev.depth >= symlinkExpansionDepth) {
        activeSymlinkOrigins.set(idKey, { origin: step.anchoredSymlink, depth: symlinkExpansionDepth });
      }
      continue;
    }
    const seg = step.value;
    if (seg === ".") {
      try {
        const dotTarget = cur === "/" ? "/." : `${cur}/.`;
        if (!lstatSync(dotTarget).isDirectory()) {
          return { status: "invalid" };
        }
      } catch {
        return { status: "invalid" };
      }
      continue;
    }
    if (seg === "..") {
      try {
        const dotTarget = cur === "/" ? "/." : `${cur}/.`;
        if (!lstatSync(dotTarget).isDirectory()) {
          return { status: "invalid" };
        }
      } catch {
        return { status: "invalid" };
      }
      // Ascending out of `cur` via `..` clears symlink provenance acquired at the current or deeper
      // expansion depth (so internal bridge links like `bridge -> ctrl-link/../real-ctrl/subdir`
      // do not leak departed inner provenance), while strictly preserving shallower outer provenance
      // (e.g. `ctrl-link/rel-escape-sublink/..` or `ctrl-link/abs-sub/..`).
      const idKey = fileIdentityKeyOrPath(cur);
      const prev = activeSymlinkOrigins.get(idKey);
      if (prev !== undefined && prev.depth >= symlinkExpansionDepth) {
        activeSymlinkOrigins.delete(idKey);
      }
      if (cur !== "/") {
        cur = dirname(cur);
      }
      continue;
    }
    const next = cur === "/" ? `/${seg}` : `${cur}/${seg}`;
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(next);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") {
        return { status: "invalid" };
      }
      // If we are inside a symlink expansion (`end_symlink` still pending in queue),
      // reject as `symlink` when the dangling symlink itself is the leaf (ignoring trailing `.`),
      // or `invalid` when additional path components follow the dangling symlink.
      let outermostEndIdx = -1;
      for (let i = 0; i < queue.length; i += 1) {
        if (queue[i]!.kind === "end_symlink") {
          outermostEndIdx = i;
        }
      }
      if (outermostEndIdx !== -1) {
        for (let i = outermostEndIdx + 1; i < queue.length; i += 1) {
          const rem = queue[i]!;
          if (rem.kind === "seg" && rem.value !== ".") {
            return { status: "invalid" };
          }
        }
        const endStep = queue[outermostEndIdx] as {
          readonly kind: "end_symlink";
          readonly anchoredSymlink: string;
        };
        return { status: "symlink", anchoredPath: endStep.anchoredSymlink };
      }
      // First missing segment on a non-symlink path: remaining tail MUST NOT contain `..`.
      const tail: string[] = [seg];
      for (let i = 0; i < queue.length; i += 1) {
        const rem = queue[i]!;
        if (rem.kind !== "seg") continue;
        if (rem.value === "..") {
          return { status: "invalid" };
        }
        if (rem.value === ".") {
          continue;
        }
        tail.push(rem.value);
      }
      try {
        const realBase = canonicalizeSymlinkFreePosixPath(cur);
        return { status: "missing", canonicalPath: join(realBase, ...tail) };
      } catch {
        return { status: "invalid" };
      }
    }
    if (st.isSymbolicLink()) {
      symlinkHops += 1;
      if (symlinkHops > MAX_POSIX_SYMLINK_HOPS) {
        return { status: "invalid" };
      }
      let linkTarget: string;
      try {
        linkTarget = readlinkSync(next);
      } catch {
        return { status: "invalid" };
      }
      if (linkTarget.length === 0 || linkTarget.includes("\0")) {
        return { status: "invalid" };
      }
      let anchoredSymlink: string;
      try {
        const canonParent = canonicalizeSymlinkFreePosixPath(cur);
        anchoredSymlink = canonParent === "/" ? `/${seg}` : `${canonParent}/${seg}`;
      } catch {
        return { status: "invalid" };
      }
      const linkParsed = splitPosixSegmentsPreserveDotDot(linkTarget);
      const prepend: InspectDirStep[] = linkParsed.segments.map((value) => ({
        kind: "seg",
        value,
      }));
      if (linkParsed.hadTrailingSlash) {
        prepend.push({ kind: "seg", value: "." });
      }
      prepend.push({ kind: "end_symlink", anchoredSymlink });
      if (linkTarget.startsWith("/")) {
        cur = "/";
      }
      symlinkExpansionDepth += 1;
      queue = prepend.concat(queue);
      continue;
    }
    const nextKey = fileIdentityKeyOrPath(next);
    const prevNext = activeSymlinkOrigins.get(nextKey);
    if (prevNext !== undefined && prevNext.depth >= symlinkExpansionDepth) {
      activeSymlinkOrigins.delete(nextKey);
    }
    cur = next;
  }

  const symlinkOrigin = activeSymlinkOrigins.get(fileIdentityKeyOrPath(cur));
  if (symlinkOrigin !== undefined) {
    return { status: "symlink", anchoredPath: symlinkOrigin.origin };
  }
  try {
    const finalSt = lstatSync(cur);
    if (finalSt.isSymbolicLink() || !finalSt.isDirectory()) {
      return { status: "invalid" };
    }
    return { status: "directory", realPath: canonicalizeSymlinkFreePosixPath(cur) };
  } catch {
    return { status: "invalid" };
  }
}

/** Resolve a directory path while rejecting leaf symlinks and existing non-directories.
 * Parent segments follow exact POSIX left-to-right symlink expansion before `..`.
 * Equivalent normal directory forms (`/.`, `/<existing-sub>/..`) resolve to the canonical
 * directory; if the leaf does not exist yet (`ENOENT`), returns the canonicalized parent + leaf
 * (still rejecting `..` past missing segments). */
export function resolveNonSymlinkDirPath(rawPath: string): string | null {
  const inspected = inspectNonSymlinkDirPath(rawPath);
  if (inspected.status === "directory") {
    return inspected.realPath;
  }
  if (inspected.status === "missing") {
    return inspected.canonicalPath;
  }
  return null;
}

export function isPathWithinWorkspace(candidatePath: string, workspaceDir: string): boolean {
  if (!isNonEmptyAbsolutePath(candidatePath) || !isNonEmptyAbsolutePath(workspaceDir)) {
    return false;
  }
  try {
    const realWorkspace = resolveExistingPathPosixOrder(workspaceDir);
    const realCandidate = resolveExistingPathPosixOrder(candidatePath);
    return isEqualOrWithin(realCandidate, realWorkspace);
  } catch {
    return false;
  }
}

export function validateAuditLogPath(
  rawAuditLog: unknown,
  realWorkspace: string,
  forbiddenRoots: readonly string[],
): string | null {
  if (!isNonEmptyAbsolutePath(rawAuditLog)) {
    return null;
  }
  if (rawAuditLog.endsWith("/") || rawAuditLog.endsWith(sep)) {
    return null;
  }
  const anchored = resolveParentAnchoredPath(rawAuditLog);
  if (anchored === null) {
    return null;
  }

  let resolvedPath: string;
  try {
    const st = lstatSync(anchored);
    if (st.isSymbolicLink() || !st.isFile()) {
      return null;
    }
    resolvedPath = resolveExistingPathPosixOrder(anchored);
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code !== "ENOENT") {
      return null;
    }
    try {
      const parentStat = statSync(dirname(anchored));
      if (!parentStat.isDirectory()) {
        return null;
      }
    } catch {
      return null;
    }
    resolvedPath = anchored;
  }

  if (
    isEqualOrWithin(resolvedPath, realWorkspace) ||
    isEqualOrWithin(anchored, realWorkspace) ||
    isPathInAnyRoot(resolvedPath, forbiddenRoots) ||
    isPathInAnyRoot(anchored, forbiddenRoots)
  ) {
    return null;
  }
  return resolvedPath;
}

/** Append one JSONL audit line without following symlinks and without throwing.
 * Callers MUST pass metadata only (zero prompts, zero commands, zero tool output text). */
export function appendAuditLogLine(auditLogPath: string | undefined, entry: Record<string, unknown>): void {
  if (auditLogPath === undefined || auditLogPath.length === 0) {
    return;
  }
  let fd: number | null = null;
  try {
    try {
      const st = lstatSync(auditLogPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return;
      }
    } catch (err) {
      const code = (err as { readonly code?: unknown } | null)?.code;
      if (code !== "ENOENT") {
        return;
      }
    }
    const flags =
      constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_APPEND |
      (constants.O_NOFOLLOW ?? 0);
    fd = openSync(auditLogPath, flags, 0o600);
    writeSync(fd, `${JSON.stringify(entry)}\n`, undefined, "utf8");
  } catch {
    // Audit logging failures must never disrupt hook execution or write to stderr.
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}
