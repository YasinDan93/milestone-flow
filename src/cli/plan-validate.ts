// Strictly read-only milestone plan validator: `milestone-flow plan validate --plan <F> [--workspace <W>]`.
// Usable by both humans and coding agents before `milestone-flow approve --apply`.
// Zero writes, zero TTY requirement, zero regex literals (Node & Bun compatible).

import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import {
  normalizeAutonomousPlan,
  type AutonomousPlanSpec,
} from "../application/autonomous-runner-plan.ts";
import { validateManualPlanConstraints } from "../application/manual-decisions.ts";
import {
  canonicalizeExistingOrParent,
  defaultForbiddenRoots,
  isNonEmptyAbsolutePath,
  isPathInAnyRoot,
  normalizeForbiddenRoots,
  resolveExistingPathPosixOrder,
  resolveVerifiedWorkingDirectory,
} from "../host/shared/trusted-paths.ts";
import { SECRET_MARKERS } from "../release/leak-scan.ts";
import { resolveMilestoneFlowHome, resolveUserHome } from "./paths.ts";
import type { CliCommandOutput } from "./trim.ts";

export interface PlanValidateCommandInput {
  readonly planPath: string;
  readonly workspace?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots?: readonly string[];
  readonly platform?: string;
}

export interface PlanValidationIssue {
  readonly code: string;
  readonly message: string;
  readonly card_id?: string;
  readonly check_id?: string;
}

const MAX_PLAN_FILE_BYTES = 16 * 1024 * 1024;

function isAlphaNumChar(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a)
  );
}

function isUpperAlphaNumChar(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a);
}

function isTokenChar(code: number): boolean {
  return (
    isAlphaNumChar(code) ||
    code === 0x2d ||
    code === 0x2e ||
    code === 0x5f ||
    code === 0x2b ||
    code === 0x2f ||
    code === 0x3d ||
    code === 0x7e
  );
}

function hasPrefixedToken(
  text: string,
  prefix: string,
  minTailLen: number,
  requireNonTokenPrev: boolean,
): boolean {
  let idx = 0;
  while (idx < text.length) {
    const pos = text.indexOf(prefix, idx);
    if (pos < 0) return false;
    const prevOk =
      pos === 0 ||
      (requireNonTokenPrev
        ? !isTokenChar(text.charCodeAt(pos - 1))
        : !isAlphaNumChar(text.charCodeAt(pos - 1)));
    if (prevOk) {
      let end = pos + prefix.length;
      while (end < text.length && isTokenChar(text.charCodeAt(end))) {
        end += 1;
      }
      if (end - (pos + prefix.length) >= minTailLen) {
        return true;
      }
    }
    idx = pos + prefix.length;
  }
  return false;
}

function hasAwsAccessKeyId(text: string, prefix: string): boolean {
  let idx = 0;
  while (idx < text.length) {
    const pos = text.indexOf(prefix, idx);
    if (pos < 0) return false;
    const prevOk = pos === 0 || !isAlphaNumChar(text.charCodeAt(pos - 1));
    if (prevOk) {
      let end = pos + prefix.length;
      while (end < text.length && isUpperAlphaNumChar(text.charCodeAt(end))) {
        end += 1;
      }
      if (end - (pos + prefix.length) >= 16) {
        return true;
      }
    }
    idx = pos + prefix.length;
  }
  return false;
}

// Constructed via concatenation so this source file never triggers leak-scan.
const AWS_KEY_ID_PREFIX = ["AK", "IA"].join("");
const MF_CTRL_PREFIX = ["mf-", "ctrl-"].join("");
const MF_EFF_PREFIX = ["mf-", "eff-"].join("");
const GHP_PREFIX = ["gh", "p_"].join("");
const GITHUB_PAT_PREFIX = ["github_", "pat_"].join("");
const SK_ANT_PREFIX = ["sk-", "ant-"].join("");
const SK_PROJ_PREFIX = ["sk-", "proj-"].join("");
const XOXB_PREFIX = ["xo", "xb-"].join("");
const BEARER_PREFIX = ["Bear", "er "].join("");
const SK_GENERIC_PREFIX = ["s", "k-"].join("");

function detectRawSecretInPlan(text: string): string | null {
  if (text.includes("-----BEGIN ") && text.includes("PRIVATE KEY-----")) {
    return "private_key_block";
  }
  if (hasPrefixedToken(text, BEARER_PREFIX, 12, true)) {
    return "bearer_token";
  }
  if (hasPrefixedToken(text, SK_GENERIC_PREFIX, 16, true)) {
    return "api_secret_key";
  }
  for (let i = 0; i < SECRET_MARKERS.length; i += 1) {
    const marker = SECRET_MARKERS[i]!;
    if (marker.startsWith("-----BEGIN ")) {
      if (text.includes(marker)) {
        return "private_key_block";
      }
    } else if (marker === AWS_KEY_ID_PREFIX) {
      if (hasAwsAccessKeyId(text, marker)) {
        return "aws_access_key_id";
      }
    } else if (marker === MF_CTRL_PREFIX) {
      if (hasPrefixedToken(text, marker, 6, false)) {
        return "control_token";
      }
    } else if (marker === MF_EFF_PREFIX) {
      if (hasPrefixedToken(text, marker, 6, false)) {
        return "effect_token";
      }
    } else if (marker === GHP_PREFIX || marker === GITHUB_PAT_PREFIX) {
      if (hasPrefixedToken(text, marker, 16, false)) {
        return "secret_marker";
      }
    } else if (
      marker === SK_ANT_PREFIX ||
      marker === SK_PROJ_PREFIX ||
      marker === XOXB_PREFIX
    ) {
      if (hasPrefixedToken(text, marker, 12, false)) {
        return "secret_marker";
      }
    } else if (hasPrefixedToken(text, marker, 8, false)) {
      return "secret_marker";
    }
  }
  return null;
}

function detectSecretInParsedJson(root: unknown): string | null {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === "string") {
      const found = detectRawSecretInPlan(current);
      if (found !== null) return found;
      continue;
    }
    if (current === null || typeof current !== "object") {
      continue;
    }
    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i -= 1) {
        stack.push(current[i]);
      }
      continue;
    }
    const rec = current as Record<string, unknown>;
    const keys = Object.keys(rec);
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      const key = keys[i]!;
      const keySecret = detectRawSecretInPlan(key);
      if (keySecret !== null) return keySecret;
      stack.push(rec[key]);
    }
  }
  return null;
}

function buildSecretDetectedOutput(planPath: string, secretKind: string): CliCommandOutput {
  // Strictly zero-echo fail-fast: never reflect any plan fields (such as milestone_id or error snippets)
  // once an embedded secret marker is detected in raw or JSON-decoded plan content.
  return {
    exitCode: 2,
    stdout: `${JSON.stringify(
      {
        action: "plan_validate",
        valid: false,
        plan_path: planPath,
        plan_digest: null,
        milestone_id: null,
        summary: null,
        errors: [
          {
            code: "embedded_secret_detected",
            message: `Plan file appears to contain an embedded secret (${secretKind}); remove secrets before approval.`,
          },
        ],
        warnings: [],
      },
      null,
      2,
    )}\n`,
    stderr: "milestone-flow plan validate: embedded_secret_detected\n",
  };
}

function readBoundedPlanFile(rawPath: string): { readonly ok: true; readonly realPath: string; readonly text: string } | { readonly ok: false; readonly reason: string } {
  let targetPath = rawPath;
  if (!isNonEmptyAbsolutePath(rawPath)) {
    const cwd = resolveVerifiedWorkingDirectory();
    if (cwd === null) return { ok: false, reason: "plan_unreadable" };
    targetPath = `${cwd}/${rawPath}`;
  }
  let realPath: string;
  try {
    realPath = resolveExistingPathPosixOrder(targetPath);
  } catch {
    return { ok: false, reason: "plan_not_found" };
  }
  let fd = -1;
  try {
    fd = openSync(realPath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, reason: "plan_not_regular_file" };
    }
    if (st.size > MAX_PLAN_FILE_BYTES) {
      return { ok: false, reason: "plan_too_large" };
    }
    const chunks: Buffer[] = [];
    const buf = Buffer.alloc(65536);
    let total = 0;
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, total);
      if (n <= 0) break;
      total += n;
      if (total > MAX_PLAN_FILE_BYTES) {
        return { ok: false, reason: "plan_too_large" };
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    const text = (chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total)).toString("utf8");
    return { ok: true, realPath, text };
  } catch {
    return { ok: false, reason: "plan_unreadable" };
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function normalizeRelSegments(relPath: string): string[] {
  const parts = relPath.split("/");
  const out: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i]!;
    if (seg.length === 0 || seg === ".") continue;
    out.push(seg);
  }
  return out;
}

function segmentsOverlap(a: readonly string[], b: readonly string[], foldCase: boolean): boolean {
  const minLen = a.length < b.length ? a.length : b.length;
  for (let i = 0; i < minLen; i += 1) {
    const sa = foldCase ? a[i]!.toLowerCase() : a[i]!;
    const sb = foldCase ? b[i]!.toLowerCase() : b[i]!;
    if (sa !== sb) return false;
  }
  return true;
}

function validateCheckSpecEntry(
  chk: unknown,
  ownerLabel: string,
  cardId: string | undefined,
  errors: PlanValidationIssue[],
): void {
  if (!chk || typeof chk !== "object" || Array.isArray(chk)) {
    errors.push({
      code: "invalid_check_spec",
      message: `${ownerLabel}: check entry must be an object.`,
      ...(cardId !== undefined ? { card_id: cardId } : {}),
    });
    return;
  }
  const c = chk as Record<string, unknown>;
  const checkId = typeof c.id === "string" && c.id.trim().length > 0 ? c.id.trim() : undefined;
  if (checkId === undefined) {
    errors.push({
      code: "invalid_check_spec",
      message: `${ownerLabel}: every check must have a non-empty string "id".`,
      ...(cardId !== undefined ? { card_id: cardId } : {}),
    });
  }
  if (typeof c.executable !== "string" || c.executable.trim().length === 0) {
    errors.push({
      code: "invalid_check_spec",
      message: `${ownerLabel}: check "${checkId ?? ""}" must have a non-empty string "executable".`,
      ...(cardId !== undefined ? { card_id: cardId } : {}),
      ...(checkId !== undefined ? { check_id: checkId } : {}),
    });
  }
  if (!Array.isArray(c.argv) || !c.argv.every((arg) => typeof arg === "string")) {
    errors.push({
      code: "invalid_check_spec",
      message: `${ownerLabel}: check "${checkId ?? ""}" must declare string array "argv".`,
      ...(cardId !== undefined ? { card_id: cardId } : {}),
      ...(checkId !== undefined ? { check_id: checkId } : {}),
    });
  }
  if (
    c.timeout_seconds !== undefined &&
    (typeof c.timeout_seconds !== "number" || !Number.isInteger(c.timeout_seconds) || c.timeout_seconds <= 0)
  ) {
    errors.push({
      code: "invalid_check_spec",
      message: `${ownerLabel}: check "${checkId ?? ""}" timeout_seconds must be a positive integer.`,
      ...(cardId !== undefined ? { card_id: cardId } : {}),
      ...(checkId !== undefined ? { check_id: checkId } : {}),
    });
  }
  if (c.network_policy !== undefined && c.network_policy !== "none") {
    errors.push({
      code: "unsupported_network_policy",
      message: `${ownerLabel}: check "${checkId ?? ""}" uses network_policy="${String(c.network_policy)}", which is refused in manual mode (only "none" is permitted).`,
      ...(cardId !== undefined ? { card_id: cardId } : {}),
      ...(checkId !== undefined ? { check_id: checkId } : {}),
    });
  }
}

export function runPlanValidateCommand(input: PlanValidateCommandInput): CliCommandOutput {
  const platform = input.platform ?? process.platform;
  const effectiveForbidden = normalizeForbiddenRoots(
    input.forbiddenRoots !== undefined ? input.forbiddenRoots : defaultForbiddenRoots(input.env),
  );
  const errors: PlanValidationIssue[] = [];
  const warnings: string[] = [];

  const fileRes = readBoundedPlanFile(input.planPath);
  if (!fileRes.ok) {
    return {
      exitCode: 2,
      stdout: `${JSON.stringify({ action: "plan_validate", valid: false, errors: [{ code: fileRes.reason, message: `Unable to read plan file: ${fileRes.reason}` }], warnings }, null, 2)}\n`,
      stderr: `milestone-flow plan validate: ${fileRes.reason}\n`,
    };
  }

  const secretKind = detectRawSecretInPlan(fileRes.text);
  if (secretKind !== null) {
    return buildSecretDetectedOutput(fileRes.realPath, secretKind);
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(fileRes.text);
  } catch {
    return {
      exitCode: 2,
      stdout: `${JSON.stringify({ action: "plan_validate", valid: false, plan_path: fileRes.realPath, errors: [{ code: "invalid_json", message: "Plan file is not valid JSON." }], warnings }, null, 2)}\n`,
      stderr: "milestone-flow plan validate: invalid_json\n",
    };
  }
  const decodedSecretKind = detectSecretInParsedJson(parsedRaw);
  if (decodedSecretKind !== null) {
    return buildSecretDetectedOutput(fileRes.realPath, decodedSecretKind);
  }
  if (!parsedRaw || typeof parsedRaw !== "object" || Array.isArray(parsedRaw)) {
    return {
      exitCode: 2,
      stdout: `${JSON.stringify({ action: "plan_validate", valid: false, plan_path: fileRes.realPath, errors: [{ code: "invalid_plan_object", message: "Plan file root must be a JSON object." }], warnings }, null, 2)}\n`,
      stderr: "milestone-flow plan validate: invalid_plan_object\n",
    };
  }

  const planSpec = parsedRaw as AutonomousPlanSpec;

  const hasInternalReviewer =
    planSpec.internal_reviewer_adapter_id !== undefined &&
    planSpec.internal_reviewer_adapter_id !== null &&
    (typeof planSpec.internal_reviewer_adapter_id !== "string" || planSpec.internal_reviewer_adapter_id.trim().length > 0);
  const hasExternalReviewer =
    planSpec.external_reviewer_adapter_id !== undefined &&
    planSpec.external_reviewer_adapter_id !== null &&
    (typeof planSpec.external_reviewer_adapter_id !== "string" || planSpec.external_reviewer_adapter_id.trim().length > 0);
  if (hasInternalReviewer || hasExternalReviewer) {
    errors.push({
      code: "review_adapter_not_allowed",
      message: "Manual-mode plans must not set internal_reviewer_adapter_id or external_reviewer_adapter_id.",
    });
  }

  let normalized: ReturnType<typeof normalizeAutonomousPlan> | null = null;
  try {
    normalized = normalizeAutonomousPlan("plan-validate-preview", planSpec, "plan-validate", "plan-validate");
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Invalid plan specification.";
    errors.push({ code: "plan_schema_invalid", message: msg });
  }

  let totalChecks = 0;
  let writeCards = 0;
  let readCards = 0;

  if (normalized !== null) {
    let maxCheckTimeoutSeconds = 0;
    for (let i = 0; i < normalized.package_specs.length; i += 1) {
      const pkg = normalized.package_specs[i]!;
      const rawChecks: unknown = pkg.integration_checks;
      if (rawChecks !== undefined && rawChecks !== null && !Array.isArray(rawChecks)) {
        errors.push({
          code: "plan_schema_invalid",
          message: `package "${pkg.package_id}": integration_checks must be an array.`,
        });
      } else if (Array.isArray(rawChecks)) {
        for (let j = 0; j < rawChecks.length; j += 1) {
          totalChecks += 1;
          const chk = rawChecks[j] as { readonly timeout_seconds?: unknown } | undefined;
          if (typeof chk?.timeout_seconds === "number" && chk.timeout_seconds > maxCheckTimeoutSeconds) {
            maxCheckTimeoutSeconds = chk.timeout_seconds;
          }
          validateCheckSpecEntry(rawChecks[j], `package "${pkg.package_id}"`, undefined, errors);
        }
      }
    }

    const writeScopes: Array<{ readonly cardId: string; readonly raw: string; readonly segs: readonly string[] }> = [];
    for (let i = 0; i < normalized.cards.length; i += 1) {
      const card = normalized.cards[i]!;
      const mode = card.mode ?? "write";
      if (mode === "read") {
        readCards += 1;
      } else {
        writeCards += 1;
        for (let j = 0; j < card.allowed_paths.length; j += 1) {
          writeScopes.push({
            cardId: card.card_id,
            raw: card.allowed_paths[j]!,
            segs: normalizeRelSegments(card.allowed_paths[j]!),
          });
        }
      }
      for (let j = 0; j < card.checks.length; j += 1) {
        totalChecks += 1;
        const chk = card.checks[j] as { readonly timeout_seconds?: unknown } | undefined;
        if (typeof chk?.timeout_seconds === "number" && chk.timeout_seconds > maxCheckTimeoutSeconds) {
          maxCheckTimeoutSeconds = chk.timeout_seconds;
        }
        validateCheckSpecEntry(card.checks[j], `card "${card.card_id}"`, card.card_id, errors);
      }
    }

    // Q1 write-scope overlap validation:
    // If `--workspace` is provided, reuse the exact filesystem-aware validator from manual-decisions.ts.
    if (input.workspace !== undefined) {
      let realWs: string | null = null;
      let candidateWs = input.workspace;
      if (!isNonEmptyAbsolutePath(candidateWs)) {
        const cwd = resolveVerifiedWorkingDirectory();
        if (cwd !== null) candidateWs = `${cwd}/${candidateWs}`;
      }
      if (isNonEmptyAbsolutePath(candidateWs)) {
        try {
          const resolved = resolveExistingPathPosixOrder(candidateWs);
          if (statSync(resolved).isDirectory() && !isPathInAnyRoot(resolved, effectiveForbidden)) {
            realWs = resolved;
          }
        } catch {
          realWs = null;
        }
      }
      if (realWs === null) {
        errors.push({
          code: "workspace_invalid",
          message: "Workspace directory does not exist, is not a directory, or lies inside a forbidden root.",
        });
      } else {
        const userHome = resolveUserHome(input.env);
        const rawMfHome = resolveMilestoneFlowHome(input.env, userHome);
        const mfHome = canonicalizeExistingOrParent(rawMfHome) ?? rawMfHome;
        const constraint = validateManualPlanConstraints(realWs, planSpec, mfHome, input.env, {
          readonlyStrict: true,
        });
        if (!constraint.ok) {
          if (!errors.some((e) => e.code === constraint.error)) {
            errors.push({
              code: constraint.error,
              message:
                constraint.error === "overlapping_write_scopes"
                  ? "Two or more write cards have overlapping allowed_paths (including symlink, hardlink, or case-insensitive aliases) in the target workspace."
                  : `Manual plan constraint failed: ${constraint.error}`,
            });
          }
        }
      }
    } else {
      // Standalone lexical Q1 overlap validation (no workspace required)
      let exactOverlapFound = false;
      let caseOverlapWarned = false;
      for (let i = 0; i < writeScopes.length; i += 1) {
        for (let j = i + 1; j < writeScopes.length; j += 1) {
          const a = writeScopes[i]!;
          const b = writeScopes[j]!;
          if (a.cardId === b.cardId) continue;
          if (segmentsOverlap(a.segs, b.segs, false)) {
            exactOverlapFound = true;
            errors.push({
              code: "overlapping_write_scopes",
              card_id: b.cardId,
              message: `Write scope "${b.raw}" on card "${b.cardId}" overlaps "${a.raw}" on card "${a.cardId}".`,
            });
          } else if (!caseOverlapWarned && segmentsOverlap(a.segs, b.segs, true)) {
            caseOverlapWarned = true;
            warnings.push(
              `Case-variant write scopes "${a.raw}" (${a.cardId}) and "${b.raw}" (${b.cardId}) will overlap on case-insensitive volumes (macOS/Windows); re-run with --workspace to verify on the target volume.`,
            );
          }
        }
      }
      void exactOverlapFound;
    }

    if (normalized.budget_limit_units === null) {
      warnings.push("budget_limit_units is omitted; setting an explicit integer cap is recommended for cost predictability.");
    } else if (normalized.budget_limit_units < writeCards) {
      warnings.push(
        `budget_limit_units (${normalized.budget_limit_units}) is smaller than write_cards (${writeCards}); some cards may not be claimable.`,
      );
    }

    if (totalChecks > 0 && (platform === "linux" || platform === "win32") && normalized.check_runtime === undefined) {
      warnings.push(
        `Plan defines ${totalChecks} check(s) on ${platform} without check_runtime.container_image; pass --check-image <repo@sha256:...> during review or add check_runtime to plan.json.`,
      );
    }
    if (maxCheckTimeoutSeconds > 300 && (normalized.check_runtime !== undefined || platform === "linux" || platform === "win32")) {
      warnings.push(
        `One or more checks declare timeout_seconds (${maxCheckTimeoutSeconds}s) above the container isolation cap (300s); container checks will clamp execution timeout to 300s.`,
      );
    }
  }

  const valid = errors.length === 0;
  const body = {
    action: "plan_validate",
    valid,
    plan_path: fileRes.realPath,
    plan_digest: normalized?.plan_digest ?? null,
    milestone_id: normalized?.milestone_id ?? null,
    summary:
      normalized !== null
        ? {
            packages: normalized.packages.length,
            cards: normalized.cards.length,
            write_cards: writeCards,
            read_cards: readCards,
            checks: totalChecks,
            budget_limit_units: normalized.budget_limit_units,
            has_check_runtime: normalized.check_runtime !== undefined,
          }
        : null,
    errors,
    warnings,
  };

  const outputGuardSecret = detectRawSecretInPlan(
    JSON.stringify({ ...body, plan_path: "" }),
  );
  if (outputGuardSecret !== null) {
    return buildSecretDetectedOutput(fileRes.realPath, outputGuardSecret);
  }

  return {
    exitCode: valid ? 0 : 2,
    stdout: `${JSON.stringify(body, null, 2)}\n`,
    stderr: valid ? "" : `milestone-flow plan validate: ${errors[0]?.code ?? "invalid"}\n`,
  };
}
