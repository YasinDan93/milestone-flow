// Open-source whitelist exporter for Milestone Flow.
// Rejects relative, overlapping, or non-empty target directories; skips symlinks; writes MANIFEST.sha256.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { createHash } from "node:crypto";
import {
  copyFileSync,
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
import {
  canonicalizeExistingOrParent,
  isEqualOrWithin,
  isNonEmptyAbsolutePath,
} from "../host/shared/trusted-paths.ts";
import { scanForLeaks } from "./leak-scan.ts";

export type OssExportResult =
  | { readonly ok: true; readonly files: readonly string[] }
  | { readonly ok: false; readonly reason: "out_invalid" | "out_not_empty" | "source_missing" };

const ROOT_DOC_FILES: readonly string[] = Object.freeze([
  "LICENSE",
  "NOTICE",
  "SECURITY.md",
  "CHANGELOG.md",
  "CONTRIBUTING.md",
  "README.md",
  "README.zh-CN.md",
  "README.zh-TW.md",
]);

const OSS_ROOT_OVERRIDES: readonly string[] = Object.freeze([
  "package.json",
  "package-lock.json",
  "THIRD-PARTY-LICENSES.md",
  "tsconfig.json",
  "tsconfig.npm.json",
  "bin/milestone-flow.mjs",
  ".gitignore",
  ".gitattributes",
  ".github/workflows/ci.yml",
  ".github/workflows/release.yml",
]);

const SINGLE_FILES: readonly string[] = Object.freeze([
  // Exact self-contained dependency closure (zero external ../codex-plugin, native SQLite, or Fastify references)
  "src/adapters/antigravity/agy-isolation.ts",
  "src/adapters/antigravity/agy-process.ts",
  "src/adapters/antigravity/agy-qualify.ts",
  "src/adapters/antigravity/agy-receipts.ts",
  "src/adapters/antigravity/agy-reviewer-adapter.ts",
  "src/adapters/antigravity/agy-worker-adapter.ts",
  "src/adapters/autonomous-version-matrix.ts",
  "src/adapters/cli-model-discovery.ts",
  "src/adapters/codex/codex-worker-adapter.ts",
  "src/adapters/codex/codex-worker-config.ts",
  "src/adapters/codex/codex-worker-parsing.ts",
  "src/adapters/codex/codex-worker-qualify.ts",
  "src/adapters/codex/codex-worker-receipts.ts",
  "src/adapters/codex/codex-worker-runtime.ts",
  "src/adapters/reviewers/cli-reviewer-adapter.ts",
  "src/adapters/reviewers/cli-reviewer-dialects.ts",
  "src/adapters/reviewers/codex-reviewer-sandbox.ts",
  "src/adapters/shared/cli-qualification-core.ts",
  "src/adapters/workers/cli-worker-adapter.ts",
  "src/adapters/workers/cli-worker-dialects.ts",
  "src/application/acceptance.ts",
  "src/application/autonomous-runner-helpers.ts",
  "src/application/autonomous-runner-plan.ts",
  "src/application/autonomous-runner.ts",
  "src/application/bounded-views.ts",
  "src/application/candidate-reverification.ts",
  "src/application/closeout.ts",
  "src/application/control-bindings.ts",
  "src/application/control-decisions.ts",
  "src/application/control.ts",
  "src/application/delivery-engine-ledger.ts",
  "src/application/delivery-engine-resume.ts",
  "src/application/delivery-engine-review-hooks.ts",
  "src/application/delivery-engine.ts",
  "src/application/fault-governance.ts",
  "src/application/maintenance-lock.ts",
  "src/application/manual-decisions.ts",
  "src/application/manual-runtime.ts",
  "src/application/mcp-review-consumer.ts",
  "src/application/mcp-verification-snapshot.ts",
  "src/application/process-identity.ts",
  "src/application/progress.ts",
  "src/application/promotion.ts",
  "src/application/recovery-holds.ts",
  "src/application/recovery-obligations.ts",
  "src/application/recovery-startup.ts",
  "src/application/recovery.ts",
  "src/application/repair.ts",
  "src/application/review-evidence.ts",
  "src/application/runtime-settings.ts",
  "src/application/verification-policy.ts",
  "src/application/verification.ts",
  "src/application/workspace-manager.ts",
  "src/application/workspace-occupancy.ts",
  "src/application/write-coordinator.ts",
  "src/domain/adapter-registry.ts",
  "src/domain/execution/adapters.ts",
  "src/domain/execution/workspace.ts",
  "src/domain/ports.ts",
  "src/domain/progress/metrics.ts",
  "src/platform/contracts/files.ts",
  "src/platform/contracts/process.ts",
  "src/platform/isolation/reviewer-isolation.ts",
  "src/platform/macos/files.ts",
  "src/platform/macos/proc-inspector-napi.c",
  "src/platform/macos/process.ts",
  "src/platform/macos/sandbox-exec.ts",
  "src/server/auth.ts",
  "src/server/http-compat.ts",
  "src/server/multi-project-hub.ts",
  "src/server/multi-project-qualify-agy.ts",
  "src/server/multi-project-routes-core.ts",
  "src/server/multi-project-routes-ops.ts",
  "src/server/multi-project.ts",
  "src/server/standalone-console.ts",
  "src/server/ui-projections.ts",
  "src/server/web-ui.ts",
  "src/storage/artifacts.ts",
  "src/storage/command-results.ts",
  "src/storage/embedded-schemas.ts",
  "src/storage/events.ts",
  "src/storage/project-store.ts",
  "src/storage/sqlite-compat.ts",
  "test/conformance/cli-qualification-core.test.mjs",
  "test/acceptance/m2-core-mcp-tools.test.mjs",
  "test/acceptance/m2-host-thin-hooks.test.mjs",
  "test/acceptance/m2-mcp-formal-wiring.test.mjs",
  "test/acceptance/m2-stdio-mcp-server.test.mjs",
  "test/acceptance/m2-unified-cli-ops.test.mjs",
  "test/acceptance/m2-oss-release.test.mjs",
  "test/acceptance/m2-container-isolation.test.mjs",
  "test/acceptance/m2-plan-validate.test.mjs",
  "test/acceptance/m2-manual-container-review.test.mjs",
  "test/acceptance/m2-standalone-console.test.mjs",
]);

const WHITELIST_DIRS: readonly string[] = Object.freeze([
  "src/cli",
  "src/host",
  "src/locales",
  "src/mcp",
  "src/platform/container",
  "src/protocol",
  "src/release",
  "src/storage/schema",
  "templates",
  "docs/adr",
]);

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function collectRegularFiles(baseRoot: string, relDir: string, out: string[]): void {
  const absDir = join(baseRoot, relDir);
  const names = readdirSync(absDir).sort(compareCodeUnit);
  for (let i = 0; i < names.length; i += 1) {
    const name = names[i]!;
    const rel = `${relDir}/${name}`;
    const full = join(baseRoot, rel);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      collectRegularFiles(baseRoot, rel, out);
    } else if (st.isFile()) {
      out.push(rel);
    }
  }
}

export function runOssExport(pkgRoot: string, outDir: string): OssExportResult {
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

  // Validate all required sources exist before creating outDir.
  const copyPlan: Array<{ readonly src: string; readonly dstRel: string }> = [];

  for (let i = 0; i < ROOT_DOC_FILES.length; i += 1) {
    const name = ROOT_DOC_FILES[i]!;
    const overrideSrc = join(realPkgRoot, "oss", "root", name);
    const src = existsSync(overrideSrc) ? overrideSrc : join(realPkgRoot, name);
    if (!existsSync(src)) return { ok: false, reason: "source_missing" };
    const st = lstatSync(src);
    if (st.isSymbolicLink() || !st.isFile()) return { ok: false, reason: "source_missing" };
    copyPlan.push({ src, dstRel: name });
  }

  for (let i = 0; i < OSS_ROOT_OVERRIDES.length; i += 1) {
    const name = OSS_ROOT_OVERRIDES[i]!;
    const overrideSrc = join(realPkgRoot, "oss", "root", name);
    const src = existsSync(overrideSrc) ? overrideSrc : join(realPkgRoot, name);
    if (!existsSync(src)) return { ok: false, reason: "source_missing" };
    const st = lstatSync(src);
    if (st.isSymbolicLink() || !st.isFile()) return { ok: false, reason: "source_missing" };
    copyPlan.push({ src, dstRel: name });
  }

  for (let i = 0; i < SINGLE_FILES.length; i += 1) {
    const rel = SINGLE_FILES[i]!;
    const src = join(realPkgRoot, rel);
    if (!existsSync(src)) return { ok: false, reason: "source_missing" };
    const st = lstatSync(src);
    if (st.isSymbolicLink() || !st.isFile()) return { ok: false, reason: "source_missing" };
    copyPlan.push({ src, dstRel: rel });
  }

  for (let i = 0; i < WHITELIST_DIRS.length; i += 1) {
    const dirRel = WHITELIST_DIRS[i]!;
    const absDir = join(realPkgRoot, dirRel);
    if (!existsSync(absDir)) return { ok: false, reason: "source_missing" };
    const st = lstatSync(absDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, reason: "source_missing" };
    const collected: string[] = [];
    collectRegularFiles(realPkgRoot, dirRel, collected);
    for (let j = 0; j < collected.length; j += 1) {
      const rel = collected[j]!;
      copyPlan.push({ src: join(realPkgRoot, rel), dstRel: rel });
    }
  }

  copyPlan.sort((a, b) => compareCodeUnit(a.dstRel, b.dstRel));

  mkdirSync(outDir, { recursive: true });
  const exportedFiles: string[] = [];
  const manifestLines: string[] = [];

  for (let i = 0; i < copyPlan.length; i += 1) {
    const item = copyPlan[i]!;
    const dst = join(outDir, item.dstRel);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(item.src, dst);
    const sha = createHash("sha256").update(readFileSync(dst)).digest("hex");
    manifestLines.push(`${sha}  ${item.dstRel}`);
    exportedFiles.push(item.dstRel);
  }

  writeFileSync(join(outDir, "MANIFEST.sha256"), `${manifestLines.join("\n")}\n`, "utf8");
  return { ok: true, files: exportedFiles };
}

export function runOssExportCli(argv: readonly string[] = process.argv.slice(2)): void {
  const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  if (argv.length === 1 && argv[0] === "--verify") {
    const tmpBase = realpathSync(mkdtempSync(join(tmpdir(), "mf-oss-verify-")));
    const verifyOut = join(tmpBase, "export");
    try {
      const res = runOssExport(pkgRoot, verifyOut);
      if (!res.ok) {
        process.stderr.write(`export verify failed: ${res.reason}\n`);
        process.exitCode = 1;
        return;
      }
      const findings = scanForLeaks(verifyOut);
      if (findings.length > 0) {
        for (let i = 0; i < findings.length; i += 1) {
          const f = findings[i]!;
          process.stderr.write(`${f.category}\t${f.file}\n`);
        }
        process.exitCode = 1;
        return;
      }
      process.stdout.write(
        `${JSON.stringify({ ok: true, fileCount: res.files.length, leakFindings: 0 }, null, 2)}\n`,
      );
      return;
    } finally {
      rmSync(tmpBase, { recursive: true, force: true });
    }
  }

  let outDir: string | undefined;
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i]!;
    if (arg === "--out" && i + 1 < argv.length && outDir === undefined) {
      outDir = argv[i + 1]!;
      i += 2;
      continue;
    }
    process.stderr.write("usage: export.ts --out <dir> | export.ts --verify\n");
    process.exitCode = 2;
    return;
  }
  if (outDir === undefined) {
    process.stderr.write("usage: export.ts --out <dir> | export.ts --verify\n");
    process.exitCode = 2;
    return;
  }

  const res = runOssExport(pkgRoot, outDir);
  if (!res.ok) {
    process.stderr.write(`export failed: ${res.reason}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`${JSON.stringify({ ok: true, fileCount: res.files.length }, null, 2)}\n`);
  process.exitCode = 0;
}

const isEntryPoint =
  typeof (import.meta as { readonly main?: unknown }).main === "boolean"
    ? (import.meta as { readonly main?: boolean }).main === true
    : typeof process.argv[1] === "string" &&
      resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntryPoint) {
  runOssExportCli();
}
