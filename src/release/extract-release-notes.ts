// Extract version-matched English GitHub Release Notes from CHANGELOG.md.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface ExtractedReleaseNotes {
  readonly ok: true;
  readonly version: string;
  readonly previousVersion: string | null;
  readonly body: string;
}

export interface ExtractReleaseNotesFailure {
  readonly ok: false;
  readonly reason: string;
}

function normalizeVersionTag(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith("v") || trimmed.startsWith("V") ? trimmed.slice(1) : trimmed;
}

function parseChangelogHeadingVersion(line: string): string | null {
  if (!line.startsWith("## [")) return null;
  const closeIdx = line.indexOf("]", 4);
  if (closeIdx <= 4) return null;
  const ver = line.slice(4, closeIdx).trim();
  return ver.length > 0 ? ver : null;
}

export function extractReleaseNotesFromChangelog(
  changelogText: string,
  rawTagOrVersion: string,
  repoSlug = "YasinDan93/milestone-flow",
): ExtractedReleaseNotes | ExtractReleaseNotesFailure {
  const version = normalizeVersionTag(rawTagOrVersion);
  if (version.length === 0) {
    return { ok: false, reason: "empty_version" };
  }
  const baseVersion = version.includes("-") ? version.slice(0, version.indexOf("-")) : version;
  const lines = changelogText.replaceAll("\r\n", "\n").split("\n");

  let startIdx = -1;
  let endIdx = lines.length;
  let previousVersion: string | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const ver = parseChangelogHeadingVersion(lines[i]!);
    if (ver === null) continue;
    if (startIdx < 0) {
      if (ver === version || ver === baseVersion) {
        startIdx = i + 1;
      }
    } else {
      endIdx = i;
      previousVersion = ver;
      break;
    }
  }

  if (startIdx < 0) {
    return { ok: false, reason: `version_not_found:${version}` };
  }

  const sectionLines = lines.slice(startIdx, endIdx);
  while (sectionLines.length > 0 && sectionLines[0]!.trim().length === 0) {
    sectionLines.shift();
  }
  while (sectionLines.length > 0 && sectionLines[sectionLines.length - 1]!.trim().length === 0) {
    sectionLines.pop();
  }
  if (sectionLines.length === 0) {
    return { ok: false, reason: `empty_section:${version}` };
  }

  const tag = `v${version}`;
  const parts: string[] = [
    `## Milestone Flow ${tag}`,
    "",
    ...sectionLines,
    "",
    "---",
    "",
    "### Installation & Downloads",
    "",
    "**Install via npm** (Node.js >= 22.18 or Bun >= 1.3.14):",
    "",
    "```sh",
    "npm install -g milestone-flow",
    "milestone-flow serve --open",
    "```",
    "",
    "**Upgrade an existing npm installation**:",
    "",
    "```sh",
    "milestone-flow stop",
    "npm install -g milestone-flow@latest",
    "milestone-flow restart",
    "```",
    "",
    "**Standalone single-file binaries** (zero runtime dependencies):",
    "",
    "| Platform | Binary |",
    "|---|---|",
    `| macOS (Apple Silicon) | \`milestone-flow-${baseVersion}-darwin-arm64\` |`,
    `| macOS (Intel) | \`milestone-flow-${baseVersion}-darwin-x64\` |`,
    `| Linux (x86_64) | \`milestone-flow-${baseVersion}-linux-x64\` |`,
    `| Linux (ARM64) | \`milestone-flow-${baseVersion}-linux-arm64\` |`,
    `| Windows (x64) | \`milestone-flow-${baseVersion}-windows-x64.exe\` |`,
    "| Checksums | `SHA256SUMS` |",
    "",
    "Verify checksums before running:",
    "",
    "```sh",
    "# macOS",
    "shasum -a 256 -c SHA256SUMS --ignore-missing",
    "",
    "# Linux",
    "sha256sum -c SHA256SUMS --ignore-missing",
    "```",
    "",
  ];

  if (previousVersion !== null) {
    parts.push(`**Full Changelog**: https://github.com/${repoSlug}/compare/v${previousVersion}...${tag}`);
  }

  return {
    ok: true,
    version,
    previousVersion,
    body: `${parts.join("\n")}\n`,
  };
}

export function runExtractReleaseNotesCli(argv: readonly string[] = process.argv.slice(2)): void {
  let tag: string | undefined;
  let changelogPath = "CHANGELOG.md";
  let outPath: string | undefined;
  let repoSlug = "YasinDan93/milestone-flow";

  let i = 0;
  while (i < argv.length) {
    const arg = argv[i]!;
    if (arg === "--tag" && i + 1 < argv.length) {
      tag = argv[++i]!;
      i += 1;
      continue;
    }
    if (arg === "--changelog" && i + 1 < argv.length) {
      changelogPath = argv[++i]!;
      i += 1;
      continue;
    }
    if (arg === "--out" && i + 1 < argv.length) {
      outPath = argv[++i]!;
      i += 1;
      continue;
    }
    if (arg === "--repo" && i + 1 < argv.length) {
      repoSlug = argv[++i]!;
      i += 1;
      continue;
    }
    process.stderr.write("usage: extract-release-notes.ts --tag <vX.Y.Z> [--changelog <file>] [--out <file>] [--repo <owner/name>]\n");
    process.exitCode = 2;
    return;
  }

  if (!tag) {
    process.stderr.write("usage: extract-release-notes.ts --tag <vX.Y.Z> [--changelog <file>] [--out <file>] [--repo <owner/name>]\n");
    process.exitCode = 2;
    return;
  }

  const text = readFileSync(resolve(changelogPath), "utf8");
  const res = extractReleaseNotesFromChangelog(text, tag, repoSlug);
  if (!res.ok) {
    process.stderr.write(`extract-release-notes failed: ${res.reason}\n`);
    process.exitCode = 1;
    return;
  }
  if (outPath) {
    writeFileSync(resolve(outPath), res.body, "utf8");
  } else {
    process.stdout.write(res.body);
  }
  process.exitCode = 0;
}

const isEntryPoint =
  typeof (import.meta as { readonly main?: unknown }).main === "boolean"
    ? (import.meta as { readonly main?: boolean }).main === true
    : typeof process.argv[1] === "string" &&
      resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntryPoint) {
  runExtractReleaseNotesCli();
}
