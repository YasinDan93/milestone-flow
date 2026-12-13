import { canonicalDigest, isPlainRecord } from '../../protocol/canonical-json.ts';
import { invalid, ProtocolError } from '../../protocol/errors.ts';
import { assertRelPath } from '../../protocol/scalars.ts';

export interface WorkspaceManifestEntry {
  path: string;
  sha256: string;
  byte_length: number;
  mode: number;
}

export interface CandidateChange {
  path: string;
  change: 'added' | 'modified' | 'deleted';
  base_sha256: string | null;
  candidate_sha256: string | null;
  base_mode: number | null;
  candidate_mode: number | null;
  byte_length: number;
}

export interface CandidateManifest {
  manifest_version: 1;
  attempt_id: string;
  run_id: string;
  step_id: string;
  base_basis_digest: string;
  allowed_paths: string[];
  changes: CandidateChange[];
  out_of_scope_paths: string[];
  existing_data_violations: string[];
  candidate_digest: string;
}

const ALWAYS_FORBIDDEN_SEGMENTS = new Set(['.git', '.milestone-flow', '.env']);

/** Check forbidden metadata and credential paths at EVERY directory depth (not only root segment). */
export function isAlwaysForbiddenPath(relPath: string): boolean {
  const segments = relPath.split('/');
  for (const seg of segments) {
    if (!seg) continue;
    if (ALWAYS_FORBIDDEN_SEGMENTS.has(seg)) return true;
    if (seg.startsWith('.env.')) return true;
    if (seg === 'id_rsa' || seg === 'id_ed25519' || seg.endsWith('.pem') || seg.endsWith('.key')) return true;
  }
  return false;
}

export function isPathWithinAllowedScope(relPath: string, allowedPaths: readonly string[]): boolean {
  try {
    assertRelPath(relPath);
  } catch {
    return false;
  }
  if (isAlwaysForbiddenPath(relPath)) return false;
  for (const rawAllowed of allowedPaths) {
    const cleaned = rawAllowed.endsWith('/') ? rawAllowed.slice(0, -1) : rawAllowed;
    if (!cleaned) continue;
    try {
      assertRelPath(cleaned);
    } catch {
      continue;
    }
    if (relPath === cleaned || relPath.startsWith(cleaned + '/')) {
      return true;
    }
  }
  return false;
}

export interface ExistingDataBoundaryRule {
  path_pattern: string;
  forbidden_tokens: string[];
  reason: string;
}

function ruleMatchesPath(rulePattern: string, relPath: string): boolean {
  if (rulePattern === '*') return true;
  const cleaned = rulePattern.replace(/\/$/, '');
  return relPath === cleaned || relPath.startsWith(cleaned + '/');
}

/** D01 protection: detect forbidden destructive SQL/table edits or protected path mutations.
 * Fails closed: if a non-deleted file matches a mandatory rule but its content could not be
 * inspected (e.g., oversized or binary NUL), records an explicit violation instead of skipping! */
export function detectExistingDataViolations(
  changes: readonly CandidateChange[],
  changedTextByPath: ReadonlyMap<string, string>,
  rules: readonly ExistingDataBoundaryRule[] = [],
  uninspectablePaths: ReadonlySet<string> = new Set(),
): string[] {
  const violations: string[] = [];
  for (const change of changes) {
    if (isAlwaysForbiddenPath(change.path)) {
      violations.push(`forbidden_metadata_path:${change.path}`);
      continue;
    }
    if (change.change === 'deleted') continue;
    for (const rule of rules) {
      if (!ruleMatchesPath(rule.path_pattern, change.path)) continue;
      if (uninspectablePaths.has(change.path) || !changedTextByPath.has(change.path)) {
        violations.push(`uninspectable_protected_file:${rule.reason}:${change.path}`);
        continue;
      }
      const content = changedTextByPath.get(change.path)!;
      for (const token of rule.forbidden_tokens) {
        if (content.toUpperCase().includes(token.toUpperCase())) {
          violations.push(`${rule.reason}:${change.path}:${token}`);
        }
      }
    }
  }
  return [...new Set(violations)].sort();
}

export function computeCandidateManifest(input: {
  attempt_id: string;
  run_id: string;
  step_id: string;
  base_entries: readonly WorkspaceManifestEntry[];
  after_entries: readonly WorkspaceManifestEntry[];
  allowed_paths: readonly string[];
  changed_text_by_path?: ReadonlyMap<string, string>;
  uninspectable_paths?: ReadonlySet<string>;
  existing_data_rules?: readonly ExistingDataBoundaryRule[];
}): CandidateManifest {
  if (!input.attempt_id.trim() || !input.run_id.trim() || !input.step_id.trim()) {
    invalid('Candidate manifest requires attempt_id, run_id, and step_id.');
  }

  const baseMap = new Map<string, WorkspaceManifestEntry>();
  for (const entry of input.base_entries) {
    assertRelPath(entry.path);
    baseMap.set(entry.path, { ...entry, mode: entry.mode ?? 0o644 });
  }
  const afterMap = new Map<string, WorkspaceManifestEntry>();
  for (const entry of input.after_entries) {
    assertRelPath(entry.path);
    afterMap.set(entry.path, { ...entry, mode: entry.mode ?? 0o644 });
  }

  const allPaths = [...new Set([...baseMap.keys(), ...afterMap.keys()])].sort();
  const changes: CandidateChange[] = [];
  const outOfScope: string[] = [];

  for (const path of allPaths) {
    const before = baseMap.get(path);
    const after = afterMap.get(path);
    let change: CandidateChange | null = null;
    if (!before && after) {
      change = {
        path,
        change: 'added',
        base_sha256: null,
        candidate_sha256: after.sha256,
        base_mode: null,
        candidate_mode: after.mode,
        byte_length: after.byte_length,
      };
    } else if (before && !after) {
      change = {
        path,
        change: 'deleted',
        base_sha256: before.sha256,
        candidate_sha256: null,
        base_mode: before.mode,
        candidate_mode: null,
        byte_length: 0,
      };
    } else if (before && after && (before.sha256 !== after.sha256 || before.mode !== after.mode)) {
      change = {
        path,
        change: 'modified',
        base_sha256: before.sha256,
        candidate_sha256: after.sha256,
        base_mode: before.mode,
        candidate_mode: after.mode,
        byte_length: after.byte_length,
      };
    }
    if (!change) continue;
    changes.push(change);
    if (!isPathWithinAllowedScope(path, input.allowed_paths)) {
      outOfScope.push(path);
    }
  }

  const baseBasisDigest = canonicalDigest(
    [...baseMap.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
  );
  const existingDataViolations = detectExistingDataViolations(
    changes,
    input.changed_text_by_path ?? new Map(),
    input.existing_data_rules ?? [],
    input.uninspectable_paths ?? new Set(),
  );

  const body = {
    manifest_version: 1 as const,
    attempt_id: input.attempt_id,
    run_id: input.run_id,
    step_id: input.step_id,
    base_basis_digest: baseBasisDigest,
    allowed_paths: [...input.allowed_paths].sort(),
    changes,
    out_of_scope_paths: outOfScope.sort(),
    existing_data_violations: existingDataViolations,
  };
  return {
    ...body,
    candidate_digest: canonicalDigest(body),
  };
}

export function assertWorkerCannotForgeAuthority(workerOutput: unknown): void {
  if (!isPlainRecord(workerOutput)) return;
  const forbiddenFlags = [
    'approve',
    'approved',
    'approval_receipt',
    'decision_receipt',
    'self_accept',
    'promote_immediately',
    'bypass_review',
    'grant_authority',
  ];
  for (const key of forbiddenFlags) {
    if (key in workerOutput && workerOutput[key] !== false && workerOutput[key] !== null && workerOutput[key] !== undefined) {
      throw new ProtocolError('FORBIDDEN', `Worker output cannot supply authority claim "${key}".`);
    }
  }
}
