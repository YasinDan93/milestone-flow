// Cross-platform single-file binary builder for Milestone Flow using Bun --compile.
// Builds 5 targets (darwin-arm64, darwin-x64, linux-x64, linux-arm64, windows-x64) and SHA256SUMS.
// Purely erasable TypeScript. Zero regex literals.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MILESTONE_FLOW_CLI_VERSION } from "../cli/version.ts";
import {
  canonicalizeExistingOrParent,
  isEqualOrWithin,
  isNonEmptyAbsolutePath,
} from "../host/shared/trusted-paths.ts";

export const RELEASE_TARGETS = Object.freeze([
  "darwin-arm64",
  "darwin-x64",
  "linux-x64",
  "linux-arm64",
  "windows-x64",
] as const);

export type ReleaseTarget = (typeof RELEASE_TARGETS)[number];

export type OssBuildResult =
  | { readonly ok: true; readonly artifacts: readonly string[] }
  | { readonly ok: false; readonly reason: "out_invalid" | "out_not_empty" | "target_invalid" }
  | { readonly ok: false; readonly reason: "build_failed"; readonly target: string };

const TARGET_SET = new Set<string>(RELEASE_TARGETS);

export function hostTarget(): ReleaseTarget {
  const plat = process.platform;
  const arch = process.arch;
  if (plat === "darwin" && arch === "arm64") return "darwin-arm64";
  if (plat === "darwin" && arch === "x64") return "darwin-x64";
  if (plat === "linux" && arch === "x64") return "linux-x64";
  if (plat === "linux" && arch === "arm64") return "linux-arm64";
  if (plat === "win32" && arch === "x64") return "windows-x64";
  throw new Error(`unsupported_host_target:${plat}-${arch}`);
}

export function artifactName(target: ReleaseTarget): string {
  const ext = target.startsWith("windows-") ? ".exe" : "";
  return `milestone-flow-${MILESTONE_FLOW_CLI_VERSION}-${target}${ext}`;
}

export function runOssBuild(
  pkgRoot: string,
  outDir: string,
  targets: readonly string[],
  bunPath?: string,
): OssBuildResult {
  if (!isNonEmptyAbsolutePath(outDir)) {
    return { ok: false, reason: "out_invalid" };
  }

  let realPkgRoot: string;
  try {
    realPkgRoot = realpathSync(pkgRoot);
    if (!statSync(realPkgRoot).isDirectory()) {
      return { ok: false, reason: "out_invalid" };
    }
  } catch {
    return { ok: false, reason: "out_invalid" };
  }

  const canonicalOut = canonicalizeExistingOrParent(outDir);
  if (
    canonicalOut === null ||
    isEqualOrWithin(canonicalOut, realPkgRoot) ||
    isEqualOrWithin(realPkgRoot, canonicalOut)
  ) {
    return { ok: false, reason: "out_invalid" };
  }

  try {
    const outStat = lstatSync(outDir);
    if (outStat.isSymbolicLink() || !outStat.isDirectory()) {
      return { ok: false, reason: "out_invalid" };
    }
    if (readdirSync(outDir).length > 0) {
      return { ok: false, reason: "out_not_empty" };
    }
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code !== "ENOENT") {
      return { ok: false, reason: "out_invalid" };
    }
  }

  if (!Array.isArray(targets) || targets.length === 0) {
    return { ok: false, reason: "target_invalid" };
  }
  const validatedTargets: ReleaseTarget[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < targets.length; i += 1) {
    const t = targets[i]!;
    if (!TARGET_SET.has(t) || seen.has(t)) {
      return { ok: false, reason: "target_invalid" };
    }
    seen.add(t);
    validatedTargets.push(t as ReleaseTarget);
  }

  const entryFile = join(realPkgRoot, "src", "cli", "main.ts");
  if (!existsSync(entryFile)) {
    return { ok: false, reason: "out_invalid" };
  }

  mkdirSync(outDir, { recursive: true });
  const bunBin = bunPath !== undefined && bunPath.length > 0 ? bunPath : "bun";
  const artifacts: string[] = [];
  const sumLines: string[] = [];

  for (let i = 0; i < validatedTargets.length; i += 1) {
    const target = validatedTargets[i]!;
    const name = artifactName(target);
    const outFile = join(outDir, name);
    const proc = spawnSync(
      bunBin,
      [
        "build",
        "--compile",
        "--no-compile-autoload-bunfig",
        "--no-compile-autoload-dotenv",
        "--no-compile-autoload-tsconfig",
        "--no-compile-autoload-package-json",
        `--target=bun-${target}`,
        "./src/cli/main.ts",
        "--outfile",
        outFile,
      ],
      { cwd: realPkgRoot, encoding: "utf8" },
    );
    if (proc.status !== 0 || !existsSync(outFile)) {
      return { ok: false, reason: "build_failed", target };
    }
    const sha = createHash("sha256").update(readFileSync(outFile)).digest("hex");
    sumLines.push(`${sha}  ${name}`);
    artifacts.push(name);
  }

  writeFileSync(join(outDir, "SHA256SUMS"), `${sumLines.join("\n")}\n`, "utf8");
  return { ok: true, artifacts };
}

export function runOssBuildCli(argv: readonly string[] = process.argv.slice(2)): void {
  let outDir: string | undefined;
  let useTmpOut = false;
  let targetsArg = "host";
  let bunPath: string | undefined;

  let i = 0;
  while (i < argv.length) {
    const arg = argv[i]!;
    if (arg === "--out" && i + 1 < argv.length && outDir === undefined && !useTmpOut) {
      outDir = argv[i + 1]!;
      i += 2;
      continue;
    }
    if (arg === "--out-tmp" && outDir === undefined && !useTmpOut) {
      useTmpOut = true;
      i += 1;
      continue;
    }
    if (arg === "--targets" && i + 1 < argv.length) {
      targetsArg = argv[i + 1]!;
      i += 2;
      continue;
    }
    if (arg === "--bun" && i + 1 < argv.length && bunPath === undefined) {
      bunPath = argv[i + 1]!;
      i += 2;
      continue;
    }
    process.stderr.write("usage: build.ts (--out <dir> | --out-tmp) [--targets all|host|<t1,t2>] [--bun <path>]\n");
    process.exitCode = 2;
    return;
  }

  if (outDir === undefined && !useTmpOut) {
    process.stderr.write("usage: build.ts (--out <dir> | --out-tmp) [--targets all|host|<t1,t2>] [--bun <path>]\n");
    process.exitCode = 2;
    return;
  }

  let targets: readonly string[];
  if (targetsArg === "all") {
    targets = RELEASE_TARGETS;
  } else if (targetsArg === "host") {
    targets = [hostTarget()];
  } else {
    targets = targetsArg.split(",").filter((s) => s.length > 0);
  }

  let createdTmpDir: string | undefined;
  if (useTmpOut) {
    createdTmpDir = realpathSync(mkdtempSync(join(tmpdir(), "milestone-flow-build-")));
    outDir = createdTmpDir;
  }

  const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const res = runOssBuild(pkgRoot, outDir!, targets, bunPath);
  if (!res.ok) {
    if (createdTmpDir !== undefined) {
      try {
        rmSync(createdTmpDir, { recursive: true, force: true });
      } catch {
        // Ignore temp dir cleanup error.
      }
    }
    const detail = res.reason === "build_failed" ? `${res.reason}:${res.target}` : res.reason;
    process.stderr.write(`build failed: ${detail}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`${JSON.stringify({ ok: true, outDir: outDir!, artifacts: res.artifacts }, null, 2)}\n`);
  process.exitCode = 0;
}

const isEntryPoint =
  typeof (import.meta as { readonly main?: unknown }).main === "boolean"
    ? (import.meta as { readonly main?: boolean }).main === true
    : typeof process.argv[1] === "string" &&
      resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntryPoint) {
  runOssBuildCli();
}
