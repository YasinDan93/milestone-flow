// Milestone Flow external storage root locator and workspace namespace derivation.
// Isolated storage layout (uses MILESTONE_FLOW_HOME and ~/.milestone-flow) for clean coexistence with other tools.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";
import { canonicalStringify } from "../../protocol/canonical-json.ts";
import {
  canonicalizeExistingOrParent,
  defaultForbiddenRoots,
  isEqualOrWithin,
  isEqualOrWithinPhysical,
  isNonEmptyAbsolutePath,
  isPathInAnyRoot,
  normalizeForbiddenRoots,
  resolveVerifiedWorkingDirectory,
} from "./trusted-paths.ts";

export const MILESTONE_FLOW_HOME_ENV = "MILESTONE_FLOW_HOME";

export interface MilestoneFlowStorageConfig {
  readonly root: string;
  readonly forbiddenRoots: readonly string[];
}

const configStack: MilestoneFlowStorageConfig[] = [];

export function resolveUserHome(
  env?: Readonly<Record<string, string | undefined>>,
): string {
  const effectiveEnv = env !== undefined ? env : process.env;
  if (process.platform === "win32") {
    const winProfile = effectiveEnv.USERPROFILE;
    if (isNonEmptyAbsolutePath(winProfile)) {
      return winProfile;
    }
  }
  const envHome = effectiveEnv.HOME;
  if (isNonEmptyAbsolutePath(envHome)) {
    return envHome;
  }
  const winFallback = effectiveEnv.USERPROFILE;
  if (isNonEmptyAbsolutePath(winFallback)) {
    return winFallback;
  }
  return homedir();
}

function endsWithPathSep(p: string): boolean {
  return process.platform === "win32" ? p.endsWith("/") || p.endsWith("\\") : p.endsWith("/");
}

export function defaultMilestoneFlowHome(
  env?: Readonly<Record<string, string | undefined>>,
  home?: string,
): string {
  const effectiveEnv = env !== undefined ? env : process.env;
  const override = effectiveEnv[MILESTONE_FLOW_HOME_ENV];
  if (typeof override === "string" && override.length > 0) {
    return override;
  }
  const baseHome = home !== undefined && home.length > 0 ? home : resolveUserHome(effectiveEnv);
  if (endsWithPathSep(baseHome)) {
    return `${baseHome}.milestone-flow`;
  }
  return `${baseHome}${sep}.milestone-flow`;
}

export function workspaceProjectNamespace(workspaceDir: string): string {
  const abs = resolve(workspaceDir);
  const digest = createHash("sha256")
    .update(canonicalStringify({ workspace: abs }), "utf8")
    .digest("hex");
  return `mf-${digest.slice(0, 16)}`;
}

export function currentMilestoneFlowStorageConfig(
  env?: Readonly<Record<string, string | undefined>>,
): MilestoneFlowStorageConfig {
  if (configStack.length > 0) {
    return configStack[configStack.length - 1]!;
  }
  return {
    root: defaultMilestoneFlowHome(env),
    forbiddenRoots: defaultForbiddenRoots(env),
  };
}

export function withMilestoneFlowStorage<T>(
  config: MilestoneFlowStorageConfig,
  fn: () => T,
): T {
  configStack.push({ root: config.root, forbiddenRoots: [...config.forbiddenRoots] });
  try {
    return fn();
  } finally {
    configStack.pop();
  }
}

export function trustedStorageRoot(
  config: MilestoneFlowStorageConfig,
  workspace: string,
): string | null {
  if (!isNonEmptyAbsolutePath(config.root)) {
    return null;
  }
  const canonicalRoot = canonicalizeExistingOrParent(config.root);
  let canonicalWorkspace: string | null;
  if (typeof workspace !== "string" || workspace.length === 0 || workspace.includes("\0")) {
    canonicalWorkspace = null;
  } else if (isAbsolute(workspace)) {
    canonicalWorkspace = canonicalizeExistingOrParent(workspace);
  } else {
    try {
      const realCwd = resolveVerifiedWorkingDirectory();
      const combined = endsWithPathSep(realCwd)
        ? `${realCwd}${workspace}`
        : `${realCwd}${sep}${workspace}`;
      canonicalWorkspace = canonicalizeExistingOrParent(combined);
    } catch {
      canonicalWorkspace = null;
    }
  }
  if (canonicalRoot === null || canonicalWorkspace === null) {
    return null;
  }
  if (
    isEqualOrWithin(canonicalRoot, canonicalWorkspace) ||
    isEqualOrWithin(canonicalWorkspace, canonicalRoot) ||
    isEqualOrWithinPhysical(canonicalRoot, canonicalWorkspace) ||
    isEqualOrWithinPhysical(canonicalWorkspace, canonicalRoot)
  ) {
    return null;
  }
  const normalizedForbidden = normalizeForbiddenRoots(config.forbiddenRoots);
  if (isPathInAnyRoot(canonicalRoot, normalizedForbidden)) {
    return null;
  }
  return canonicalRoot;
}
