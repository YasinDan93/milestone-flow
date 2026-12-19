import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { resolveExistingPathPosixOrder } from '../host/shared/trusted-paths.ts';
import { canonicalDigest, canonicalStringify } from '../protocol/canonical-json.ts';
import { ProtocolError } from '../protocol/errors.ts';
import { assertRelPath } from '../protocol/scalars.ts';
import { atomic } from '../storage/project-store.ts';
import { publishCloseoutSnapshot } from './closeout.ts';
import type { PromotedFileSnapshot } from './promotion.ts';

export const DEFAULT_ACCEPTANCE_TTL_SECONDS = 7 * 24 * 60 * 60;

export interface AcceptancePresentation {
  presentation_id: string;
  run_id: string;
  project_id: string;
  milestone_id: string;
  challenge_id: string;
  candidate_digest: string;
  scope_paths: string[];
  expected_packages: string[];
  expires_at: string;
  status: 'presented' | 'accepted' | 'changes_requested' | 'stale';
}

export interface IssuedOwnerReceipt {
  receipt_id: string;
  challenge_id: string;
  candidate_digest: string;
  decision: 'accept' | 'changes_requested';
  verified_actor_ref: string;
  verified_session_ref: string;
  reopen_card_ids: string[];
  feedback_text: string | null;
  issued_at: string;
  expires_at: string;
}

export interface AcceptanceEvaluationResult {
  presentation_id: string;
  status: 'accepted' | 'changes_requested' | 'candidate_stale';
  run_intent: string;
  reopened_steps: string[];
  invalidated_cards: string[];
  invalidated_packages: string[];
  requires_re_presentation: boolean;
  closeout_snapshot_digest?: string | null;
}

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function readLiveSnapshot(formalRoot: string, scopePaths: readonly string[]): PromotedFileSnapshot[] {
  const formalReal = resolveExistingPathPosixOrder(formalRoot);
  const sortedPaths = [...new Set(scopePaths)].sort(compareCodeUnit);
  const entriesByPath = new Map<string, PromotedFileSnapshot>();

  const recordRegularFile = (relPath: string, absPath: string, mode: number) => {
    const bytes = readFileSync(absPath);
    const sha256 = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
    entriesByPath.set(relPath, { path: relPath, present: true, sha256, mode: mode & 0o777 });
  };

  const walkDirectory = (dirRel: string, dirAbs: string) => {
    const names = readdirSync(dirAbs).sort(compareCodeUnit);
    for (const name of names) {
      const childRel = `${dirRel}/${name}`;
      const childAbs = join(dirAbs, name);
      const childSt = lstatSync(childAbs);
      if (childSt.isSymbolicLink()) {
        throw new ProtocolError('FORBIDDEN', `Non-regular file or symlink in acceptance scope: ${childRel}`);
      }
      if (childSt.isDirectory()) {
        walkDirectory(childRel, childAbs);
      } else if (childSt.isFile()) {
        recordRegularFile(childRel, childAbs, childSt.mode);
      } else {
        throw new ProtocolError('FORBIDDEN', `Non-regular file or symlink in acceptance scope: ${childRel}`);
      }
    }
  };

  for (const relPath of sortedPaths) {
    assertRelPath(relPath);
    const segments = relPath.split('/');
    let curAbs = formalReal;
    let blockedByFileAncestor = false;
    for (let i = 0; i < segments.length - 1; i += 1) {
      curAbs = join(curAbs, segments[i]!);
      let ancSt;
      try {
        ancSt = lstatSync(curAbs);
      } catch {
        break;
      }
      if (ancSt.isSymbolicLink()) {
        throw new ProtocolError('FORBIDDEN', `Non-regular file or symlink in acceptance scope: ${relPath}`);
      }
      if (!ancSt.isDirectory()) {
        if (ancSt.isFile()) {
          blockedByFileAncestor = true;
          break;
        }
        throw new ProtocolError('FORBIDDEN', `Non-regular file or symlink in acceptance scope: ${relPath}`);
      }
    }
    const abs = join(formalReal, relPath);
    if (blockedByFileAncestor || !existsSync(abs)) {
      if (!entriesByPath.has(relPath)) {
        entriesByPath.set(relPath, { path: relPath, present: false, sha256: null, mode: null });
      }
      continue;
    }
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) {
      throw new ProtocolError('FORBIDDEN', `Non-regular file or symlink in acceptance scope: ${relPath}`);
    }
    if (st.isDirectory()) {
      walkDirectory(relPath, abs);
    } else if (st.isFile()) {
      recordRegularFile(relPath, abs, st.mode);
    } else {
      throw new ProtocolError('FORBIDDEN', `Non-regular file or symlink in acceptance scope: ${relPath}`);
    }
  }

  return [...entriesByPath.values()].sort((a, b) => compareCodeUnit(a.path, b.path));
}

export function computeLiveCandidateDigest(formalRoot: string, scopePaths: readonly string[]): string {
  const entries = readLiveSnapshot(formalRoot, scopePaths);
  return canonicalDigest({ version: 2, entries });
}

function deriveRequiredPackages(project_db: Database.Database, run_id: string, callerPackages?: readonly string[]): string[] {
  const runRow = project_db.prepare('SELECT frozen_body FROM runs WHERE run_id=?').get(run_id) as { frozen_body: string } | undefined;
  const required = new Set<string>(callerPackages ?? []);
  if (runRow) {
    try {
      const frozen = JSON.parse(runRow.frozen_body) as { packages?: string[] };
      if (Array.isArray(frozen.packages)) {
        for (const p of frozen.packages) if (typeof p === 'string' && p.trim()) required.add(p.trim());
      }
    } catch { /* ignore */ }
  }
  const cardPkgs = project_db
    .prepare('SELECT DISTINCT package_id FROM card_acceptances WHERE run_id=?')
    .all(run_id) as { package_id: string }[];
  for (const row of cardPkgs) required.add(row.package_id);
  return [...required].sort();
}

function assertAllPackagesCurrentlyIntegrated(project_db: Database.Database, run_id: string, expectedPackages: readonly string[]): void {
  const acceptedCards = project_db
    .prepare("SELECT package_id, card_id, candidate_digest FROM card_acceptances WHERE run_id=? AND status='accepted'")
    .all(run_id) as { package_id: string; card_id: string; candidate_digest: string }[];

  for (const pkgId of expectedPackages) {
    const latest = project_db
      .prepare('SELECT status, card_digests_json FROM package_integrations WHERE run_id=? AND package_id=? ORDER BY recorded_at DESC, rowid DESC LIMIT 1')
      .get(run_id, pkgId) as { status: string; card_digests_json: string } | undefined;
    if (!latest || latest.status !== 'passed') {
      throw new ProtocolError('FORBIDDEN', `Package integration for ${pkgId} has not passed.`);
    }
    const pkgCards = acceptedCards.filter((c) => c.package_id === pkgId);
    if (pkgCards.length > 0) {
      const recordedDigests = JSON.parse(latest.card_digests_json) as Record<string, string>;
      const currentDigests = Object.fromEntries(pkgCards.map((c) => [c.card_id, c.candidate_digest]));
      if (canonicalStringify(recordedDigests) !== canonicalStringify(currentDigests)) {
        throw new ProtocolError('CONFLICT', `Package integration for ${pkgId} does not match current accepted card digests.`);
      }
    }
  }
}

/** Present the final milestone candidate for genuine human acceptance.
 * Derives required package membership from BOTH frozen run & durable `card_acceptances` so no package
 * can be omitted, verifies every package integration matches current accepted card digests, and
 * confirms live files match durable promoted snapshots before creating the presentation! */
export function presentFinalCandidate(input: {
  project_db: Database.Database;
  run_id: string;
  project_id: string;
  milestone_id: string;
  formal_root: string;
  expected_package_ids?: readonly string[];
  scope_paths?: readonly string[];
  challenge_ttl_seconds?: number;
}): AcceptancePresentation {
  const run = input.project_db.prepare('SELECT intent FROM runs WHERE run_id=?').get(input.run_id) as { intent: string } | undefined;
  if (!run) throw new ProtocolError('INVALID_ARGUMENT', 'Run does not exist.');
  if (run.intent === 'completed') {
    throw new ProtocolError('CONFLICT', 'Completed run is terminal and cannot be re-presented.');
  }
  if (run.intent !== 'running') {
    throw new ProtocolError('FORBIDDEN', `Cannot present final candidate while run intent is ${run.intent}.`);
  }

  const incompleteSteps = input.project_db
    .prepare("SELECT node_id, lifecycle FROM steps WHERE run_id=? AND lifecycle <> 'completed'")
    .all(input.run_id) as { node_id: string; lifecycle: string }[];
  if (incompleteSteps.length > 0) {
    throw new ProtocolError(
      'FORBIDDEN',
      `Cannot present milestone candidate with incomplete/blocked steps: ${incompleteSteps.map((s) => `${s.node_id}(${s.lifecycle})`).join(', ')}`,
    );
  }

  const expectedPackages = deriveRequiredPackages(input.project_db, input.run_id, input.expected_package_ids);
  if (expectedPackages.length === 0) {
    throw new ProtocolError('INVALID_ARGUMENT', 'Final candidate presentation requires at least one package.');
  }

  assertAllPackagesCurrentlyIntegrated(input.project_db, input.run_id, expectedPackages);

  const cardRows = input.project_db
    .prepare("SELECT package_id, expected_files_json FROM card_acceptances WHERE run_id=? AND status='accepted' ORDER BY accepted_at ASC, rowid ASC")
    .all(input.run_id) as { package_id: string; expected_files_json: string }[];

  const promotedByPath = new Map<string, PromotedFileSnapshot>();
  for (const row of cardRows) {
    const files = JSON.parse(row.expected_files_json) as PromotedFileSnapshot[];
    for (const f of files) promotedByPath.set(f.path, f);
  }

  const scopePaths = [...new Set([...promotedByPath.keys(), ...(input.scope_paths ?? [])])].sort();
  if (scopePaths.length === 0) {
    throw new ProtocolError('INVALID_ARGUMENT', 'Final candidate presentation requires at least one covered path.');
  }

  const liveEntries = readLiveSnapshot(input.formal_root, scopePaths);
  const liveByPath = new Map<string, PromotedFileSnapshot>(liveEntries.map((e) => [e.path, e]));
  for (const [expectedPath, expected] of promotedByPath) {
    const live = liveByPath.get(expectedPath);
    if (
      !live ||
      live.present !== expected.present ||
      live.sha256 !== expected.sha256 ||
      (expected.mode !== null && live.mode !== expected.mode)
    ) {
      throw new ProtocolError(
        'VERSION_CONFLICT',
        `Live repository file "${expectedPath}" drifted from promoted integrated bytes; re-verify before presenting.`,
      );
    }
  }

  const candidateDigest = canonicalDigest({ version: 2, entries: liveEntries });
  const presentationId = randomUUID();
  const challengeId = randomUUID();
  const createdAt = new Date().toISOString();
  const expiresAt = new Date(
    Date.now() + (input.challenge_ttl_seconds ?? DEFAULT_ACCEPTANCE_TTL_SECONDS) * 1000,
  ).toISOString();

  atomic(input.project_db, () => {
    input.project_db
      .prepare("UPDATE acceptance_presentations SET status='stale', decided_at=? WHERE run_id=? AND status='presented'")
      .run(createdAt, input.run_id);

    input.project_db
      .prepare(
        "UPDATE runs SET wait_reason=NULL WHERE run_id=? AND wait_reason IN ('candidate_reverification_required', 'candidate_reverification_in_progress')",
      )
      .run(input.run_id);

    input.project_db
      .prepare(
        `INSERT INTO acceptance_presentations(
           presentation_id, run_id, project_id, milestone_id, challenge_id, candidate_digest,
           scope_paths_json, expected_packages_json, expected_files_json, expires_at,
           status, decision_receipt_id, feedback_text, created_at, decided_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,'presented',NULL,NULL,?,NULL)`,
      )
      .run(
        presentationId,
        input.run_id,
        input.project_id,
        input.milestone_id,
        challengeId,
        candidateDigest,
        JSON.stringify(scopePaths),
        JSON.stringify(expectedPackages),
        JSON.stringify(liveEntries),
        expiresAt,
        createdAt,
      );
  });

  return {
    presentation_id: presentationId,
    run_id: input.run_id,
    project_id: input.project_id,
    milestone_id: input.milestone_id,
    challenge_id: challengeId,
    candidate_digest: candidateDigest,
    scope_paths: scopePaths,
    expected_packages: expectedPackages,
    expires_at: expiresAt,
    status: 'presented',
  };
}

export interface ExpiredPresentationRenewalResult {
  expired_presentation_id: string;
  expired_challenge_id: string;
  run_id: string;
  milestone_id: string;
  renewed_presentation: AcceptancePresentation | null;
  requires_reverification: boolean;
  disposition: 'renewed' | 'candidate_reverification_required' | 'skipped';
  error: string | null;
}

/** Verify expired `status='presented'` acceptance presentations when the Owner opens the acceptance
 * page or requests an explicit refresh (NEVER run automatically in background ticks — D12):
 * - Re-verifies ALL authorized scope files (existence, content SHA-256, file mode) and overall `candidate_digest`.
 * - If exact match: marks old row `stale` and re-issues ONE fresh 7-day presentation (0 model calls).
 * - If any file or digest drifted: marks old row `stale`, issues NO new challenge, and routes the run
 *   into `candidate_reverification_required`! */
export function refreshExpiredPresentationsIfNeeded(input: {
  project_db: Database.Database;
  project_id: string;
  formal_root: string;
  run_id?: string | null;
  challenge_ttl_seconds?: number;
}): ExpiredPresentationRenewalResult[] {
  const hasTable = Boolean(
    input.project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='acceptance_presentations'").get(),
  );
  if (!hasTable) return [];

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const rows = (
    input.run_id
      ? input.project_db
          .prepare(
            `SELECT presentation_id, run_id, project_id, milestone_id, challenge_id, candidate_digest,
                    scope_paths_json, expected_packages_json, expected_files_json, expires_at
             FROM acceptance_presentations
             WHERE project_id=? AND run_id=? AND status='presented'
             ORDER BY created_at ASC`,
          )
          .all(input.project_id, input.run_id)
      : input.project_db
          .prepare(
            `SELECT presentation_id, run_id, project_id, milestone_id, challenge_id, candidate_digest,
                    scope_paths_json, expected_packages_json, expected_files_json, expires_at
             FROM acceptance_presentations
             WHERE project_id=? AND status='presented'
             ORDER BY created_at ASC`,
          )
          .all(input.project_id)
  ) as Array<{
    presentation_id: string;
    run_id: string;
    project_id: string;
    milestone_id: string;
    challenge_id: string;
    candidate_digest: string;
    scope_paths_json: string;
    expected_packages_json: string;
    expected_files_json: string;
    expires_at: string;
  }>;

  const results: ExpiredPresentationRenewalResult[] = [];
  for (const row of rows) {
    const expMs = Date.parse(row.expires_at);
    if (!Number.isFinite(expMs) || expMs > nowMs) continue;

    const alreadyActive = input.project_db
      .prepare(
        `SELECT presentation_id, status, expires_at
         FROM acceptance_presentations
         WHERE run_id=? AND presentation_id <> ? AND status IN ('accepted','presented')`,
      )
      .all(row.run_id, row.presentation_id) as Array<{ presentation_id: string; status: string; expires_at: string }>;
    const hasAccepted = alreadyActive.some((p) => p.status === 'accepted');
    const hasFreshPresented = alreadyActive.some((p) => p.status === 'presented' && Date.parse(p.expires_at) > nowMs);

    const runRow = input.project_db
      .prepare('SELECT intent FROM runs WHERE run_id=? LIMIT 1')
      .get(row.run_id) as { intent: string } | undefined;

    if (hasAccepted || hasFreshPresented || !runRow || runRow.intent !== 'running') {
      atomic(input.project_db, () => {
        input.project_db
          .prepare("UPDATE acceptance_presentations SET status='stale', decided_at=? WHERE presentation_id=? AND status='presented'")
          .run(nowIso, row.presentation_id);
      });
      results.push({
        expired_presentation_id: row.presentation_id,
        expired_challenge_id: row.challenge_id,
        run_id: row.run_id,
        milestone_id: row.milestone_id,
        renewed_presentation: null,
        requires_reverification: false,
        disposition: 'skipped',
        error: hasAccepted ? 'run_already_accepted' : hasFreshPresented ? 'fresh_presentation_exists' : `run_intent_${runRow?.intent ?? 'missing'}`,
      });
      continue;
    }

    try {
      const scopePaths = JSON.parse(row.scope_paths_json) as string[];
      const expectedPackages = JSON.parse(row.expected_packages_json) as string[];
      const originalExpectedFiles = JSON.parse(row.expected_files_json) as PromotedFileSnapshot[];

      // EXPIRY-EXACT-CANDIDATE (P1): Verify the FULL original presented candidate (BOTH promoted modified
      // files AND authorized-but-unmodified scope files — existence, content SHA-256, AND file mode!)
      // and confirm exact equality with the expired presentation's `candidate_digest` BEFORE issuing
      // a fresh challenge! Any drift on ANY included file blocks renewal and requires re-verification!
      const liveCheckEntries = readLiveSnapshot(input.formal_root, scopePaths);
      const originalByPath = new Map(originalExpectedFiles.map((e) => [e.path, e]));
      if (originalByPath.size !== liveCheckEntries.length) {
        throw new ProtocolError(
          'VERSION_CONFLICT',
          'candidate_drifted_requires_reverification:original_scope_file_count_mismatch',
        );
      }
      for (const live of liveCheckEntries) {
        const orig = originalByPath.get(live.path);
        if (!orig) {
          throw new ProtocolError(
            'VERSION_CONFLICT',
            `candidate_drifted_requires_reverification:missing_original_entry:${live.path}`,
          );
        }
        if (live.present !== orig.present || live.sha256 !== orig.sha256 || live.mode !== orig.mode) {
          throw new ProtocolError(
            'VERSION_CONFLICT',
            `candidate_drifted_requires_reverification:file_changed:${live.path}`,
          );
        }
      }
      const recomputedOriginalDigest = canonicalDigest({ version: 2, entries: liveCheckEntries });
      if (recomputedOriginalDigest !== row.candidate_digest) {
        throw new ProtocolError(
          'VERSION_CONFLICT',
          `candidate_drifted_requires_reverification:candidate_digest_mismatch:${recomputedOriginalDigest}!=${row.candidate_digest}`,
        );
      }

      const fresh = presentFinalCandidate({
        project_db: input.project_db,
        run_id: row.run_id,
        project_id: row.project_id,
        milestone_id: row.milestone_id,
        formal_root: input.formal_root,
        expected_package_ids: expectedPackages,
        scope_paths: scopePaths,
        ...(input.challenge_ttl_seconds !== undefined ? { challenge_ttl_seconds: input.challenge_ttl_seconds } : {}),
      });
      if (fresh.candidate_digest !== row.candidate_digest) {
        atomic(input.project_db, () => {
          input.project_db
            .prepare("UPDATE acceptance_presentations SET status='stale', decided_at=? WHERE presentation_id=?")
            .run(nowIso, fresh.presentation_id);
        });
        throw new ProtocolError(
          'VERSION_CONFLICT',
          `candidate_drift_requires_reverification:presented_digest_mismatch:${fresh.candidate_digest}!=${row.candidate_digest}`,
        );
      }
      results.push({
        expired_presentation_id: row.presentation_id,
        expired_challenge_id: row.challenge_id,
        run_id: row.run_id,
        milestone_id: row.milestone_id,
        renewed_presentation: fresh,
        requires_reverification: false,
        disposition: 'renewed',
        error: null,
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      atomic(input.project_db, () => {
        input.project_db
          .prepare("UPDATE acceptance_presentations SET status='stale', decided_at=? WHERE presentation_id=? AND status='presented'")
          .run(nowIso, row.presentation_id);
        input.project_db
          .prepare("UPDATE runs SET wait_reason='candidate_reverification_required' WHERE run_id=? AND intent='running'")
          .run(row.run_id);
      });
      results.push({
        expired_presentation_id: row.presentation_id,
        expired_challenge_id: row.challenge_id,
        run_id: row.run_id,
        milestone_id: row.milestone_id,
        renewed_presentation: null,
        requires_reverification: true,
        disposition: 'candidate_reverification_required',
        error: errMsg,
      });
    }
  }
  return results;
}

/** Trusted service-side decision receiver: binds exact decision, candidate_digest,
 * AND for `changes_requested` binds the Owner's chosen `reopen_card_ids` and `feedback_text`! */
export function recordTrustedAcceptanceDecision(input: {
  project_db: Database.Database;
  challenge_id: string;
  decision: 'accept' | 'changes_requested';
  verified_actor_ref: string;
  verified_session_ref: string;
  reopen_card_ids?: readonly string[];
  feedback_text?: string | null;
}): IssuedOwnerReceipt {
  if (!input.verified_actor_ref?.trim() || !input.verified_session_ref?.trim()) {
    throw new ProtocolError('FORBIDDEN', 'Trusted Owner actor and session references are required.');
  }
  const pres = input.project_db
    .prepare('SELECT run_id, challenge_id, candidate_digest, expires_at, status FROM acceptance_presentations WHERE challenge_id=?')
    .get(input.challenge_id) as
    | { run_id: string; challenge_id: string; candidate_digest: string; expires_at: string; status: string }
    | undefined;
  if (!pres || pres.status !== 'presented') {
    throw new ProtocolError('FORBIDDEN', 'No active presentation matches challenge_id.');
  }
  const nowMs = Date.now();
  if (Date.parse(pres.expires_at) <= nowMs) {
    throw new ProtocolError('FORBIDDEN', 'Acceptance challenge has expired.');
  }

  const boundTargets = [...new Set(input.reopen_card_ids ?? [])].sort();
  if (input.decision === 'changes_requested' && boundTargets.length === 0) {
    throw new ProtocolError('INVALID_ARGUMENT', 'A changes_requested decision must explicitly bind at least one target card/step ID.');
  }

  const receiptId = randomUUID();
  const issuedAt = new Date(nowMs).toISOString();

  input.project_db
    .prepare(
      `INSERT INTO acceptance_decision_receipts(receipt_id, challenge_id, candidate_digest, decision, verified_actor_ref, verified_session_ref, reopen_card_ids_json, feedback_text, issued_at, expires_at, consumed_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,NULL)`,
    )
    .run(
      receiptId,
      pres.challenge_id,
      pres.candidate_digest,
      input.decision,
      input.verified_actor_ref,
      input.verified_session_ref,
      JSON.stringify(boundTargets),
      input.feedback_text ?? null,
      issuedAt,
      pres.expires_at,
    );

  return {
    receipt_id: receiptId,
    challenge_id: pres.challenge_id,
    candidate_digest: pres.candidate_digest,
    decision: input.decision,
    verified_actor_ref: input.verified_actor_ref,
    verified_session_ref: input.verified_session_ref,
    reopen_card_ids: boundTargets,
    feedback_text: input.feedback_text ?? null,
    issued_at: issuedAt,
    expires_at: pres.expires_at,
  };
}

/** Evaluate a service-issued Owner receipt atomically against the exact presented candidate.
 * Uses ONLY the receipt-bound decision, target IDs, and feedback, plus durable graph closure from `steps.dependencies`. */
export function evaluateAcceptance(input: {
  project_db: Database.Database;
  presentation_id: string;
  decision_receipt_id: string;
  formal_root: string;
}): AcceptanceEvaluationResult {
  if (!input.decision_receipt_id || !input.decision_receipt_id.trim()) {
    throw new ProtocolError('FORBIDDEN', 'A trusted service-issued decision_receipt_id is required.');
  }

  const pres = input.project_db
    .prepare('SELECT * FROM acceptance_presentations WHERE presentation_id=?')
    .get(input.presentation_id) as
    | {
        presentation_id: string;
        run_id: string;
        project_id: string;
        milestone_id: string;
        challenge_id: string;
        candidate_digest: string;
        scope_paths_json: string;
        expected_packages_json: string;
        expires_at: string;
        status: string;
      }
    | undefined;
  if (!pres) throw new ProtocolError('INVALID_ARGUMENT', 'Acceptance presentation not found.');

  const scopePaths = JSON.parse(pres.scope_paths_json) as string[];
  const expectedPackages = deriveRequiredPackages(
    input.project_db,
    pres.run_id,
    JSON.parse(pres.expected_packages_json) as string[],
  );
  const liveDigest = computeLiveCandidateDigest(input.formal_root, scopePaths);

  const evalResult = atomic(input.project_db, (): AcceptanceEvaluationResult => {
    const now = new Date().toISOString();
    const nowMs = Date.parse(now);

    const run = input.project_db.prepare('SELECT intent FROM runs WHERE run_id=?').get(pres.run_id) as { intent: string } | undefined;
    if (!run) throw new ProtocolError('INVALID_ARGUMENT', 'Associated run not found.');
    if (run.intent === 'completed') {
      throw new ProtocolError('CONFLICT', 'Completed run is terminal and cannot be reopened.');
    }
    if (run.intent !== 'running') {
      throw new ProtocolError('FORBIDDEN', `Cannot apply acceptance decision while run intent is ${run.intent}.`);
    }

    const freshPres = input.project_db
      .prepare('SELECT status, expires_at FROM acceptance_presentations WHERE presentation_id=?')
      .get(pres.presentation_id) as { status: string; expires_at: string };
    if (freshPres.status !== 'presented') {
      throw new ProtocolError('CONFLICT', `Acceptance presentation is already ${freshPres.status}.`);
    }
    if (Date.parse(freshPres.expires_at) <= nowMs) {
      input.project_db.prepare("UPDATE acceptance_presentations SET status='stale', decided_at=? WHERE presentation_id=?").run(now, pres.presentation_id);
      throw new ProtocolError('FORBIDDEN', 'Acceptance presentation has expired.');
    }

    const receipt = input.project_db
      .prepare('SELECT * FROM acceptance_decision_receipts WHERE receipt_id=?')
      .get(input.decision_receipt_id) as
      | {
          receipt_id: string;
          challenge_id: string;
          candidate_digest: string;
          decision: 'accept' | 'changes_requested';
          reopen_card_ids_json: string;
          feedback_text: string | null;
          expires_at: string;
          consumed_at: string | null;
        }
      | undefined;
    if (!receipt || receipt.challenge_id !== pres.challenge_id || receipt.candidate_digest !== pres.candidate_digest) {
      throw new ProtocolError('FORBIDDEN', 'Decision receipt is absent, unverified, or does not bind this presentation.');
    }
    if (receipt.consumed_at !== null) {
      throw new ProtocolError('CONFLICT', 'Decision receipt has already been consumed.');
    }
    if (Date.parse(receipt.expires_at) <= nowMs) {
      throw new ProtocolError('FORBIDDEN', 'Decision receipt has expired.');
    }

    if (liveDigest !== pres.candidate_digest) {
      input.project_db
        .prepare("UPDATE acceptance_presentations SET status='stale', decided_at=? WHERE presentation_id=?")
        .run(now, pres.presentation_id);
      return {
        presentation_id: pres.presentation_id,
        status: 'candidate_stale',
        run_intent: run.intent,
        reopened_steps: [],
        invalidated_cards: [],
        invalidated_packages: [],
        requires_re_presentation: true,
      };
    }

    assertAllPackagesCurrentlyIntegrated(input.project_db, pres.run_id, expectedPackages);

    const consumed = input.project_db
      .prepare('UPDATE acceptance_decision_receipts SET consumed_at=? WHERE receipt_id=? AND consumed_at IS NULL')
      .run(now, receipt.receipt_id);
    if (consumed.changes !== 1) {
      throw new ProtocolError('CONFLICT', 'Decision receipt consumed concurrently.');
    }

    if (receipt.decision === 'accept') {
      input.project_db
        .prepare("UPDATE acceptance_presentations SET status='accepted', decision_receipt_id=?, feedback_text=?, decided_at=? WHERE presentation_id=?")
        .run(receipt.receipt_id, receipt.feedback_text ?? null, now, pres.presentation_id);
      input.project_db
        .prepare("UPDATE runs SET intent='completed', wait_reason=NULL WHERE run_id=? AND intent='running'")
        .run(pres.run_id);
      return {
        presentation_id: pres.presentation_id,
        status: 'accepted',
        run_intent: 'completed',
        reopened_steps: [],
        invalidated_cards: [],
        invalidated_packages: [],
        requires_re_presentation: false,
      };
    }

    // Use ONLY the receipt-bound reopen targets + durable dependency graph from `steps.dependencies`!
    const requested = JSON.parse(receipt.reopen_card_ids_json) as string[];
    if (requested.length === 0) {
      throw new ProtocolError('INVALID_ARGUMENT', 'changes_requested receipt has no bound target IDs.');
    }

    const allCards = input.project_db
      .prepare('SELECT card_id, step_id, package_id FROM card_acceptances WHERE run_id=?')
      .all(pres.run_id) as { card_id: string; step_id: string; package_id: string }[];
    const allSteps = input.project_db
      .prepare('SELECT node_id, dependencies FROM steps WHERE run_id=?')
      .all(pres.run_id) as { node_id: string; dependencies: string }[];
    const validStepSet = new Set(allSteps.map((s) => s.node_id));
    const cardById = new Map(allCards.map((c) => [c.card_id, c]));
    const cardByStep = new Map(allCards.map((c) => [c.step_id, c]));

    const affectedCards = new Set<string>();
    const affectedSteps = new Set<string>();
    const affectedPackages = new Set<string>();

    for (const target of requested) {
      const card = cardById.get(target) ?? cardByStep.get(target);
      if (card) {
        affectedCards.add(card.card_id);
        affectedSteps.add(card.step_id);
        affectedPackages.add(card.package_id);
      } else if (validStepSet.has(target)) {
        affectedSteps.add(target);
      } else {
        throw new ProtocolError('INVALID_ARGUMENT', `Unknown card or step target for changes_requested: ${target}`);
      }
    }

    // Compute transitive downstream closure strictly from durable `steps.dependencies`!
    let grew = true;
    while (grew) {
      grew = false;
      for (const s of allSteps) {
        const deps = JSON.parse(s.dependencies) as string[];
        if (deps.some((d) => affectedSteps.has(d)) && !affectedSteps.has(s.node_id)) {
          affectedSteps.add(s.node_id);
          const mapped = cardByStep.get(s.node_id);
          if (mapped) {
            affectedCards.add(mapped.card_id);
            affectedPackages.add(mapped.package_id);
          }
          grew = true;
        }
      }
    }

    input.project_db
      .prepare("UPDATE acceptance_presentations SET status='changes_requested', decision_receipt_id=?, feedback_text=?, decided_at=? WHERE presentation_id=?")
      .run(receipt.receipt_id, receipt.feedback_text ?? null, now, pres.presentation_id);

    for (const stepId of affectedSteps) {
      input.project_db.prepare('DELETE FROM step_checkpoints WHERE run_id=? AND node_id=?').run(pres.run_id, stepId);
      input.project_db
        .prepare("UPDATE steps SET lifecycle='ready', active_attempt_id=NULL, disposition='user_changes_requested' WHERE run_id=? AND node_id=?")
        .run(pres.run_id, stepId);
    }
    for (const cardId of affectedCards) {
      input.project_db
        .prepare("UPDATE card_acceptances SET status='invalidated', invalidated_reason='user_changes_requested', invalidated_at=? WHERE run_id=? AND card_id=?")
        .run(now, pres.run_id, cardId);
    }
    for (const pkgId of affectedPackages) {
      input.project_db
        .prepare("UPDATE package_integrations SET status='invalidated', invalidated_reason='user_changes_requested' WHERE run_id=? AND package_id=? AND status='passed'")
        .run(pres.run_id, pkgId);
    }

    return {
      presentation_id: pres.presentation_id,
      status: 'changes_requested',
      run_intent: 'running',
      reopened_steps: [...affectedSteps].sort(),
      invalidated_cards: [...affectedCards].sort(),
      invalidated_packages: [...affectedPackages].sort(),
      requires_re_presentation: false,
    };
  });

  // Automatically publish an immutable as-of closeout snapshot right alongside formal human acceptance
  // (keeping GET /closeout strictly read-only while ensuring the accepted/changes_requested decision is snapshotted!).
  let snapshotDigest: string | null = null;
  if (evalResult.status === 'accepted' || evalResult.status === 'changes_requested') {
    const hasCloseoutSnap = Boolean(
      input.project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_closeout_snapshots'").get(),
    );
    if (hasCloseoutSnap) {
      const snap = publishCloseoutSnapshot({
        project_db: input.project_db,
        project_id: pres.project_id,
        milestone_id: pres.milestone_id,
        run_id: pres.run_id,
      });
      snapshotDigest = snap.snapshot_digest;
    }
  }
  return { ...evalResult, closeout_snapshot_digest: snapshotDigest };
}

export interface CandidateReverificationDecisionResult {
  run_id: string;
  milestone_id: string;
  decision: 'reverify' | 'abandon_run';
  status: 'reverification_queued' | 'terminated';
  run_intent: 'running' | 'terminated';
  wait_reason: string | null;
}

/** Handle Owner decision on a run awaiting `candidate_reverification_required`:
 * - `reverify`: queues fresh frozen checks + independent review on current authorized files under the
 *   original approval's budget (ordinary rework, 0 new approvals).
 * - `abandon_run`: cleanly terminates the run and clears pending acceptance items. */
export function decideCandidateReverification(input: {
  project_db: Database.Database;
  project_id: string;
  run_id: string;
  decision: 'reverify' | 'abandon_run';
  verified_actor_ref: string;
  verified_session_ref: string;
  feedback_text?: string | null;
}): CandidateReverificationDecisionResult {
  if (!input.verified_actor_ref.trim() || !input.verified_session_ref.trim()) {
    throw new ProtocolError('FORBIDDEN', 'Verified Owner actor and session identity are required.');
  }
  const now = new Date().toISOString();
  return atomic(input.project_db, () => {
    const run = input.project_db
      .prepare(
        `SELECT r.run_id, r.project_id, r.intent, r.wait_reason, ri.milestone_id
         FROM runs r
         LEFT JOIN run_identities ri ON ri.run_id = r.run_id
         WHERE r.run_id=?`,
      )
      .get(input.run_id) as
      | { run_id: string; project_id: string; intent: string; wait_reason: string | null; milestone_id: string | null }
      | undefined;

    if (!run || run.project_id !== input.project_id) {
      throw new ProtocolError('FORBIDDEN', 'Run does not belong to this project.');
    }
    if (run.intent !== 'running' || run.wait_reason !== 'candidate_reverification_required') {
      throw new ProtocolError(
        'CONFLICT',
        `Run "${input.run_id}" is not awaiting candidate reverification (intent=${run.intent}, wait_reason=${run.wait_reason ?? 'none'}).`,
      );
    }

    const milestoneId = run.milestone_id ?? 'M1';
    input.project_db
      .prepare("UPDATE acceptance_presentations SET status='stale', decided_at=? WHERE run_id=? AND status='presented'")
      .run(now, run.run_id);

    if (input.decision === 'abandon_run') {
      input.project_db
        .prepare("UPDATE runs SET intent='terminated', wait_reason=NULL WHERE run_id=? AND intent='running'")
        .run(run.run_id);
      return {
        run_id: run.run_id,
        milestone_id: milestoneId,
        decision: 'abandon_run',
        status: 'terminated',
        run_intent: 'terminated',
        wait_reason: null,
      };
    }

    // `reverify`: invalidate prior card_acceptances & package_integrations and schedule reverification consumer
    // under the original approval's budget!
    input.project_db
      .prepare("UPDATE card_acceptances SET status='invalidated', invalidated_reason='candidate_reverification_requested', invalidated_at=? WHERE run_id=? AND status='accepted'")
      .run(now, run.run_id);
    input.project_db
      .prepare("UPDATE package_integrations SET status='invalidated', invalidated_reason='candidate_reverification_requested' WHERE run_id=? AND status='passed'")
      .run(run.run_id);
    input.project_db
      .prepare("UPDATE runs SET wait_reason='candidate_reverification_in_progress' WHERE run_id=? AND intent='running' AND wait_reason='candidate_reverification_required'")
      .run(run.run_id);

    return {
      run_id: run.run_id,
      milestone_id: milestoneId,
      decision: 'reverify',
      status: 'reverification_queued',
      run_intent: 'running',
      wait_reason: 'candidate_reverification_in_progress',
    };
  });
}
