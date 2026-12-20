// Pure ESM npm package builder for Milestone Flow (`npm run build:npm` / `prepack`).
// Emits Node >=22.18 / Bun >=1.3.14 runnable JS under dist/ using TypeScript's
// rewriteRelativeImportExtensions (zero bundled third-party deps, zero postinstall scripts).
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface BuildNpmResult {
  readonly ok: true;
  readonly distDir: string;
  readonly jsFiles: number;
  readonly sqlFiles: number;
  readonly binEntry: string;
}

export interface BuildNpmFailure {
  readonly ok: false;
  readonly reason: string;
  readonly detail?: string;
}

function countJsFiles(dir: string): number {
  let count = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      count += countJsFiles(full);
    } else if (entry.isFile() && (entry.name.endsWith(".js") || entry.name.endsWith(".mjs"))) {
      count += 1;
    }
  }
  return count;
}

export function runBuildNpm(pkgRoot: string): BuildNpmResult | BuildNpmFailure {
  const root = resolve(pkgRoot);
  const tsconfigPath = join(root, "tsconfig.npm.json");
  const tscEntry = join(root, "node_modules", "typescript", "bin", "tsc");
  const binEntry = join(root, "bin", "milestone-flow.mjs");
  const distDir = join(root, "dist");

  if (!existsSync(tsconfigPath)) {
    return { ok: false, reason: "tsconfig_npm_missing", detail: tsconfigPath };
  }
  if (!existsSync(tscEntry)) {
    return { ok: false, reason: "tsc_missing", detail: tscEntry };
  }
  if (!existsSync(binEntry)) {
    return { ok: false, reason: "bin_entry_missing", detail: binEntry };
  }

  rmSync(distDir, { recursive: true, force: true });

  const proc = spawnSync(process.execPath, [tscEntry, "-p", tsconfigPath], {
    cwd: root,
    encoding: "utf8",
  });
  if (proc.error || proc.status !== 0) {
    const msg = proc.error
      ? proc.error.message
      : `${proc.stdout ?? ""}\n${proc.stderr ?? ""}`.trim();
    return { ok: false, reason: "tsc_failed", detail: msg };
  }

  const mainJs = join(distDir, "cli", "main.js");
  if (!existsSync(mainJs) || !statSync(mainJs).isFile()) {
    return { ok: false, reason: "main_js_missing", detail: mainJs };
  }

  let sqlFiles = 0;
  const srcSchemaDir = join(root, "src", "storage", "schema");
  if (existsSync(srcSchemaDir)) {
    const distSchemaDir = join(distDir, "storage", "schema");
    mkdirSync(distSchemaDir, { recursive: true });
    for (const entry of readdirSync(srcSchemaDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".sql")) {
        copyFileSync(join(srcSchemaDir, entry.name), join(distSchemaDir, entry.name));
        sqlFiles += 1;
      }
    }
  }

  if (process.platform !== "win32") {
    chmodSync(binEntry, 0o755);
  }

  return {
    ok: true,
    distDir,
    jsFiles: countJsFiles(distDir),
    sqlFiles,
    binEntry,
  };
}

export function runBuildNpmCli(): void {
  const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const res = runBuildNpm(pkgRoot);
  if (!res.ok) {
    process.stderr.write(`build:npm failed (${res.reason})${res.detail ? `: ${res.detail}` : ""}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  process.exitCode = 0;
}

const isEntryPoint =
  typeof (import.meta as { readonly main?: unknown }).main === "boolean"
    ? (import.meta as { readonly main?: boolean }).main === true
    : typeof process.argv[1] === "string" &&
      resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntryPoint) {
  runBuildNpmCli();
}
