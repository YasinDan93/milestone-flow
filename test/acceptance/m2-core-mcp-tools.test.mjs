import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { computeLiveCandidateDigest, presentFinalCandidate } from '../../src/application/acceptance.ts';
import {
  approveAndStartPlan,
  ensureAutonomousDeliverySchema,
  reserveAttemptBudget,
} from '../../src/application/autonomous-runner-plan.ts';
import {
  CORE_MCP_TOOL_NAMES,
  createCoreMcpServer,
  createCoreMcpToolExecutor,
} from '../../src/mcp/core-tools.ts';
import { atomic, foundationMigration, initializeDatabase } from '../../src/storage/project-store.ts';
import { openCompatSqlite } from '../../src/storage/sqlite-compat.ts';

function setupProjectAndControlStores() {
  const root = mkdtempSync(join(tmpdir(), 'mf-m2-core-mcp-'));
  const formalRoot = join(root, 'repo');
  const controlRoot = join(root, 'control');
  mkdirSync(join(formalRoot, 'src'), { recursive: true });
  mkdirSync(controlRoot, { recursive: true });

  const projectId = randomUUID();
  const projectDb = openCompatSqlite(join(root, 'project.sqlite'), { readonly: false });
  const controlDb = openCompatSqlite(join(root, 'control.sqlite'), { readonly: false });

  initializeDatabase(projectDb, foundationMigration('project'), () => {
    projectDb
      .prepare('INSERT INTO project_meta(singleton, project_id, store_id, epoch, state_version, event_sequence) VALUES(1,?,?,?,0,?)')
      .run(projectId, randomUUID(), randomUUID(), '0');
  });
  initializeDatabase(controlDb, foundationMigration('control'), () => {
    controlDb
      .prepare('INSERT INTO control_meta(singleton, store_id, epoch, state_version) VALUES(1,?,?,0)')
      .run(randomUUID(), randomUUID());
    controlDb.prepare("INSERT INTO maintenance(singleton, epoch, phase) VALUES(1, 1, 'idle')").run();
  });

  ensureAutonomousDeliverySchema(projectDb, controlDb);

  const cleanup = () => {
    try { projectDb.close(); } catch { /* ignore */ }
    try { controlDb.close(); } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true });
  };

  return { root, formalRoot, controlRoot, projectId, projectDb, controlDb, cleanup };
}

function makeStandardPlan(overrides = {}) {
  return {
    milestone_id: 'M2-DEMO',
    title: 'M2 Core MCP Demo',
    packages: [{ package_id: 'pkg-core', title: 'Core Package' }],
    cards: [
      {
        card_id: 'card-1',
        package_id: 'pkg-core',
        title: 'Implement greeting module',
        mode: 'write',
        allowed_paths: ['src/greet.ts'],
        initial_prompt: 'Implement greet()',
        model: 'test-model',
        checks: [{ id: 'chk-1', command: 'true' }],
      },
      {
        card_id: 'card-2',
        package_id: 'pkg-core',
        title: 'Add unit test',
        mode: 'write',
        depends_on: ['card-1'],
        allowed_paths: ['src/greet.test.ts'],
        initial_prompt: 'Test greet()',
        model: 'test-model',
        checks: [{ id: 'chk-2', command: 'true' }],
      },
    ],
    worker_adapter_id: 'codex-cli',
    internal_reviewer_adapter_id: 'codex-reviewer',
    external_reviewer_adapter_id: 'external-reviewer',
    account_group_id: 'local-acct',
    budget_limit_units: 2,
    overhead_budget_limit_units: 1,
    ...overrides,
  };
}

test('M2-MCP-01: enforces exact 6-tool surface, blocks authority spoofing, blocks maintenance/unapproved writes', async () => {
  const ctx = setupProjectAndControlStores();
  try {
    let gateAllowed = true;
    const executor = createCoreMcpToolExecutor({
      project_id: ctx.projectId,
      formal_root: ctx.formalRoot,
      project_db: ctx.projectDb,
      control_db: ctx.controlDb,
      control_root: ctx.controlRoot,
      isolation_mode: 'docker',
      checkWriteGate: () => (gateAllowed ? { allowed: true } : { allowed: false, code: 'FORBIDDEN', reason: 'service_stopped' }),
    });

    assert.deepEqual(executor.listTools().map((t) => t.name), [...CORE_MCP_TOOL_NAMES]);
    const mcpServer = createCoreMcpServer(executor);
    assert.ok(mcpServer, 'createCoreMcpServer should return a valid MCP SDK Server');

    // Unknown or owner-authority tool names must be denied
    for (const forbiddenTool of ['approve_plan', 'accept_milestone', 'owner.decision', 'mf_approve']) {
      const res = await executor.callTool(forbiddenTool, {});
      assert.equal(res.isError, true);
      assert.equal(res.result.code, 'FORBIDDEN');
    }

    // Forbidden authority keys (top-level & nested) must be rejected
    for (const badArgs of [
      { actor_ref: 'owner' },
      { bearer_token: 'spoofed' },
      { owner_decision: 'accept' },
      { nested: { bypass_budget: true } },
    ]) {
      const res = await executor.callTool('mf_status', badArgs);
      assert.equal(res.isError, true);
      assert.equal(res.result.code, 'FORBIDDEN');
      assert.equal(res.result.reason_code, 'FORBIDDEN_AUTHORITY_KEY');
    }

    // Claiming before any Owner-approved run fails closed with APPROVAL_REQUIRED
    const noRun = await executor.callTool('mf_claim_card', {});
    assert.equal(noRun.isError, true);
    assert.equal(noRun.result.code, 'APPROVAL_REQUIRED');

    // Approve plan as Owner, then test write gate and maintenance gate
    approveAndStartPlan({
      project_db: ctx.projectDb,
      control_db: ctx.controlDb,
      project_id: ctx.projectId,
      approval_id: 'owner-approval-1',
      actor_ref: 'owner:local',
      session_ref: 'owner-ui-session-1',
      plan: makeStandardPlan(),
    });

    gateAllowed = false;
    const stoppedWrite = await executor.callTool('mf_claim_card', {});
    assert.equal(stoppedWrite.isError, true);
    assert.equal(stoppedWrite.result.code, 'FORBIDDEN');
    assert.equal(stoppedWrite.result.reason_code, 'WRITE_GATE_BLOCKED');

    gateAllowed = true;
    atomic(ctx.controlDb, () => {
      ctx.controlDb.prepare("UPDATE maintenance SET phase='barrier' WHERE singleton=1").run();
    });
    const maintWrite = await executor.callTool('mf_claim_card', {});
    assert.equal(maintWrite.isError, true);
    assert.equal(maintWrite.result.code, 'MAINTENANCE_ACTIVE');
  } finally {
    ctx.cleanup();
  }
});

test('M2-MCP-02: mf_status and mf_claim_card enforce idempotency, dependency order, fences, and dual-DB budget gates', async () => {
  const ctx = setupProjectAndControlStores();
  try {
    const approved = approveAndStartPlan({
      project_db: ctx.projectDb,
      control_db: ctx.controlDb,
      project_id: ctx.projectId,
      approval_id: 'owner-approval-2',
      actor_ref: 'owner:local',
      session_ref: 'owner-ui-session-2',
      plan: makeStandardPlan({ budget_limit_units: 1 }),
    });

    const executor = createCoreMcpToolExecutor({
      project_id: ctx.projectId,
      formal_root: ctx.formalRoot,
      project_db: ctx.projectDb,
      control_db: ctx.controlDb,
      control_root: ctx.controlRoot,
      isolation_mode: 'docker',
    });

    // Status before claim
    const st0 = await executor.callTool('mf_status', {});
    assert.equal(st0.isError, false);
    assert.equal(st0.result.isolation_mode, 'docker');
    assert.equal(st0.result.active_run.run_id, approved.run_id);
    assert.equal(st0.result.cards.length, 2);
    assert.equal(st0.result.cards[0].lifecycle, 'ready');
    assert.equal(st0.result.cards[1].lifecycle, 'pending');
    assert.equal(st0.result.budget.remaining_units, 1);
    assert.equal(st0.result.budget.remaining_overhead_units, 1);
    assert.equal(st0.result.model_calls_triggered, 0);

    // Cannot claim dependent pending card
    const pendingClaim = await executor.callTool('mf_claim_card', { card_id: 'card-2' });
    assert.equal(pendingClaim.isError, true);
    assert.equal(pendingClaim.result.reason_code, 'STEP_PENDING');

    // Fence card-1 with an unresolved external effect obligation (backed by a failed prior attempt) -> must fail closed!
    const priorAttemptId = randomUUID();
    const priorSessRef = randomUUID();
    const priorNow = new Date().toISOString();
    atomic(ctx.projectDb, () => {
      ctx.projectDb
        .prepare('INSERT INTO attempt_identities(attempt_id, run_id, logical_step_key, provenance) VALUES(?,?,?,?)')
        .run(priorAttemptId, approved.run_id, 'card-1', '{}');
      ctx.projectDb
        .prepare(
          `INSERT INTO execution_sessions(execution_session_ref, run_id, worker_route_id, execution_environment_id, launch_binding_generation, status, evidence)
           VALUES(?,?,?,'docker',1,'closed','[]')`,
        )
        .run(priorSessRef, approved.run_id, 'codex-cli');
      ctx.projectDb
        .prepare('INSERT INTO execution_session_attempts(execution_session_ref, run_id, attempt_id, logical_step_key, provenance) VALUES(?,?,?,?,?)')
        .run(priorSessRef, approved.run_id, priorAttemptId, 'card-1', '{}');
      ctx.projectDb
        .prepare(
          `INSERT INTO attempts(attempt_id, run_id, step_id, snapshot_id, execution_session_ref, binding_generation, workspace_ref, request_key, input_manifest, task_packet, expected_result_schema, status, created_at)
           VALUES(?,?,?,?,?,1,?,?,'{}','{}','{}','failed',?)`,
        )
        .run(priorAttemptId, approved.run_id, 'card-1', approved.snapshot_id, priorSessRef, `ws:${priorAttemptId}`, `rk:${priorAttemptId}`, priorNow);
      ctx.projectDb
        .prepare(
          `INSERT INTO external_effect_obligations(obligation_id, run_id, attempt_id, step_id, target_key, effect_kind, status, evidence_json, created_at)
           VALUES(?,?,?,?,?,'local_write','unresolved',?,?)`,
        )
        .run(randomUUID(), approved.run_id, priorAttemptId, 'card-1', 'file:src/greet.ts', JSON.stringify({ reason: 'interrupted_write' }), priorNow);
    });
    const fencedClaim = await executor.callTool('mf_claim_card', { card_id: 'card-1' });
    assert.equal(fencedClaim.isError, true);
    assert.equal(fencedClaim.result.code, 'EFFECT_UNRESOLVED');

    // Clear the fence and claim with idempotency_key
    atomic(ctx.projectDb, () => {
      ctx.projectDb.prepare("UPDATE external_effect_obligations SET status='resolved_manual', resolved_at=?").run(new Date().toISOString());
    });
    const claim1 = await executor.callTool('mf_claim_card', { idempotency_key: 'idem-card-1' });
    assert.equal(claim1.isError, false);
    assert.equal(claim1.result.card_id, 'card-1');
    assert.equal(claim1.result.replayed, false);
    assert.ok(claim1.result.reservation_id);
    assert.ok(claim1.result.account_reservation_id);

    // Verify paired dual-DB reservation parity (1 held in project_db AND 1 held in control_db)
    const projHeld = ctx.projectDb.prepare("SELECT COUNT(*) AS cnt FROM budget_reservations WHERE status='held'").get().cnt;
    const ctrlHeld = ctx.controlDb.prepare("SELECT COUNT(*) AS cnt FROM account_reservations WHERE status='held'").get().cnt;
    assert.equal(projHeld, 1);
    assert.equal(ctrlHeld, 1);

    // Replay same idempotency_key -> identical attempt, ZERO extra reservations
    const replay1 = await executor.callTool('mf_claim_card', { idempotency_key: 'idem-card-1' });
    assert.equal(replay1.isError, false);
    assert.equal(replay1.result.replayed, true);
    assert.equal(replay1.result.attempt_id, claim1.result.attempt_id);
    assert.equal(ctx.projectDb.prepare("SELECT COUNT(*) AS cnt FROM budget_reservations WHERE status='held'").get().cnt, 1);

    // Reusing same idempotency_key for another card -> IDEMPOTENCY_CONFLICT
    const conflictReplay = await executor.callTool('mf_claim_card', { card_id: 'card-2', idempotency_key: 'idem-card-1' });
    assert.equal(conflictReplay.isError, true);
    assert.equal(conflictReplay.result.code, 'IDEMPOTENCY_CONFLICT');

    // Zero-budget run (`budget_limit_units: 0`) must fail closed with BUDGET_EXHAUSTED and 0 new holds
    const zeroRun = approveAndStartPlan({
      project_db: ctx.projectDb,
      control_db: ctx.controlDb,
      project_id: ctx.projectId,
      approval_id: 'owner-approval-zero-budget',
      actor_ref: 'owner:local',
      session_ref: 'owner-ui-session-zero',
      plan: makeStandardPlan({ budget_limit_units: 0 }),
    });
    const zeroClaim = await executor.callTool('mf_claim_card', { run_id: zeroRun.run_id });
    assert.equal(zeroClaim.isError, true);
    assert.equal(zeroClaim.result.code, 'CAPACITY_BLOCKED');
    assert.equal(zeroClaim.result.reason_code, 'BUDGET_EXHAUSTED');
    assert.equal(
      ctx.projectDb.prepare("SELECT COUNT(*) AS cnt FROM budget_reservations WHERE run_id=? AND status='held'").get(zeroRun.run_id).cnt,
      0,
    );
    assert.equal(
      ctx.controlDb.prepare("SELECT COUNT(*) AS cnt FROM account_reservations WHERE run_id=? AND status='held'").get(zeroRun.run_id).cnt,
      0,
    );
  } finally {
    ctx.cleanup();
  }
});

test('M2-MCP-03 & 04: mf_submit_candidate and mf_request_review enforce scope, symlinks, secret scan, anti-TOCTOU, D13 separation, and overhead budget', async () => {
  const ctx = setupProjectAndControlStores();
  try {
    approveAndStartPlan({
      project_db: ctx.projectDb,
      control_db: ctx.controlDb,
      project_id: ctx.projectId,
      approval_id: 'owner-approval-3',
      actor_ref: 'owner:local',
      session_ref: 'owner-ui-session-3',
      plan: makeStandardPlan({ budget_limit_units: 2, overhead_budget_limit_units: 1 }),
    });

    const executor = createCoreMcpToolExecutor({
      project_id: ctx.projectId,
      formal_root: ctx.formalRoot,
      project_db: ctx.projectDb,
      control_db: ctx.controlDb,
      control_root: ctx.controlRoot,
      isolation_mode: 'wsl2',
    });

    const claim = await executor.callTool('mf_claim_card', { idempotency_key: 'claim-c1' });
    assert.equal(claim.isError, false);
    const attemptId = claim.result.attempt_id;

    // 1) Out-of-scope path rejected
    writeFileSync(join(ctx.formalRoot, 'src/other.ts'), 'export const x = 1;\n');
    const outOfScope = await executor.callTool('mf_submit_candidate', {
      attempt_id: attemptId,
      scope_paths: ['src/other.ts'],
    });
    assert.equal(outOfScope.isError, true);
    assert.equal(outOfScope.result.reason_code, 'OUT_OF_SCOPE_PATH');

    // 2) Symlink inside allowed_paths rejected
    const outsideTarget = join(ctx.root, 'outside.txt');
    writeFileSync(outsideTarget, 'outside secret');
    symlinkSync(outsideTarget, join(ctx.formalRoot, 'src/greet.ts'));
    const symlinkReject = await executor.callTool('mf_submit_candidate', { attempt_id: attemptId });
    assert.equal(symlinkReject.isError, true);
    assert.equal(symlinkReject.result.reason_code, 'SYMLINK_FORBIDDEN');
    rmSync(join(ctx.formalRoot, 'src/greet.ts'));

    // 3) Embedded secret pattern rejected (constructed dynamically so test file contains zero raw tokens)
    const syntheticToken = ['sk', 'SyntheticTestToken0123456789'].join('-');
    writeFileSync(join(ctx.formalRoot, 'src/greet.ts'), `export const token = "${syntheticToken}";\n`);
    const secretReject = await executor.callTool('mf_submit_candidate', { attempt_id: attemptId });
    assert.equal(secretReject.isError, true);
    assert.equal(secretReject.result.reason_code, 'SECRET_LEAK_DETECTED');

    // 4) Clean file submits and matches computeLiveCandidateDigest exactly
    writeFileSync(join(ctx.formalRoot, 'src/greet.ts'), 'export function greet(name: string) { return `hi ${name}`; }\n');
    const sub1 = await executor.callTool('mf_submit_candidate', {
      attempt_id: attemptId,
      summary: 'Implemented greet()',
    });
    assert.equal(sub1.isError, false);
    assert.equal(sub1.result.replayed, false);
    assert.equal(sub1.result.candidate_digest, computeLiveCandidateDigest(ctx.formalRoot, ['src/greet.ts']));

    // Replay returns identical submission_id
    const subReplay = await executor.callTool('mf_submit_candidate', { attempt_id: attemptId });
    assert.equal(subReplay.isError, false);
    assert.equal(subReplay.result.replayed, true);
    assert.equal(subReplay.result.submission_id, sub1.result.submission_id);

    // 5) Request review with unsubmitted digest fails
    const badDigest = await executor.callTool('mf_request_review', {
      attempt_id: attemptId,
      candidate_digest: 'sha256:' + '0'.repeat(64),
    });
    assert.equal(badDigest.isError, true);
    assert.equal(badDigest.result.reason_code, 'CANDIDATE_NOT_SUBMITTED');

    // 6) Anti-TOCTOU: modify file on disk after submit -> mf_request_review must reject!
    writeFileSync(join(ctx.formalRoot, 'src/greet.ts'), 'export function greet() { return "tampered"; }\n');
    const driftedReview = await executor.callTool('mf_request_review', {
      attempt_id: attemptId,
      candidate_digest: sub1.result.candidate_digest,
    });
    assert.equal(driftedReview.isError, true);
    assert.equal(driftedReview.result.code, 'VERSION_CONFLICT');
    assert.equal(driftedReview.result.reason_code, 'CANDIDATE_DRIFTED');

    // Restore exact submitted bytes -> mf_request_review succeeds, reserves 1 overhead unit in BOTH DBs, writes review_outbox!
    writeFileSync(join(ctx.formalRoot, 'src/greet.ts'), 'export function greet(name: string) { return `hi ${name}`; }\n');
    const rev1 = await executor.callTool('mf_request_review', {
      attempt_id: attemptId,
      candidate_digest: sub1.result.candidate_digest,
      stage: 'internal_independent',
    });
    assert.equal(rev1.isError, false);
    assert.equal(rev1.result.replayed, false);
    assert.equal(rev1.result.delivery, 'dispatchable');
    assert.equal(rev1.result.d13_strict_evidence_required, true);
    assert.notEqual(rev1.result.reviewer_session_ref, claim.result.execution_session_ref);
    assert.ok(rev1.result.reservation_id);
    assert.ok(rev1.result.account_reservation_id);

    // Replay same review stage is idempotent (still 1 overhead hold)
    const revReplay = await executor.callTool('mf_request_review', {
      attempt_id: attemptId,
      candidate_digest: sub1.result.candidate_digest,
      stage: 'internal_independent',
    });
    assert.equal(revReplay.isError, false);
    assert.equal(revReplay.result.replayed, true);
    assert.equal(revReplay.result.review_id, rev1.result.review_id);

    // Overhead budget cap (1/1) blocks a second stage cleanly
    const revOverBudget = await executor.callTool('mf_request_review', {
      attempt_id: attemptId,
      candidate_digest: sub1.result.candidate_digest,
      stage: 'external_reviewer',
    });
    assert.equal(revOverBudget.isError, true);
    assert.equal(revOverBudget.result.code, 'CAPACITY_BLOCKED');
    assert.equal(revOverBudget.result.reason_code, 'BUDGET_EXHAUSTED');

    // Verify dual-DB counts: 1 normal + 1 overhead = 2 held in BOTH DBs!
    assert.equal(ctx.projectDb.prepare("SELECT COUNT(*) AS cnt FROM budget_reservations WHERE status='held'").get().cnt, 2);
    assert.equal(ctx.controlDb.prepare("SELECT COUNT(*) AS cnt FROM account_reservations WHERE status='held'").get().cnt, 2);
  } finally {
    ctx.cleanup();
  }
});

test('M2-MCP-05: mf_get_presentation enforces byte/mode anti-TOCTOU verification and 0-call expired renewal', async () => {
  const ctx = setupProjectAndControlStores();
  try {
    const approved = approveAndStartPlan({
      project_db: ctx.projectDb,
      control_db: ctx.controlDb,
      project_id: ctx.projectId,
      approval_id: 'owner-approval-5',
      actor_ref: 'owner:local',
      session_ref: 'owner-ui-session-5',
      plan: {
        ...makeStandardPlan(),
        cards: [makeStandardPlan().cards[0]],
      },
    });

    const executor = createCoreMcpToolExecutor({
      project_id: ctx.projectId,
      formal_root: ctx.formalRoot,
      project_db: ctx.projectDb,
      control_db: ctx.controlDb,
      control_root: ctx.controlRoot,
    });

    // Claim + write real file + commit completed/integrated/presented state via real production acceptance module
    const claim = await executor.callTool('mf_claim_card', {});
    assert.equal(claim.isError, false);
    const attemptId = claim.result.attempt_id;
    writeFileSync(join(ctx.formalRoot, 'src/greet.ts'), 'export const greet = () => "ok";\n');
    const digest = computeLiveCandidateDigest(ctx.formalRoot, ['src/greet.ts']);
    const nowIso = new Date().toISOString();
    const verId = randomUUID();
    const promoId = randomUUID();

    atomic(ctx.projectDb, () => {
      ctx.projectDb
        .prepare("INSERT INTO verification_receipts(verification_id, run_id, attempt_id, candidate_digest, passed, summary, recorded_at) VALUES(?,?,?,?,1,'ok',?)")
        .run(verId, approved.run_id, attemptId, digest, nowIso);
      ctx.projectDb
        .prepare(
          `INSERT INTO promotions(promotion_id, run_id, step_id, card_id, package_id, attempt_id, receipt_id, candidate_digest, manifest_json, payload_json, phase, updated_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,'committed',?)`,
        )
        .run(promoId, approved.run_id, 'card-1', 'card-1', 'pkg-core', attemptId, verId, digest, '{}', '{}', nowIso);
      const liveBytes = Buffer.from('export const greet = () => "ok";\n');
      const fileSha = 'sha256:' + createHash('sha256').update(liveBytes).digest('hex');
      const mode = lstatSync(join(ctx.formalRoot, 'src/greet.ts')).mode & 0o777;
      ctx.projectDb
        .prepare(
          `INSERT INTO card_acceptances(run_id, card_id, step_id, package_id, attempt_id, promotion_id, candidate_digest, touched_paths_json, expected_files_json, status, accepted_at)
           VALUES(?,?,?,?,?,?,?,?,?,'accepted',?)`,
        )
        .run(
          approved.run_id,
          'card-1',
          'card-1',
          'pkg-core',
          attemptId,
          promoId,
          digest,
          JSON.stringify(['src/greet.ts']),
          JSON.stringify([{ path: 'src/greet.ts', present: true, sha256: fileSha, mode }]),
          nowIso,
        );
      ctx.projectDb
        .prepare(
          `INSERT INTO package_integrations(integration_id, run_id, package_id, card_digests_json, check_results_json, status, recorded_at)
           VALUES(?,?,?,?,?,'passed',?)`,
        )
        .run(randomUUID(), approved.run_id, 'pkg-core', JSON.stringify({ 'card-1': digest }), '[]', nowIso);
      ctx.projectDb.prepare("UPDATE steps SET lifecycle='completed', active_attempt_id=NULL WHERE run_id=? AND node_id='card-1'").run(approved.run_id);
    });

    const pres = presentFinalCandidate({
      project_db: ctx.projectDb,
      run_id: approved.run_id,
      project_id: ctx.projectId,
      milestone_id: 'M2-DEMO',
      formal_root: ctx.formalRoot,
    });

    // 1) Exact live match passes anti-TOCTOU check
    const getOk = await executor.callTool('mf_get_presentation', {});
    assert.equal(getOk.isError, false);
    assert.equal(getOk.result.available, true);
    assert.equal(getOk.result.anti_toctou_verified, true);
    assert.equal(getOk.result.human_decision_required, true);
    assert.equal(getOk.result.candidate_digest, pres.candidate_digest);

    // 2) Expire presentation with unchanged bytes -> refresh_if_expired=true renews cleanly with 0 model calls
    atomic(ctx.projectDb, () => {
      ctx.projectDb
        .prepare("UPDATE acceptance_presentations SET expires_at='2020-01-01T00:00:00.000Z' WHERE presentation_id=?")
        .run(pres.presentation_id);
    });
    const renewed = await executor.callTool('mf_get_presentation', { refresh_if_expired: true });
    assert.equal(renewed.isError, false);
    assert.equal(renewed.result.available, true);
    assert.equal(renewed.result.anti_toctou_verified, true);
    assert.notEqual(renewed.result.presentation_id, pres.presentation_id);
    assert.equal(renewed.result.model_calls_triggered, 0);

    // 3) Post-review 1-byte file drift -> anti-TOCTOU MUST fail closed and flag candidate_reverification_required!
    writeFileSync(join(ctx.formalRoot, 'src/greet.ts'), 'export const greet = () => "drifted!";\n');
    const drifted = await executor.callTool('mf_get_presentation', {});
    assert.equal(drifted.isError, false);
    assert.equal(drifted.result.available, false);
    assert.equal(drifted.result.status, 'candidate_drifted');
    assert.equal(drifted.result.candidate_reverification_required, true);
    assert.equal(drifted.result.anti_toctou_verified, false);
    assert.deepEqual(drifted.result.drifted_paths, ['src/greet.ts']);

    const runWait = ctx.projectDb.prepare('SELECT wait_reason FROM runs WHERE run_id=?').get(approved.run_id).wait_reason;
    assert.equal(runWait, 'candidate_reverification_required');
  } finally {
    ctx.cleanup();
  }
});

test('M2-MCP-06: mf_recover reconciles sending outbox fences and orphaned dual-DB holds offline (0 model calls)', async () => {
  const ctx = setupProjectAndControlStores();
  try {
    const approved = approveAndStartPlan({
      project_db: ctx.projectDb,
      control_db: ctx.controlDb,
      project_id: ctx.projectId,
      approval_id: 'owner-approval-6',
      actor_ref: 'owner:local',
      session_ref: 'owner-ui-session-6',
      plan: makeStandardPlan({ budget_limit_units: 3 }),
    });

    const executor = createCoreMcpToolExecutor({
      project_id: ctx.projectId,
      formal_root: ctx.formalRoot,
      project_db: ctx.projectDb,
      control_db: ctx.controlDb,
      control_root: ctx.controlRoot,
      owner_instance_id: 'live-instance',
    });

    // Claim card-1, submit candidate, and queue a LIVE independent review owned by live-instance
    const claim = await executor.callTool('mf_claim_card', {});
    assert.equal(claim.isError, false);
    writeFileSync(join(ctx.formalRoot, 'src/greet.ts'), 'export const greet = () => "recover";\n');
    const sub = await executor.callTool('mf_submit_candidate', { attempt_id: claim.result.attempt_id });
    assert.equal(sub.isError, false);
    const liveRev = await executor.callTool('mf_request_review', {
      attempt_id: claim.result.attempt_id,
      candidate_digest: sub.result.candidate_digest,
    });
    assert.equal(liveRev.isError, false);

    // Simulate crash mid-send on the attempt outbox (`outbox.delivery = 'sending'`)
    atomic(ctx.projectDb, () => {
      ctx.projectDb.prepare("UPDATE outbox SET delivery='sending' WHERE attempt_id=?").run(claim.result.attempt_id);
    });

    // Also inject an orphaned pre-send budget hold from a dead instance (held in BOTH DBs, NEVER created an outbox row!)
    const orphanAttemptId = randomUUID();
    const orphanRes = reserveAttemptBudget({
      project_db: ctx.projectDb,
      control_db: ctx.controlDb,
      project_id: ctx.projectId,
      run_id: approved.run_id,
      step_id: 'card-2',
      attempt_id: orphanAttemptId,
      approval_id: 'owner-approval-6',
      account_group_id: 'local-acct',
      resource_scope_id: ctx.projectId,
      budget_limit_units: 3,
      round: 1,
      predecessor_attempt_id: null,
      owner_instance_id: 'dead-instance',
    });
    assert.equal(orphanRes.ok, true);

    const rec = await executor.callTool('mf_recover', {});
    assert.equal(rec.isError, false);
    assert.equal(rec.result.recovery_mode, 'live');
    assert.equal(rec.result.model_calls_triggered, 0);
    assert.equal(rec.result.run_reports.length, 1);
    assert.ok(rec.result.run_reports[0].outbox_unknown_held.includes(claim.result.attempt_id));
    assert.ok(rec.result.orphaned_holds_released.includes(orphanRes.reservation_id));

    // Dead-instance orphan released in BOTH DBs, while live-instance review_outbox hold stays preserved!
    const orphanProjStatus = ctx.projectDb
      .prepare('SELECT status FROM budget_reservations WHERE reservation_id=?')
      .get(orphanRes.reservation_id).status;
    const orphanCtrlStatus = ctx.controlDb
      .prepare('SELECT status FROM account_reservations WHERE reservation_id=?')
      .get(orphanRes.account_reservation_id).status;
    const liveRevStatus = ctx.projectDb
      .prepare('SELECT status FROM budget_reservations WHERE reservation_id=?')
      .get(liveRev.result.reservation_id).status;
    assert.equal(orphanProjStatus, 'released');
    assert.equal(orphanCtrlStatus, 'released');
    assert.equal(liveRevStatus, 'held');
    assert.equal(rec.result.unresolved_fences.unknown_delivery_attempts.length, 1);
  } finally {
    ctx.cleanup();
  }
});
