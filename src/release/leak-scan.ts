// Open-source release leak scanner for Milestone Flow.
// Reports only (category, file); NEVER echoes matched text.
// Secret markers are constructed by concatenation so this source never matches itself.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type LeakCategory =
  | "symlink"
  | "forbidden_path"
  | "forbidden_extension"
  | "oversize"
  | "secret_marker"
  | "private_term";

export interface LeakFinding {
  readonly file: string;
  readonly category: LeakCategory;
}

const MAX_FILE_BYTES = 2 * 1024 * 1024;

const FORBIDDEN_SEGMENTS = new Set<string>([
  ".git",
  "node_modules",
  "papers",
  "research",
  "private-blind",
  ".milestone-flow",
  "dist",
]);

const FORBIDDEN_EXTENSIONS: readonly string[] = Object.freeze([
  ".gguf",
  ".docx",
  ".pdf",
  ".sqlite",
  ".db",
  ".pb",
  ".pem",
  ".key",
  ".p12",
  ".zip",
]);

// Constructed via concatenation so this source never triggers itself or secret scanners.
export const SECRET_MARKERS: readonly string[] = Object.freeze([
  ["-----BEGIN ", "PRIVATE KEY-----"].join(""),
  ["-----BEGIN RSA ", "PRIVATE KEY-----"].join(""),
  ["-----BEGIN EC ", "PRIVATE KEY-----"].join(""),
  ["-----BEGIN OPENSSH ", "PRIVATE KEY-----"].join(""),
  ["-----BEGIN DSA ", "PRIVATE KEY-----"].join(""),
  ["-----BEGIN ENCRYPTED ", "PRIVATE KEY-----"].join(""),
  ["mf-", "ctrl-"].join(""),
  ["mf-", "eff-"].join(""),
  ["sk-", "ant-"].join(""),
  ["sk-", "proj-"].join(""),
  ["gh", "p_"].join(""),
  ["github_", "pat_"].join(""),
  ["AK", "IA"].join(""),
  ["xo", "xb-"].join(""),
]);

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function parsePrivateTerms(rawText: string): readonly string[] {
  const lines = rawText.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed.length < 3 || trimmed.startsWith("#")) continue;
    out.push(trimmed.toLowerCase());
  }
  return out;
}

function normalizePrivateTerms(terms: readonly string[] | undefined): readonly string[] {
  if (terms === undefined) return [];
  const out: string[] = [];
  for (let i = 0; i < terms.length; i += 1) {
    const trimmed = terms[i]!.trim();
    if (trimmed.length < 3 || trimmed.startsWith("#")) continue;
    out.push(trimmed.toLowerCase());
  }
  return out;
}

function hasForbiddenPathSegment(relPath: string): boolean {
  const segments = relPath.split("/");
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (FORBIDDEN_SEGMENTS.has(seg) || seg.startsWith("SUBMISSION")) {
      return true;
    }
  }
  return false;
}

function hasForbiddenExtension(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  for (let i = 0; i < FORBIDDEN_EXTENSIONS.length; i += 1) {
    if (lower.endsWith(FORBIDDEN_EXTENSIONS[i]!)) {
      return true;
    }
  }
  return false;
}

function containsSecretMarker(content: string): boolean {
  for (let i = 0; i < SECRET_MARKERS.length; i += 1) {
    if (content.includes(SECRET_MARKERS[i]!)) {
      return true;
    }
  }
  return false;
}

function containsPrivateTerm(
  relPathLower: string,
  contentLower: string,
  terms: readonly string[],
): boolean {
  for (let i = 0; i < terms.length; i += 1) {
    const term = terms[i]!;
    if (relPathLower.includes(term) || contentLower.includes(term)) {
      return true;
    }
  }
  return false;
}

export function scanForLeaks(
  root: string,
  privateTerms?: readonly string[],
): LeakFinding[] {
  const normalizedTerms = normalizePrivateTerms(privateTerms);
  const findings: LeakFinding[] = [];

  const walk = (relDir: string): void => {
    const absDir = relDir.length > 0 ? join(root, relDir) : root;
    const names = readdirSync(absDir).sort(compareCodeUnit);
    for (let i = 0; i < names.length; i += 1) {
      const name = names[i]!;
      const relPath = relDir.length > 0 ? `${relDir}/${name}` : name;
      const fullPath = join(absDir, name);
      const st = lstatSync(fullPath);

      if (st.isSymbolicLink()) {
        findings.push({ file: relPath, category: "symlink" });
        continue;
      }
      if (st.isDirectory()) {
        if (hasForbiddenPathSegment(relPath)) {
          findings.push({ file: relPath, category: "forbidden_path" });
          continue;
        }
        walk(relPath);
        continue;
      }
      if (!st.isFile()) {
        continue;
      }

      if (hasForbiddenPathSegment(relPath)) {
        findings.push({ file: relPath, category: "forbidden_path" });
        continue;
      }
      if (hasForbiddenExtension(relPath)) {
        findings.push({ file: relPath, category: "forbidden_extension" });
        continue;
      }
      if (st.size > MAX_FILE_BYTES) {
        findings.push({ file: relPath, category: "oversize" });
        continue;
      }

      const content = readFileSync(fullPath, "utf8");
      if (containsSecretMarker(content)) {
        findings.push({ file: relPath, category: "secret_marker" });
      }
      if (
        normalizedTerms.length > 0 &&
        containsPrivateTerm(relPath.toLowerCase(), content.toLowerCase(), normalizedTerms)
      ) {
        findings.push({ file: relPath, category: "private_term" });
      }
    }
  };

  walk("");
  findings.sort((a, b) => {
    const byFile = compareCodeUnit(a.file, b.file);
    return byFile !== 0 ? byFile : compareCodeUnit(a.category, b.category);
  });
  return findings;
}

export function runLeakScanCli(argv: readonly string[] = process.argv.slice(2)): void {
  let targetDir: string | undefined;
  let privateTermsPath: string | undefined;

  let i = 0;
  while (i < argv.length) {
    const arg = argv[i]!;
    if (arg === "--private-terms" && i + 1 < argv.length && privateTermsPath === undefined) {
      privateTermsPath = argv[i + 1]!;
      i += 2;
      continue;
    }
    if (!arg.startsWith("--") && targetDir === undefined) {
      targetDir = arg;
      i += 1;
      continue;
    }
    process.stderr.write("usage: leak-scan.ts <dir> [--private-terms <file>]\n");
    process.exitCode = 2;
    return;
  }

  if (targetDir === undefined) {
    process.stderr.write("usage: leak-scan.ts <dir> [--private-terms <file>]\n");
    process.exitCode = 2;
    return;
  }

  let terms: readonly string[] | undefined;
  if (privateTermsPath !== undefined) {
    try {
      terms = parsePrivateTerms(readFileSync(privateTermsPath, "utf8"));
    } catch {
      process.stderr.write("leak-scan: unreadable private-terms file\n");
      process.exitCode = 2;
      return;
    }
  }

  const findings = scanForLeaks(resolve(targetDir), terms);
  for (let idx = 0; idx < findings.length; idx += 1) {
    const f = findings[idx]!;
    process.stdout.write(`${f.category}\t${f.file}\n`);
  }
  if (findings.length === 0) {
    process.stdout.write("clean\n");
    process.exitCode = 0;
  } else {
    process.stdout.write(`findings ${findings.length}\n`);
    process.exitCode = 1;
  }
}

const isEntryPoint =
  typeof (import.meta as { readonly main?: unknown }).main === "boolean"
    ? (import.meta as { readonly main?: boolean }).main === true
    : typeof process.argv[1] === "string" &&
      resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntryPoint) {
  runLeakScanCli();
}
