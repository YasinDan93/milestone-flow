import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { dirname, join, sep } from 'node:path';
import type Database from 'better-sqlite3';
import { isAlwaysForbiddenPath, type CandidateManifest } from '../domain/execution/workspace.ts';
import { resolveExistingPathPosixOrder } from '../host/shared/trusted-paths.ts';
import { ProtocolError } from '../protocol/errors.ts';
import { assertRelPath } from '../protocol/scalars.ts';
import { atomic } from '../storage/project-store.ts';
import { recordCloseoutFact } from './closeout.ts';
import {
  runDeterministicCheck,
  type CheckCommandSpec,
  type CheckRunResult,
  type CheckSandboxOptions,
} from './verification.ts';
import { withControlPlaneWriteLockAsync } from './write-coordinator.ts';

interface PromotionPayloadEntry {
  path: string;
  change: 'added' | 'modified' | 'deleted';
  base_sha256: string | null;
  candidate_sha256: string | null;
  base_mode: number | null;
  candidate_mode: number | null;
  candidate_b64: string | null;
  preimage_b64: string | null;
}

export interface PromotedFileSnapshot {
  path: string;
  present: boolean;
  sha256: string | null;
  mode: number | null;
}

export interface PromotionResult {
  promotion_id: string;
  phase: 'committed' | 'conflicted';
  conflict_paths: string[];
  promoted_paths: string[];
  invalidated_cards: string[];
  invalidated_packages: string[];
}

export interface PackageIntegrationResult {
  integration_id: string;
  package_id: string;
  status: 'passed' | 'failed' | 'invalidated';
  missing_cards: string[];
  checks: CheckRunResult[];
}

/** Persist a durable verification receipt bound to (run_id, attempt_id, candidate_digest).
 * Promotion requires resolving a matching passed row from `verification_receipts`. */
export function recordVerificationReceipt(
  project_db: Database.Database,
  input: {
    verification_id: string;
    run_id: string;
    attempt_id: string;
    candidate_digest: string;
    passed: boolean;
    summary?: string | null;
  },
): void {
  project_db
    .prepare(
      `INSERT OR REPLACE INTO verification_receipts(verification_id, run_id, attempt_id, candidate_digest, passed, summary, recorded_at)
       VALUES(?,?,?,?,?,?,?)`,
    )
    .run(
      input.verification_id,
      input.run_id,
      input.attempt_id,
      input.candidate_digest,
      input.passed ? 1 : 0,
      input.summary ?? null,
      new Date().toISOString(),
    );
}

function sha256Buffer(buf: Buffer): string {
  return 'sha256:' + createHash('sha256').update(buf).digest('hex');
}

function readDiskState(absPath: string): { present: boolean; sha256: string | null; mode: number | null; buf: Buffer | null } {
  if (!existsSync(absPath)) {
    return { present: false, sha256: null, mode: null, buf: null };
  }
  const st = lstatSync(absPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new ProtocolError('FORBIDDEN', `Target is a symlink or non-regular file: ${absPath}`);
  }
  const buf = readFileSync(absPath);
  return { present: true, sha256: sha256Buffer(buf), mode: st.mode & 0o777, buf };
}

function fsyncDirectory(dirPath: string): void {
  const fd = openSync(dirPath, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeFileAtomicallySynced(targetPath: string, bytes: Buffer, mode: number): void {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  const tmp = `${targetPath}.mf-promote-${randomUUID()}.tmp`;
  const fd = openSync(tmp, 'wx', mode);
  try {
    let written = 0;
    while (written < bytes.length) {
      written += writeSync(fd, bytes, written, bytes.length - written);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(tmp, mode);
  renameSync(tmp, targetPath);
  fsyncDirectory(dir);
}

function resolveContainedPath(formalReal: string, relPath: string): string {
  assertRelPath(relPath);
  if (isAlwaysForbiddenPath(relPath)) {
    throw new ProtocolError('FORBIDDEN', `Cannot promote forbidden path: ${relPath}`);
  }
  const target = join(formalReal, relPath);
  const segments = relPath.split('/');
  let cur = formalReal;
  for (let i = 0; i < segments.length; i++) {
    cur = join(cur, segments[i]!);
    if (existsSync(cur)) {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new ProtocolError('FORBIDDEN', `Symlink encountered during promotion: ${relPath}`);
      }
      const real = resolveExistingPathPosixOrder(cur);
      if (real !== formalReal && !real.startsWith(formalReal + sep)) {
        throw new ProtocolError('FORBIDDEN', `Resolved path escapes formal root: ${relPath}`);
      }
    }
  }
  return target;
}

function matchesState(
  disk: { present: boolean; sha256: string | null; mode: number | null },
  sha: string | null,
  mode: number | null,
): boolean {
  if (sha === null) return !disk.present;
  if (!disk.present || disk.sha256 !== sha) return false;
  if (mode !== null && disk.mode !== mode) return false;
  return true;
}

function reconcileAndApplyEntries(
  formalReal: string,
  entries: readonly PromotionPayloadEntry[],
  afterEachFile?: (path: string, index: number) => void,
): { applied: string[]; conflicts: string[] } {
  const preConflicts: string[] = [];
  for (const entry of entries) {
    const target = resolveContainedPath(formalReal, entry.path);
    const disk = readDiskState(target);
    const isDesired = matchesState(disk, entry.candidate_sha256, entry.candidate_mode);
    const isBase = matchesState(disk, entry.base_sha256, entry.base_mode);
    if (!isDesired && !isBase) preConflicts.push(entry.path);
  }
  if (preConflicts.length > 0) {
    // Also report any entry that already matched desired (from a prior partial run) so callers can invalidate!
    const alreadyOnDisk = entries
      .filter((e) => !preConflicts.includes(e.path) && matchesState(readDiskState(resolveContainedPath(formalReal, e.path)), e.candidate_sha256, e.candidate_mode))
      .map((e) => e.path);
    return { applied: alreadyOnDisk, conflicts: preConflicts };
  }

  const applied: string[] = [];
  const runtimeConflicts: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const target = resolveContainedPath(formalReal, entry.path);
    const disk = readDiskState(target);
    if (matchesState(disk, entry.candidate_sha256, entry.candidate_mode)) {
      applied.push(entry.path);
      continue;
    }
    if (!matchesState(disk, entry.base_sha256, entry.base_mode)) {
      runtimeConflicts.push(entry.path);
      continue;
    }

    if (entry.change === 'deleted') {
      if (existsSync(target)) {
        rmSync(target, { force: true });
        fsyncDirectory(dirname(target));
      }
    } else {
      const bytes = Buffer.from(entry.candidate_b64 ?? '', 'base64');
      if (entry.candidate_sha256 && sha256Buffer(bytes) !== entry.candidate_sha256) {
        throw new ProtocolError('EVIDENCE_INVALID', `Promotion payload digest mismatch for ${entry.path}.`);
      }
      const mode = entry.candidate_mode ?? 0o644;
      writeFileAtomicallySynced(target, bytes, mode);
    }
    applied.push(entry.path);
    afterEachFile?.(entry.path, i);
  }
  return { applied, conflicts: runtimeConflicts };
}

/** Verify run intent, non-fenced writer, active step ownership, AND durable passed verification receipt! */
function assertAttemptEligibleForPromotion(
  project_db: Database.Database,
  run_id: string,
  step_id: string,
  attempt_id: string,
  receipt_id: string,
  candidate_digest: string,
): void {
  const runRow = project_db.prepare('SELECT intent FROM runs WHERE run_id=?').get(run_id) as { intent: string } | undefined;
  if (!runRow || runRow.intent !== 'running') {
    throw new ProtocolError('FORBIDDEN', `Cannot promote while run intent is ${runRow?.intent ?? 'missing'}.`);
  }
  const fenced = project_db
    .prepare('SELECT 1 FROM usage_classifications WHERE attempt_id=? AND writer_fenced=1')
    .get(attempt_id);
  if (fenced) {
    throw new ProtocolError('STALE_ATTEMPT', 'Writer-fenced / discarded attempt cannot promote.');
  }
  const vr = project_db
    .prepare('SELECT passed, candidate_digest FROM verification_receipts WHERE verification_id=? AND run_id=? AND attempt_id=?')
    .get(receipt_id, run_id, attempt_id) as { passed: number; candidate_digest: string } | undefined;
  if (!vr || vr.passed !== 1 || vr.candidate_digest !== candidate_digest) {
    throw new ProtocolError('EVIDENCE_INVALID', 'Promotion requires a durable passed verification_receipt matching this attempt and candidate_digest.');
  }
  const attempt = project_db
    .prepare('SELECT status, step_id FROM attempts WHERE run_id=? AND attempt_id=?')
    .get(run_id, attempt_id) as { status: string; step_id: string } | undefined;
  if (!attempt || attempt.step_id !== step_id || attempt.status !== 'active') {
    throw new ProtocolError('STALE_ATTEMPT', `Attempt ${attempt_id} is not active for promotion (status: ${attempt?.status ?? 'missing'}).`);
  }
  const step = project_db
    .prepare('SELECT active_attempt_id, lifecycle FROM steps WHERE run_id=? AND node_id=?')
    .get(run_id, step_id) as { active_attempt_id: string | null; lifecycle: string } | undefined;
  if (!step || step.active_attempt_id !== attempt_id || step.lifecycle !== 'running') {
    throw new ProtocolError('STALE_ATTEMPT', `Attempt ${attempt_id} does not currently own running step ${step_id}.`);
  }
}

/** Deterministically evaluate pending AND unclaimed-ready step preconditions (`dependencies` -> completion checkpoint,
 * `promotions` -> promotion checkpoint), backfill durable completion checkpoints for historical completed read-only steps
 * (NEVER promotion checkpoints!), and flag impossible read-only promotion requirements as
 * `definition_conflict:promotion_required_on_readonly_predecessor:<ids>` consistently across restarts & upgrades (B1)! */
export function evaluatePendingStepPreconditionsInTx(
  project_db: Database.Database,
  run_id: string,
): { unlocked: string[]; conflicted: string[]; demoted: string[]; backfilled_read_completions: string[] } {
  const allSteps = project_db
    .prepare('SELECT node_id, mode, lifecycle, active_attempt_id, disposition, dependencies, promotions FROM steps WHERE run_id=?')
    .all(run_id) as Array<{
    node_id: string;
    mode: string;
    lifecycle: string;
    active_attempt_id: string | null;
    disposition: string | null;
    dependencies: string;
    promotions: string;
  }>;
  if (allSteps.length === 0) {
    return { unlocked: [], conflicted: [], demoted: [], backfilled_read_completions: [] };
  }

  const modeByNode = new Map(allSteps.map((s) => [s.node_id, s.mode]));
  const hasCheckpoints = Boolean(
    project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='step_checkpoints'").get(),
  );
  const doneComp = new Set<string>(
    hasCheckpoints
      ? (project_db
          .prepare("SELECT node_id FROM step_checkpoints WHERE run_id=? AND kind='completion'")
          .all(run_id) as Array<{ node_id: string }>).map((r) => r.node_id)
      : [],
  );
  const doneProm = new Set<string>(
    hasCheckpoints
      ? (project_db
          .prepare("SELECT node_id FROM step_checkpoints WHERE run_id=? AND kind='promotion'")
          .all(run_id) as Array<{ node_id: string }>).map((r) => r.node_id)
      : [],
  );

  // Backfill missing durable completion checkpoints for historical upgraded read-only steps that already completed
  // under an earlier release (e.g. 8337cda). NEVER backfill a `promotion` checkpoint for a read-only step!
  const backfilledReadCompletions: string[] = [];
  if (hasCheckpoints) {
    const runMeta = project_db
      .prepare('SELECT project_id FROM runs WHERE run_id=? LIMIT 1')
      .get(run_id) as { project_id: string } | undefined;
    const hasAttempts = Boolean(
      project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='attempts'").get(),
    );
    const hasVerif = Boolean(
      project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='verification_receipts'").get(),
    );
    const now = new Date().toISOString();
    for (const s of allSteps) {
      if (s.mode !== 'read' || s.lifecycle !== 'completed' || doneComp.has(s.node_id)) continue;
      let completedAttId: string | null = null;
      if (hasAttempts) {
        const att = project_db
          .prepare("SELECT attempt_id FROM attempts WHERE run_id=? AND step_id=? AND status='completed' ORDER BY created_at DESC LIMIT 1")
          .get(run_id, s.node_id) as { attempt_id: string } | undefined;
        if (att) completedAttId = att.attempt_id;
      }
      const hasDurableProof = s.disposition === 'read_step_completed' || completedAttId !== null;
      if (!hasDurableProof || !runMeta) continue;
      let receiptId: string | null = null;
      if (hasVerif && completedAttId) {
        const vr = project_db
          .prepare('SELECT verification_id FROM verification_receipts WHERE run_id=? AND attempt_id=? AND passed=1 ORDER BY recorded_at DESC LIMIT 1')
          .get(run_id, completedAttId) as { verification_id: string } | undefined;
        if (vr) receiptId = vr.verification_id;
      }
      const attId = completedAttId ?? `legacy-read-${s.node_id}`;
      project_db
        .prepare(
          `INSERT OR IGNORE INTO step_checkpoints(run_id, node_id, kind, attempt_id, receipt_id, recorded_at)
           VALUES(?,?,'completion',?,?,?)`,
        )
        .run(run_id, s.node_id, attId, receiptId ?? `legacy-read-receipt:${attId}`, now);
      doneComp.add(s.node_id);
      backfilledReadCompletions.push(s.node_id);
    }
  }

  const candidateSteps = allSteps.filter(
    (s) => s.lifecycle === 'pending' || (s.lifecycle === 'ready' && s.active_attempt_id === null),
  );
  const unlocked: string[] = [];
  const conflicted: string[] = [];
  const demoted: string[] = [];
  for (const s of candidateSteps) {
    let deps: string[] = [];
    let proms: string[] = [];
    try { deps = JSON.parse(s.dependencies) as string[]; } catch { deps = []; }
    try { proms = JSON.parse(s.promotions) as string[]; } catch { proms = []; }

    // Any step declaring a promotion checkpoint from a `mode='read'` predecessor can NEVER be satisfied:
    // keep it explicitly blocked with a deterministic definition conflict across restarts & upgrades!
    const readonlyProms = proms.filter((p) => modeByNode.get(p) === 'read');
    if (readonlyProms.length > 0) {
      project_db
        .prepare(
          "UPDATE steps SET lifecycle='blocked', disposition=? WHERE run_id=? AND node_id=? AND active_attempt_id IS NULL AND lifecycle IN ('pending','ready')",
        )
        .run(`definition_conflict:promotion_required_on_readonly_predecessor:${readonlyProms.join(',')}`, run_id, s.node_id);
      conflicted.push(s.node_id);
      continue;
    }

    const satisfied = deps.every((d) => doneComp.has(d)) && proms.every((p) => doneProm.has(p));
    if (s.lifecycle === 'pending' && satisfied) {
      project_db
        .prepare("UPDATE steps SET lifecycle='ready', disposition=NULL WHERE run_id=? AND node_id=? AND lifecycle='pending'")
        .run(run_id, s.node_id);
      unlocked.push(s.node_id);
    } else if (s.lifecycle === 'ready' && !satisfied) {
      // Upgraded or pre-marked `ready` unclaimed step missing required completion/promotion checkpoints:
      // demote back to `pending` so it CANNOT be claimed until all required checkpoints exist!
      project_db
        .prepare("UPDATE steps SET lifecycle='pending', disposition='waiting_missing_preconditions' WHERE run_id=? AND node_id=? AND lifecycle='ready' AND active_attempt_id IS NULL")
        .run(run_id, s.node_id);
      demoted.push(s.node_id);
    }
  }
  return { unlocked, conflicted, demoted, backfilled_read_completions: backfilledReadCompletions };
}

/** Shared atomic finalizer used by BOTH normal promoteCandidate AND recoverPendingPromotions:
 * Re-verifies eligibility INSIDE the committing transaction, commits promotion + card_acceptances +
 * attempt completion + step completion + BOTH completion & promotion checkpoints in ONE atomic commit! */
function finalizeCommittedPromotion(input: {
  project_db: Database.Database;
  promotion_id: string;
  run_id: string;
  step_id: string;
  card_id: string;
  package_id: string;
  attempt_id: string;
  receipt_id: string;
  candidate_digest: string;
  entries: readonly PromotionPayloadEntry[];
  dependency_edges?: ReadonlyArray<{ card_id: string; depends_on: string }>;
}): { invalidated_cards: string[]; invalidated_packages: string[] } {
  const committedAt = new Date().toISOString();
  const touchedPaths = input.entries.map((e) => e.path);
  const expectedFiles: PromotedFileSnapshot[] = input.entries.map((e) => ({
    path: e.path,
    present: e.change !== 'deleted',
    sha256: e.candidate_sha256,
    mode: e.candidate_mode,
  }));

  let invalidated: { invalidated_cards: string[]; invalidated_packages: string[] } = {
    invalidated_cards: [],
    invalidated_packages: [],
  };

  atomic(input.project_db, () => {
    // Re-check ALL eligibility invariants inside the committing transaction so a concurrent
    // pause or discard during file application can NEVER commit an accepted card!
    assertAttemptEligibleForPromotion(
      input.project_db,
      input.run_id,
      input.step_id,
      input.attempt_id,
      input.receipt_id,
      input.candidate_digest,
    );

    input.project_db
      .prepare("UPDATE promotions SET phase='committed', conflict_paths_json='[]', applied_paths_json=?, updated_at=? WHERE promotion_id=?")
      .run(JSON.stringify(touchedPaths), committedAt, input.promotion_id);

    invalidated = invalidateAffectedAcceptancesInTx({
      project_db: input.project_db,
      run_id: input.run_id,
      modified_paths: touchedPaths,
      dependency_edges: input.dependency_edges ?? [],
      exclude_card_id: input.card_id,
      reason: `shared_file_updated_by:${input.card_id}`,
      now: committedAt,
    });

    input.project_db
      .prepare(
        `INSERT INTO card_acceptances(run_id, card_id, step_id, package_id, attempt_id, promotion_id, candidate_digest, touched_paths_json, expected_files_json, status, invalidated_reason, accepted_at, invalidated_at)
         VALUES(?,?,?,?,?,?,?,?,?,'accepted',NULL,?,NULL)
         ON CONFLICT(run_id, card_id) DO UPDATE SET
           step_id=excluded.step_id,
           package_id=excluded.package_id,
           attempt_id=excluded.attempt_id,
           promotion_id=excluded.promotion_id,
           candidate_digest=excluded.candidate_digest,
           touched_paths_json=excluded.touched_paths_json,
           expected_files_json=excluded.expected_files_json,
           status='accepted',
           invalidated_reason=NULL,
           accepted_at=excluded.accepted_at,
           invalidated_at=NULL`,
      )
      .run(
        input.run_id,
        input.card_id,
        input.step_id,
        input.package_id,
        input.attempt_id,
        input.promotion_id,
        input.candidate_digest,
        JSON.stringify(touchedPaths),
        JSON.stringify(expectedFiles),
        committedAt,
      );

    // Complete attempt, step, and BOTH completion + promotion checkpoints in the exact same transaction!
    input.project_db.prepare("UPDATE attempts SET status='completed' WHERE attempt_id=? AND status='active'").run(input.attempt_id);
    input.project_db
      .prepare("UPDATE steps SET lifecycle='completed', active_attempt_id=NULL, disposition='promoted' WHERE run_id=? AND node_id=? AND active_attempt_id=?")
      .run(input.run_id, input.step_id, input.attempt_id);
    input.project_db
      .prepare(
        `INSERT OR REPLACE INTO step_checkpoints(run_id, node_id, kind, attempt_id, receipt_id, recorded_at)
         VALUES(?,?,'completion',?,?,?)`,
      )
      .run(input.run_id, input.step_id, input.attempt_id, input.receipt_id, committedAt);
    input.project_db
      .prepare(
        `INSERT OR REPLACE INTO step_checkpoints(run_id, node_id, kind, attempt_id, receipt_id, recorded_at)
         VALUES(?,?,'promotion',?,?,?)`,
      )
      .run(input.run_id, input.step_id, input.attempt_id, input.receipt_id, committedAt);

    // Unlock any pending successor steps whose dependencies ('completion') and required promotions ('promotion') are now ALL satisfied!
    evaluatePendingStepPreconditionsInTx(input.project_db, input.run_id);
  });

  return invalidated;
}

export function promoteCandidate(input: {
  project_db: Database.Database;
  formal_root: string;
  run_id: string;
  step_id: string;
  card_id: string;
  package_id: string;
  attempt_id: string;
  receipt_id: string;
  manifest: CandidateManifest;
  files_by_path: ReadonlyMap<string, Buffer>;
  modes_by_path?: ReadonlyMap<string, number>;
  dependency_edges?: ReadonlyArray<{ card_id: string; depends_on: string }>;
  afterFileWrite?: (path: string, index: number) => void;
}): PromotionResult {
  if (input.manifest.out_of_scope_paths.length > 0 || input.manifest.existing_data_violations.length > 0) {
    throw new ProtocolError('FORBIDDEN', 'Refusing to promote candidate with out-of-scope paths or existing-data violations.');
  }

  // Exact idempotent replay ONLY when an identical promotion is already committed with matching card_acceptance!
  const existing = input.project_db
    .prepare('SELECT promotion_id, phase FROM promotions WHERE run_id=? AND attempt_id=? AND candidate_digest=?')
    .get(input.run_id, input.attempt_id, input.manifest.candidate_digest) as
    | { promotion_id: string; phase: string }
    | undefined;
  if (existing && existing.phase === 'committed') {
    const ca = input.project_db
      .prepare('SELECT promotion_id FROM card_acceptances WHERE run_id=? AND card_id=?')
      .get(input.run_id, input.card_id) as { promotion_id: string } | undefined;
    if (ca?.promotion_id === existing.promotion_id) {
      return {
        promotion_id: existing.promotion_id,
        phase: 'committed',
        conflict_paths: [],
        promoted_paths: input.manifest.changes.map((c) => c.path),
        invalidated_cards: [],
        invalidated_packages: [],
      };
    }
  }

  assertAttemptEligibleForPromotion(
    input.project_db,
    input.run_id,
    input.step_id,
    input.attempt_id,
    input.receipt_id,
    input.manifest.candidate_digest,
  );

  const formalReal = resolveExistingPathPosixOrder(input.formal_root);
  const payloadEntries: PromotionPayloadEntry[] = [];
  const conflictPaths: string[] = [];

  for (const change of input.manifest.changes) {
    const target = resolveContainedPath(formalReal, change.path);
    const disk = readDiskState(target);
    const desiredMode = change.change === 'deleted' ? null : (change.candidate_mode ?? input.modes_by_path?.get(change.path) ?? disk.mode ?? 0o644);
    const baseMode = change.base_mode ?? (change.base_sha256 ? disk.mode : null);

    const isDesired = matchesState(disk, change.candidate_sha256, desiredMode);
    const isBase = matchesState(disk, change.base_sha256, baseMode);
    if (!isDesired && !isBase) {
      conflictPaths.push(change.path);
    }

    let candidateBuf: Buffer | null = null;
    if (change.change !== 'deleted') {
      candidateBuf = input.files_by_path.get(change.path) ?? null;
      if (!candidateBuf) {
        throw new ProtocolError('EVIDENCE_INVALID', `Missing candidate file bytes for ${change.path}.`);
      }
      if (change.candidate_sha256 && sha256Buffer(candidateBuf) !== change.candidate_sha256) {
        throw new ProtocolError('EVIDENCE_INVALID', `Candidate bytes digest mismatch for ${change.path}.`);
      }
    }

    payloadEntries.push({
      path: change.path,
      change: change.change,
      base_sha256: change.base_sha256,
      candidate_sha256: change.candidate_sha256,
      base_mode: baseMode,
      candidate_mode: desiredMode,
      candidate_b64: candidateBuf ? candidateBuf.toString('base64') : null,
      preimage_b64: disk.buf ? disk.buf.toString('base64') : null,
    });
  }

  const promotionId = existing?.promotion_id ?? randomUUID();
  const now = new Date().toISOString();

  if (conflictPaths.length > 0) {
    atomic(input.project_db, () => {
      if (existing) {
        input.project_db
          .prepare("UPDATE promotions SET phase='conflicted', conflict_paths_json=?, updated_at=? WHERE promotion_id=?")
          .run(JSON.stringify(conflictPaths), now, promotionId);
      } else {
        input.project_db
          .prepare(
            `INSERT INTO promotions(promotion_id, run_id, step_id, card_id, package_id, attempt_id, receipt_id, candidate_digest, manifest_json, payload_json, phase, conflict_paths_json, applied_paths_json, updated_at)
             VALUES(?,?,?,?,?,?,?,?,?,?,'conflicted',?,'[]',?)`,
          )
          .run(
            promotionId, input.run_id, input.step_id, input.card_id, input.package_id, input.attempt_id, input.receipt_id,
            input.manifest.candidate_digest, JSON.stringify(input.manifest), JSON.stringify(payloadEntries), JSON.stringify(conflictPaths), now,
          );
      }
      input.project_db.prepare("UPDATE steps SET disposition='path_conflict' WHERE run_id=? AND node_id=?").run(input.run_id, input.step_id);
    });
    return {
      promotion_id: promotionId,
      phase: 'conflicted',
      conflict_paths: conflictPaths,
      promoted_paths: [],
      invalidated_cards: [],
      invalidated_packages: [],
    };
  }

  atomic(input.project_db, () => {
    assertAttemptEligibleForPromotion(
      input.project_db,
      input.run_id,
      input.step_id,
      input.attempt_id,
      input.receipt_id,
      input.manifest.candidate_digest,
    );
    if (!existing) {
      input.project_db
        .prepare(
          `INSERT INTO promotions(promotion_id, run_id, step_id, card_id, package_id, attempt_id, receipt_id, candidate_digest, manifest_json, payload_json, phase, conflict_paths_json, applied_paths_json, updated_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,'applying','[]','[]',?)`,
        )
        .run(
          promotionId, input.run_id, input.step_id, input.card_id, input.package_id, input.attempt_id, input.receipt_id,
          input.manifest.candidate_digest, JSON.stringify(input.manifest), JSON.stringify(payloadEntries), now,
        );
    } else {
      input.project_db.prepare("UPDATE promotions SET phase='applying', updated_at=? WHERE promotion_id=?").run(now, promotionId);
    }
  });

  const applyRes = reconcileAndApplyEntries(formalReal, payloadEntries, input.afterFileWrite);
  if (applyRes.conflicts.length > 0) {
    const conflictNow = new Date().toISOString();
    let invalidated: { invalidated_cards: string[]; invalidated_packages: string[] } = { invalidated_cards: [], invalidated_packages: [] };
    atomic(input.project_db, () => {
      input.project_db
        .prepare("UPDATE promotions SET phase='conflicted', conflict_paths_json=?, applied_paths_json=?, updated_at=? WHERE promotion_id=?")
        .run(JSON.stringify(applyRes.conflicts), JSON.stringify(applyRes.applied), conflictNow, promotionId);
      input.project_db.prepare("UPDATE steps SET disposition='path_conflict' WHERE run_id=? AND node_id=?").run(input.run_id, input.step_id);
      if (applyRes.applied.length > 0) {
        // Any file already written before a later conflict invalidates overlapping acceptances immediately!
        invalidated = invalidateAffectedAcceptancesInTx({
          project_db: input.project_db,
          run_id: input.run_id,
          modified_paths: applyRes.applied,
          dependency_edges: input.dependency_edges ?? [],
          reason: `partial_conflicted_promotion:${promotionId}`,
          now: conflictNow,
        });
      }
    });
    return {
      promotion_id: promotionId,
      phase: 'conflicted',
      conflict_paths: applyRes.conflicts,
      promoted_paths: applyRes.applied,
      invalidated_cards: invalidated.invalidated_cards,
      invalidated_packages: invalidated.invalidated_packages,
    };
  }

  const invalidated = finalizeCommittedPromotion({
    project_db: input.project_db,
    promotion_id: promotionId,
    run_id: input.run_id,
    step_id: input.step_id,
    card_id: input.card_id,
    package_id: input.package_id,
    attempt_id: input.attempt_id,
    receipt_id: input.receipt_id,
    candidate_digest: input.manifest.candidate_digest,
    entries: payloadEntries,
    ...(input.dependency_edges ? { dependency_edges: input.dependency_edges } : {}),
  });

  return {
    promotion_id: promotionId,
    phase: 'committed',
    conflict_paths: [],
    promoted_paths: applyRes.applied,
    invalidated_cards: invalidated.invalidated_cards,
    invalidated_packages: invalidated.invalidated_packages,
  };
}

export function recoverPendingPromotions(
  project_db: Database.Database,
  run_id: string,
  formal_root: string,
  dependency_edges: ReadonlyArray<{ card_id: string; depends_on: string }> = [],
): { completed_ids: string[]; conflicted_ids: string[]; rolled_back_ids: string[] } {
  const formalReal = resolveExistingPathPosixOrder(formal_root);
  const rows = project_db
    .prepare(
      `SELECT promotion_id, step_id, card_id, package_id, attempt_id, receipt_id, candidate_digest, payload_json, phase
       FROM promotions WHERE run_id=? AND phase IN ('prepared','applying')`,
    )
    .all(run_id) as {
      promotion_id: string;
      step_id: string;
      card_id: string;
      package_id: string;
      attempt_id: string;
      receipt_id: string;
      candidate_digest: string;
      payload_json: string;
      phase: string;
    }[];

  const completedIds: string[] = [];
  const conflictedIds: string[] = [];
  const rolledBackIds: string[] = [];

  for (const row of rows) {
    const now = new Date().toISOString();
    if (row.phase === 'prepared') {
      project_db.prepare("UPDATE promotions SET phase='rolled_back', updated_at=? WHERE promotion_id=?").run(now, row.promotion_id);
      rolledBackIds.push(row.promotion_id);
      continue;
    }

    try {
      assertAttemptEligibleForPromotion(project_db, run_id, row.step_id, row.attempt_id, row.receipt_id, row.candidate_digest);
    } catch {
      project_db
        .prepare("UPDATE promotions SET phase='conflicted', conflict_paths_json=?, updated_at=? WHERE promotion_id=?")
        .run(JSON.stringify(['attempt_ineligible_at_recovery']), now, row.promotion_id);
      conflictedIds.push(row.promotion_id);
      continue;
    }

    const entries = JSON.parse(row.payload_json) as PromotionPayloadEntry[];
    const applyRes = reconcileAndApplyEntries(formalReal, entries);
    if (applyRes.conflicts.length > 0) {
      atomic(project_db, () => {
        project_db
          .prepare("UPDATE promotions SET phase='conflicted', conflict_paths_json=?, applied_paths_json=?, updated_at=? WHERE promotion_id=?")
          .run(JSON.stringify(applyRes.conflicts), JSON.stringify(applyRes.applied), now, row.promotion_id);
        project_db.prepare("UPDATE steps SET disposition='path_conflict' WHERE run_id=? AND node_id=?").run(run_id, row.step_id);
        if (applyRes.applied.length > 0) {
          invalidateAffectedAcceptancesInTx({
            project_db,
            run_id,
            modified_paths: applyRes.applied,
            dependency_edges,
            reason: `partial_conflicted_recovery:${row.promotion_id}`,
            now,
          });
        }
      });
      conflictedIds.push(row.promotion_id);
      continue;
    }

    finalizeCommittedPromotion({
      project_db,
      promotion_id: row.promotion_id,
      run_id,
      step_id: row.step_id,
      card_id: row.card_id,
      package_id: row.package_id,
      attempt_id: row.attempt_id,
      receipt_id: row.receipt_id,
      candidate_digest: row.candidate_digest,
      entries,
      dependency_edges,
    });
    completedIds.push(row.promotion_id);
  }

  return { completed_ids: completedIds, conflicted_ids: conflictedIds, rolled_back_ids: rolledBackIds };
}

function invalidateAffectedAcceptancesInTx(input: {
  project_db: Database.Database;
  run_id: string;
  modified_paths: readonly string[];
  dependency_edges: ReadonlyArray<{ card_id: string; depends_on: string }>;
  exclude_card_id?: string;
  reason: string;
  now: string;
}): { invalidated_cards: string[]; invalidated_packages: string[] } {
  const modifiedSet = new Set(input.modified_paths);
  const rows = input.project_db
    .prepare("SELECT card_id, step_id, package_id, touched_paths_json FROM card_acceptances WHERE run_id=? AND status='accepted'")
    .all(input.run_id) as { card_id: string; step_id: string; package_id: string; touched_paths_json: string }[];

  const affectedCards = new Set<string>();
  const cardToPackage = new Map<string, string>();
  const cardToStep = new Map<string, string>();

  for (const r of rows) {
    cardToPackage.set(r.card_id, r.package_id);
    cardToStep.set(r.card_id, r.step_id);
    if (r.card_id === input.exclude_card_id) continue;
    const touched = JSON.parse(r.touched_paths_json) as string[];
    if (touched.some((p) => modifiedSet.has(p))) {
      affectedCards.add(r.card_id);
    }
  }

  let grew = true;
  while (grew) {
    grew = false;
    for (const edge of input.dependency_edges) {
      if (affectedCards.has(edge.depends_on) && !affectedCards.has(edge.card_id) && edge.card_id !== input.exclude_card_id) {
        affectedCards.add(edge.card_id);
        grew = true;
      }
    }
  }

  const affectedPackages = new Set<string>();
  for (const cardId of affectedCards) {
    const pkg = cardToPackage.get(cardId);
    if (pkg) affectedPackages.add(pkg);
  }

  for (const cardId of affectedCards) {
    input.project_db
      .prepare("UPDATE card_acceptances SET status='invalidated', invalidated_reason=?, invalidated_at=? WHERE run_id=? AND card_id=?")
      .run(input.reason, input.now, input.run_id, cardId);
    const stepId = cardToStep.get(cardId) ?? cardId;
    input.project_db.prepare('DELETE FROM step_checkpoints WHERE run_id=? AND node_id=?').run(input.run_id, stepId);
    input.project_db
      .prepare("UPDATE steps SET lifecycle='ready', active_attempt_id=NULL, disposition='invalidated_revalidation_required' WHERE run_id=? AND node_id=?")
      .run(input.run_id, stepId);
  }
  for (const pkgId of affectedPackages) {
    input.project_db
      .prepare("UPDATE package_integrations SET status='invalidated', invalidated_reason=? WHERE run_id=? AND package_id=? AND status='passed'")
      .run(input.reason, input.run_id, pkgId);
  }

  return {
    invalidated_cards: [...affectedCards].sort(),
    invalidated_packages: [...affectedPackages].sort(),
  };
}

export function invalidateAffectedAcceptances(input: {
  project_db: Database.Database;
  run_id: string;
  modified_paths: readonly string[];
  dependency_edges: ReadonlyArray<{ card_id: string; depends_on: string }>;
  reason: string;
}): { invalidated_cards: string[]; invalidated_packages: string[] } {
  const now = new Date().toISOString();
  return atomic(input.project_db, () => invalidateAffectedAcceptancesInTx({ ...input, now }));
}

function verifyCardsMatchLiveDisk(
  formalReal: string,
  cards: ReadonlyArray<{ card_id: string; expected_files_json: string }>,
): string[] {
  const driftedPaths: string[] = [];
  for (const card of cards) {
    const files = JSON.parse(card.expected_files_json) as PromotedFileSnapshot[];
    for (const f of files) {
      const disk = readDiskState(resolveContainedPath(formalReal, f.path));
      if (!matchesState(disk, f.present ? f.sha256 : null, f.present ? f.mode : null)) {
        driftedPaths.push(f.path);
      }
    }
  }
  return [...new Set(driftedPaths)].sort();
}

/** Package-level integration verification:
 * - Requires non-empty `direct_card_ids` AND non-empty `checks`.
 * - Verifies EVERY direct card's promoted files still match live disk BEFORE AND AFTER checks!
 * - Always enforces `mode: 'readOnly'` AND denies `.milestone-flow` & `.git` inside Seatbelt! */
export async function evaluatePackageIntegration(input: {
  project_db: Database.Database;
  run_id: string;
  package_id: string;
  direct_card_ids: readonly string[];
  formal_root: string;
  checks: readonly CheckCommandSpec[];
  check_sandbox?: CheckSandboxOptions;
  control_root?: string | null;
}): Promise<PackageIntegrationResult> {
  const lockRoot = input.control_root ?? input.check_sandbox?.control_root ?? null;
  if (input.direct_card_ids.length === 0) {
    throw new ProtocolError('INVALID_ARGUMENT', 'Package integration requires at least one direct card.');
  }
  if (input.checks.length === 0) {
    throw new ProtocolError('INVALID_ARGUMENT', 'Package integration requires at least one executable integration check.');
  }

  const formalReal = resolveExistingPathPosixOrder(input.formal_root);
  const readAcceptedRows = () =>
    input.project_db
      .prepare("SELECT card_id, candidate_digest, expected_files_json FROM card_acceptances WHERE run_id=? AND package_id=? AND status='accepted'")
      .all(input.run_id, input.package_id) as { card_id: string; candidate_digest: string; expected_files_json: string }[];

  const beforeRows = readAcceptedRows();
  const beforeMap = new Map(beforeRows.map((r) => [r.card_id, r.candidate_digest]));
  const missingBefore = input.direct_card_ids.filter((id) => !beforeMap.has(id));
  const integrationId = randomUUID();
  const recordedAt = new Date().toISOString();

  if (missingBefore.length > 0) {
    await withControlPlaneWriteLockAsync(lockRoot, async () => {
      atomic(input.project_db, () => {
        input.project_db
          .prepare(
            `INSERT INTO package_integrations(integration_id, run_id, package_id, card_digests_json, check_results_json, status, invalidated_reason, recorded_at)
             VALUES(?,?,?,?,?,'failed',?,?)`,
          )
          .run(
            integrationId,
            input.run_id,
            input.package_id,
            JSON.stringify(Object.fromEntries(beforeMap)),
            '[]',
            `missing_accepted_cards:${missingBefore.join(',')}`,
            recordedAt,
          );
      });
    });
    return {
      integration_id: integrationId,
      package_id: input.package_id,
      status: 'failed',
      missing_cards: missingBefore,
      checks: [],
    };
  }

  const directBeforeRows = beforeRows.filter((r) => input.direct_card_ids.includes(r.card_id));
  const driftBefore = verifyCardsMatchLiveDisk(formalReal, directBeforeRows);
  if (driftBefore.length > 0) {
    await withControlPlaneWriteLockAsync(lockRoot, async () => {
      atomic(input.project_db, () => {
        input.project_db
          .prepare(
            `INSERT INTO package_integrations(integration_id, run_id, package_id, card_digests_json, check_results_json, status, invalidated_reason, recorded_at)
             VALUES(?,?,?,?,?,'invalidated',?,?)`,
          )
          .run(
            integrationId,
            input.run_id,
            input.package_id,
            JSON.stringify(Object.fromEntries(beforeMap)),
            '[]',
            `formal_files_drifted_before_integration:${driftBefore.join(',')}`,
            recordedAt,
          );
      });
    });
    return {
      integration_id: integrationId,
      package_id: input.package_id,
      status: 'invalidated',
      missing_cards: [],
      checks: [],
    };
  }

  // Spread caller options FIRST, then strictly enforce readOnly + protected service path denials!
  const effectiveSandbox: CheckSandboxOptions = {
    ...(input.check_sandbox ?? {}),
    mode: 'readOnly',
    denied_read_paths: [
      join(formalReal, '.milestone-flow'),
      join(formalReal, '.git'),
      ...(input.check_sandbox?.denied_read_paths ?? []),
    ],
  };

  const checkResults: CheckRunResult[] = [];
  for (const check of input.checks) {
    checkResults.push(await runDeterministicCheck(formalReal, check, effectiveSandbox));
  }
  const checksPassed = checkResults.every((r) => r.passed);

  const finalStatus = await withControlPlaneWriteLockAsync(lockRoot, async () => {
    const status = atomic(input.project_db, (): 'passed' | 'failed' | 'invalidated' => {
      const afterRows = readAcceptedRows();
      const afterMap = new Map(afterRows.map((r) => [r.card_id, r.candidate_digest]));
      const digestsDrifted = input.direct_card_ids.some((id) => afterMap.get(id) !== beforeMap.get(id));
      const diskDrifted = verifyCardsMatchLiveDisk(formalReal, directBeforeRows).length > 0;
      const computed: 'passed' | 'failed' | 'invalidated' =
        !checksPassed ? 'failed' : digestsDrifted || diskDrifted ? 'invalidated' : 'passed';
      input.project_db
        .prepare(
          `INSERT INTO package_integrations(integration_id, run_id, package_id, card_digests_json, check_results_json, status, invalidated_reason, recorded_at)
           VALUES(?,?,?,?,?,?,?,?)`,
        )
        .run(
          integrationId,
          input.run_id,
          input.package_id,
          JSON.stringify(Object.fromEntries(beforeMap)),
          JSON.stringify(checkResults),
          computed,
          digestsDrifted || diskDrifted ? 'card_or_file_changed_during_integration' : null,
          new Date().toISOString(),
        );
      return computed;
    });

    // Automatically record durable technical_check closeout fact bound to this real integration & exact card digests!
    const hasCloseoutTable = Boolean(
      input.project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_closeout_facts'").get(),
    );
    const hasRunIdTable = Boolean(
      input.project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='run_identities'").get(),
    );
    if (hasCloseoutTable && hasRunIdTable) {
      const ri = input.project_db
        .prepare('SELECT project_id, milestone_id FROM run_identities WHERE run_id=?')
        .get(input.run_id) as { project_id: string; milestone_id: string } | undefined;
      if (ri) {
        recordCloseoutFact({
          project_db: input.project_db,
          run_id: input.run_id,
          project_id: ri.project_id,
          milestone_id: ri.milestone_id,
          fact_kind: 'technical_check',
          outcome: status === 'passed' ? 'passed' : 'failed',
          summary: `Package ${input.package_id} integration ${status}`,
          evidence: {
            integration_id: integrationId,
            package_id: input.package_id,
            card_digests: Object.fromEntries(beforeMap),
            status,
          },
        });
      }
    }
    return status;
  });

  return {
    integration_id: integrationId,
    package_id: input.package_id,
    status: finalStatus,
    missing_cards: [],
    checks: checkResults,
  };
}
