import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { computeLiveCandidateDigest, presentFinalCandidate } from '../../src/application/acceptance.ts';
import {
  approveAndStartPlan,
  ensureAutonomousDeliverySchema,
  reserveAttemptBudget,
} from '../../src/application/autonomous-runner-plan.ts';
import { acquireRestoreMaintenanceLock } from '../../src/application/maintenance-lock.ts';
import { inspectProcessBirth } from '../../src/application/process-identity.ts';
import { setWorkspaceHostGrant } from '../../src/host/shared/workspace-runtime.ts';
import { createCoreMcpToolExecutor } from '../../src/mcp/core-tools.ts';
import { createMilestoneFlowStdioMcpServer } from '../../src/mcp/stdio-server.ts';
import { atomic, foundationMigration, initializeDatabase } from '../../src/storage/project-store.ts';
import { openCompatSqlite } from '../../src/storage/sqlite-compat.ts';

function setupFormalSandbox(options = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mf-m2-p1-wiring-')));
  const forbiddenRoot = join(root, 'forbidden');
  const mfHome = join(root, 'mf-home');
  const formalControlRoot = join(mfHome, 'user-data', 'control');
  const workspace = join(root, 'workspace');
  const cfgDir = join(mfHome, 'config');
  mkdirSync(forbiddenRoot, { recursive: true });
  mkdirSync(join(workspace, 'src'), { recursive: true });
  mkdirSync(cfgDir, { recursive: true });
  if (options.createControlDir !== false) {
    mkdirSync(formalControlRoot, { recursive: true });
  }

  const mfDir = join(workspace, '.milestone-flow');
  mkdirSync(mfDir, { recursive: true });
  const projectDbPath = join(mfDir, 'state.sqlite');
  const controlDbPath = join(formalControlRoot, 'control.sqlite');

  const projectId = randomUUID();
  const projectDb = openCompatSqlite(projectDbPath, { readonly: false });
  initializeDatabase(projectDb, foundationMigration('project'), () => {
    projectDb
      .prepare('INSERT INTO project_meta(singleton, project_id, store_id, epoch, state_version, event_sequence) VALUES(1,?,?,?,0,?)')
      .run(projectId, randomUUID(), randomUUID(), '0');
  });

  let controlDb = null;
  if (options.createControlDb !== false) {
    controlDb = openCompatSqlite(controlDbPath, { readonly: false });
    initializeDatabase(controlDb, foundationMigration('control'), () => {
      controlDb
        .prepare('INSERT INTO control_meta(singleton, store_id, epoch, state_version) VALUES(1,?,?,0)')
        .run(randomUUID(), randomUUID());
      controlDb.prepare("INSERT INTO maintenance(singleton, epoch, phase) VALUES(1, 1, 'idle')").run();
    });
  }

  ensureAutonomousDeliverySchema(projectDb, controlDb);
  const approved = approveAndStartPlan({
    project_db: projectDb,
    control_db: controlDb,
    project_id: projectId,
    approval_id: 'owner-approval-p1-1',
    actor_ref: 'owner:local',
    session_ref: 'owner-session-p1',
    plan: {
      milestone_id: 'M2-P1',
      packages: [{ package_id: 'pkg-1' }],
      cards: [
        {
          card_id: 'card-1',
          package_id: 'pkg-1',
          allowed_paths: ['src/hello.ts'],
          initial_prompt: 'Implement hello()',
          model: 'test-model',
          checks: [{ id: 'c1', executable: process.execPath, argv: ['-e', 'process.exit(0)'], timeout_seconds: 10 }],
        },
      ],
      internal_reviewer_adapter_id: 'mock-d13-reviewer',
      budget_limit_units: 2,
      overhead_budget_limit_units: 2,
    },
  });
  setWorkspaceHostGrant(projectDb, { principal: 'owner:local', status: 'active' });
  projectDb.close();
  if (controlDb) controlDb.close();

  const cfgPath = join(cfgDir, 'mcp.json');
  writeFileSync(
    cfgPath,
    JSON.stringify({
      schemaVersion: 1,
      storageRoot: mfHome,
      workspaces: [{ path: workspace, authenticatedPrincipal: 'owner:local', isolationMode: 'docker' }],
    }),
  );

  const env = {
    HOME: join(root, 'fake-home'),
    MILESTONE_FLOW_HOME: mfHome,
  };

  return {
    root,
    forbiddenRoot,
    mfHome,
    formalControlRoot,
    workspace,
    cfgPath,
    projectDbPath,
    controlDbPath,
    projectId,
    runId: approved.run_id,
    env,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function realSelfLease(controlRoot) {
  const obs = inspectProcessBirth(process.pid, controlRoot);
  assert.ok(obs.identity, 'Host process birth identity must be inspectable');
  return obs.identity;
}

function writeServiceLifecycleState(controlRoot, state, opts = {}) {
  const instanceId = state.instance_id ?? 'svc-inst-1';
  const db = openCompatSqlite(join(controlRoot, 'service-state.sqlite'), { readonly: false });
  db.exec('CREATE TABLE IF NOT EXISTS service_state (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL)');
  db.prepare('INSERT INTO service_state(id, body) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET body=excluded.body').run(
    JSON.stringify({
      instance_id: instanceId,
      desired_service: 'running',
      phase: 'running',
      state_version: 1,
      lease: null,
      identity: null,
      events: [],
      launches: {},
      ...state,
    }),
  );
  db.close();
  if (opts.writeDiscovery !== false) {
    writeFileSync(join(controlRoot, 'discovery.json'), JSON.stringify({ instance_id: instanceId }));
  }
}

async function rpcCallTool(server, id, name, args = {}) {
  const raw = await server.handleLine(
    JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  );
  const parsed = JSON.parse(raw);
  return {
    isError: parsed.result.isError,
    body: JSON.parse(parsed.result.content[0].text),
  };
}

test('M2-MCP-P1-01: resolves formal user-data/control/control.sqlite and fails closed with CONTROL_DB_REQUIRED when missing', async () => {
  // 1) Formal control path `~/.milestone-flow/user-data/control/control.sqlite` MUST be found and paired!
  const sb = setupFormalSandbox({ createControlDb: true });
  try {
    writeServiceLifecycleState(sb.formalControlRoot, {
      desired_service: 'running',
      phase: 'running',
      lease: realSelfLease(sb.formalControlRoot),
    });
    const server = createMilestoneFlowStdioMcpServer({
      configPath: sb.cfgPath,
      workspace: sb.workspace,
      forbiddenRoots: [sb.forbiddenRoot],
      env: sb.env,
    });
    assert.equal(server.state, 'ready');
    const claim = await rpcCallTool(server, 1, 'mf_claim_card', { idempotency_key: 'formal-ctrl-1' });
    assert.equal(claim.isError, false, JSON.stringify(claim.body));
    assert.ok(
      typeof claim.body.account_reservation_id === 'string' && claim.body.account_reservation_id.length > 0,
      'Formal user-data/control/control.sqlite MUST receive a paired account_reservation_id',
    );
    const ctrlDb = openCompatSqlite(sb.controlDbPath, { readonly: true });
    const acctRow = ctrlDb
      .prepare('SELECT status FROM account_reservations WHERE reservation_id=?')
      .get(claim.body.account_reservation_id);
    ctrlDb.close();
    assert.equal(acctRow?.status, 'held');
  } finally {
    sb.cleanup();
  }

  // 2) Missing control.sqlite MUST fail closed (CONTROL_DB_REQUIRED) with ZERO project-only reservation!
  const sbNoCtrl = setupFormalSandbox({ createControlDb: false });
  try {
    const server = createMilestoneFlowStdioMcpServer({
      configPath: sbNoCtrl.cfgPath,
      workspace: sbNoCtrl.workspace,
      forbiddenRoots: [sbNoCtrl.forbiddenRoot],
      env: sbNoCtrl.env,
    });
    const claim = await rpcCallTool(server, 2, 'mf_claim_card', { idempotency_key: 'no-ctrl-1' });
    assert.equal(claim.isError, true);
    assert.equal(claim.body.reason_code, 'CONTROL_DB_REQUIRED');

    // Verify ZERO project-side budget reservations were created
    const projDb = openCompatSqlite(sbNoCtrl.projectDbPath, { readonly: true });
    const count = projDb.prepare('SELECT COUNT(*) AS cnt FROM budget_reservations').get().cnt;
    projDb.close();
    assert.equal(count, 0, 'Must NEVER write project-only reservation when control_db is absent');

    // Also verify reserveAttemptBudget fails closed when require_control_db: true
    const projRw = openCompatSqlite(sbNoCtrl.projectDbPath, { readonly: false });
    const res = reserveAttemptBudget({
      project_db: projRw,
      control_db: null,
      require_control_db: true,
      project_id: sbNoCtrl.projectId,
      run_id: sbNoCtrl.runId,
      step_id: 'card-1',
      attempt_id: randomUUID(),
      approval_id: 'owner-approval-p1-1',
      account_group_id: 'default-local',
      resource_scope_id: sbNoCtrl.projectId,
      budget_limit_units: 2,
      round: 1,
      predecessor_attempt_id: null,
      owner_instance_id: 'test-mcp',
    });
    const countAfter = projRw.prepare('SELECT COUNT(*) AS cnt FROM budget_reservations').get().cnt;
    projRw.close();
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'control_db_required');
    assert.equal(countAfter, 0);
  } finally {
    sbNoCtrl.cleanup();
  }
});

test('M2-MCP-P1-02: write gate blocks mf_recover, mutating mf_get_presentation, stopped service-state, and restore maintenance lock', async () => {
  const sb = setupFormalSandbox({ createControlDb: true });
  try {
    // Seed a presented candidate so we can test mutating mf_get_presentation paths
    const projDb = openCompatSqlite(sb.projectDbPath, { readonly: false });
    const ctrlDb = openCompatSqlite(sb.controlDbPath, { readonly: false });
    const executor = createCoreMcpToolExecutor({
      project_id: sb.projectId,
      formal_root: sb.workspace,
      project_db: projDb,
      control_db: ctrlDb,
      control_root: sb.formalControlRoot,
      owner_instance_id: 'gate-test',
    });
    const claim = await executor.callTool('mf_claim_card', {});
    assert.equal(claim.isError, false);
    writeFileSync(join(sb.workspace, 'src', 'hello.ts'), 'export const hello = () => "v1";\n');
    const digest = computeLiveCandidateDigest(sb.workspace, ['src/hello.ts']);
    const nowIso = new Date().toISOString();
    const verId = randomUUID();
    const promoId = randomUUID();
    atomic(projDb, () => {
      projDb
        .prepare("INSERT INTO verification_receipts(verification_id, run_id, attempt_id, candidate_digest, passed, summary, recorded_at) VALUES(?,?,?,?,1,'ok',?)")
        .run(verId, sb.runId, claim.result.attempt_id, digest, nowIso);
      projDb
        .prepare(
          `INSERT INTO promotions(promotion_id, run_id, step_id, card_id, package_id, attempt_id, receipt_id, candidate_digest, manifest_json, payload_json, phase, updated_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,'committed',?)`,
        )
        .run(promoId, sb.runId, 'card-1', 'card-1', 'pkg-1', claim.result.attempt_id, verId, digest, '{}', '{}', nowIso);
      const liveBytes = Buffer.from('export const hello = () => "v1";\n');
      const fileSha = 'sha256:' + createHash('sha256').update(liveBytes).digest('hex');
      const mode = lstatSync(join(sb.workspace, 'src', 'hello.ts')).mode & 0o777;
      projDb
        .prepare(
          `INSERT INTO card_acceptances(run_id, card_id, step_id, package_id, attempt_id, promotion_id, candidate_digest, touched_paths_json, expected_files_json, status, accepted_at)
           VALUES(?,?,?,?,?,?,?,?,?,'accepted',?)`,
        )
        .run(
          sb.runId,
          'card-1',
          'card-1',
          'pkg-1',
          claim.result.attempt_id,
          promoId,
          digest,
          JSON.stringify(['src/hello.ts']),
          JSON.stringify([{ path: 'src/hello.ts', present: true, sha256: fileSha, mode }]),
          nowIso,
        );
      projDb
        .prepare("INSERT INTO package_integrations(integration_id, run_id, package_id, card_digests_json, check_results_json, status, recorded_at) VALUES(?,?,?,?,?,'passed',?)")
        .run(randomUUID(), sb.runId, 'pkg-1', JSON.stringify({ 'card-1': digest }), '[]', nowIso);
      projDb.prepare("UPDATE steps SET lifecycle='completed', active_attempt_id=NULL WHERE run_id=? AND node_id='card-1'").run(sb.runId);
    });
    const pres = presentFinalCandidate({
      project_db: projDb,
      run_id: sb.runId,
      project_id: sb.projectId,
      milestone_id: 'M2-P1',
      formal_root: sb.workspace,
    });
    // Expire presentation AND trigger drift to test BOTH mutating paths of mf_get_presentation!
    atomic(projDb, () => {
      projDb.prepare("UPDATE acceptance_presentations SET expires_at='2020-01-01T00:00:00.000Z' WHERE presentation_id=?").run(pres.presentation_id);
    });

    // Enable maintenance in control_db
    atomic(ctrlDb, () => {
      ctrlDb.prepare("UPDATE maintenance SET phase='barrier' WHERE singleton=1").run();
    });

    // mf_recover MUST be blocked during maintenance!
    const recBlocked = await executor.callTool('mf_recover', {});
    assert.equal(recBlocked.isError, true, 'mf_recover MUST obey assertControlPlaneWritable during maintenance');
    assert.equal(recBlocked.result.code, 'MAINTENANCE_ACTIVE');

    // mf_get_presentation with refresh_if_expired MUST be blocked during maintenance (ZERO mutation)!
    const renewBlocked = await executor.callTool('mf_get_presentation', { refresh_if_expired: true });
    assert.equal(renewBlocked.isError, true, 'mf_get_presentation(refresh_if_expired) MUST obey write gate');
    assert.equal(renewBlocked.result.code, 'MAINTENANCE_ACTIVE');

    // Restore future expiry, introduce workspace drift, keep maintenance active -> drift mutation MUST also be blocked!
    atomic(projDb, () => {
      projDb.prepare("UPDATE acceptance_presentations SET expires_at='2099-01-01T00:00:00.000Z' WHERE presentation_id=?").run(pres.presentation_id);
    });
    writeFileSync(join(sb.workspace, 'src', 'hello.ts'), 'export const hello = () => "drifted";\n');
    const driftBlocked = await executor.callTool('mf_get_presentation', {});
    assert.equal(driftBlocked.isError, true, 'mf_get_presentation drift mutation MUST obey write gate');
    assert.equal(driftBlocked.result.code, 'MAINTENANCE_ACTIVE');
    // Verify presentation status was NOT mutated to stale while maintenance was active
    const presStatus = projDb.prepare('SELECT status FROM acceptance_presentations WHERE presentation_id=?').get(pres.presentation_id).status;
    assert.equal(presStatus, 'presented');

    // Return maintenance to idle, close direct handles, test stdio-server formal service-state.sqlite gate & restore lock!
    atomic(ctrlDb, () => {
      ctrlDb.prepare("UPDATE maintenance SET phase='idle' WHERE singleton=1").run();
    });
    projDb.close();
    ctrlDb.close();

    // Stopped formal service-state.sqlite MUST block mutating stdio MCP tools while still allowing read-only mf_status!
    writeServiceLifecycleState(sb.formalControlRoot, { desired_service: 'stopped', phase: 'stopped' });
    const server = createMilestoneFlowStdioMcpServer({
      configPath: sb.cfgPath,
      workspace: sb.workspace,
      forbiddenRoots: [sb.forbiddenRoot],
      env: sb.env,
    });
    const statusOk = await rpcCallTool(server, 10, 'mf_status', {});
    assert.equal(statusOk.isError, false);
    const recoverStopped = await rpcCallTool(server, 11, 'mf_recover', {});
    assert.equal(recoverStopped.isError, true, 'Stopped formal service MUST block mf_recover');
    assert.equal(recoverStopped.body.code, 'MAINTENANCE_ACTIVE');

    // Running service + live restore maintenance lock MUST ALSO block mutating MCP tools!
    writeServiceLifecycleState(sb.formalControlRoot, {
      desired_service: 'running',
      phase: 'running',
      lease: realSelfLease(sb.formalControlRoot),
    });
    const lock = acquireRestoreMaintenanceLock({
      controlRoot: sb.formalControlRoot,
      primaryProjectRoot: sb.workspace,
      projectRoots: [sb.workspace],
      restoreId: 'test-restore-lock-1',
    });
    try {
      const recoverLocked = await rpcCallTool(server, 12, 'mf_recover', {});
      assert.equal(recoverLocked.isError, true, 'Live restore maintenance lock MUST block mf_recover');
      assert.equal(recoverLocked.body.code, 'MAINTENANCE_ACTIVE');
    } finally {
      lock.release();
    }
  } finally {
    sb.cleanup();
  }
});

test('M2-MCP-P1-05: single-writer fence rejects missing service-state, ambiguous control fallback, dead lease, concurrent stop lock, and startup recover while running', { timeout: 20000 }, async () => {
  // 1) Missing service-state.sqlite MUST fail closed on mutating tools (while mf_status still works)!
  const sbNoSvc = setupFormalSandbox({ createControlDb: true });
  try {
    const server = createMilestoneFlowStdioMcpServer({
      configPath: sbNoSvc.cfgPath,
      workspace: sbNoSvc.workspace,
      forbiddenRoots: [sbNoSvc.forbiddenRoot],
      env: sbNoSvc.env,
    });
    const statusOk = await rpcCallTool(server, 20, 'mf_status', {});
    assert.equal(statusOk.isError, false);
    const claimBlocked = await rpcCallTool(server, 21, 'mf_claim_card', {});
    assert.equal(claimBlocked.isError, true, 'Missing service-state.sqlite MUST block mutating MCP writes');
    assert.equal(claimBlocked.body.code, 'MAINTENANCE_ACTIVE');
  } finally {
    sbNoSvc.cleanup();
  }

  // 2) installation-record.json pointing to missing control_root MUST NOT silently fall back to storageRoot/control.sqlite!
  const sbFallback = setupFormalSandbox({ createControlDb: false });
  try {
    // Plant stray control.sqlite directly at mfHome/control.sqlite AND an installation-record.json pointing elsewhere
    const strayDb = openCompatSqlite(join(sbFallback.mfHome, 'control.sqlite'), { readonly: false });
    initializeDatabase(strayDb, foundationMigration('control'), () => {
      strayDb.prepare('INSERT INTO control_meta(singleton, store_id, epoch, state_version) VALUES(1,?,?,0)').run(randomUUID(), randomUUID());
      strayDb.prepare("INSERT INTO maintenance(singleton, epoch, phase) VALUES(1, 1, 'idle')").run();
    });
    strayDb.close();
    mkdirSync(join(sbFallback.mfHome, 'current'), { recursive: true });
    writeFileSync(
      join(sbFallback.mfHome, 'current', 'installation-record.json'),
      JSON.stringify({
        owner: 'milestone-flow-macos-installer',
        name: 'milestone-flow',
        control_root: join(sbFallback.mfHome, 'missing-formal-control'),
      }),
    );
    const server = createMilestoneFlowStdioMcpServer({
      configPath: sbFallback.cfgPath,
      workspace: sbFallback.workspace,
      forbiddenRoots: [sbFallback.forbiddenRoot],
      env: sbFallback.env,
    });
    const claim = await rpcCallTool(server, 22, 'mf_claim_card', {});
    assert.equal(claim.isError, true, 'Must NEVER silently fall back to storageRoot/control.sqlite');
    assert.equal(claim.body.reason_code, 'CONTROL_DB_REQUIRED');
  } finally {
    sbFallback.cleanup();
  }

  // 3) Missing/dead daemon lease MUST fail closed, concurrent BEGIN IMMEDIATE transition to stopped MUST block writes,
  //    and mf_recover(mode="startup") MUST be rejected while the formal service is running!
  const sbLive = setupFormalSandbox({ createControlDb: true });
  try {
    // Missing lease -> rejected
    writeServiceLifecycleState(sbLive.formalControlRoot, {
      desired_service: 'running',
      phase: 'running',
      lease: null,
    });
    const server = createMilestoneFlowStdioMcpServer({
      configPath: sbLive.cfgPath,
      workspace: sbLive.workspace,
      forbiddenRoots: [sbLive.forbiddenRoot],
      env: sbLive.env,
    });
    const noLeaseClaim = await rpcCallTool(server, 23, 'mf_claim_card', {});
    assert.equal(noLeaseClaim.isError, true, 'Running state without valid owner lease MUST fail closed');

    // Dead PID lease -> rejected
    writeServiceLifecycleState(sbLive.formalControlRoot, {
      desired_service: 'running',
      phase: 'running',
      lease: {
        pid: 99999999,
        ppid: 1,
        pgid: 99999999,
        boot_id: 'test-boot',
        start_sec: '1',
        start_usec: '0',
      },
    });
    const deadLeaseClaim = await rpcCallTool(server, 231, 'mf_claim_card', {});
    assert.equal(deadLeaseClaim.isError, true, 'Dead PID lease MUST fail closed');
    assert.equal(deadLeaseClaim.body.reason_code, 'SERVICE_LEASE_INVALID');

    // Mismatched birth identity against a live PID (process.ppid with forged start_sec) -> rejected!
    if (process.ppid > 1) {
      writeServiceLifecycleState(sbLive.formalControlRoot, {
        desired_service: 'running',
        phase: 'running',
        lease: {
          pid: process.ppid,
          ppid: 1,
          pgid: process.ppid,
          boot_id: 'forged-boot-id',
          start_sec: '1',
          start_usec: '0',
        },
      });
      const reusedLeaseClaim = await rpcCallTool(server, 232, 'mf_claim_card', {});
      assert.equal(reusedLeaseClaim.isError, true, 'Birth-mismatched live PID lease MUST fail closed');
      assert.equal(reusedLeaseClaim.body.reason_code, 'SERVICE_LEASE_INVALID');
    }

    // Valid live lease (genuine OS birth identity) -> mf_recover(mode="startup") MUST be blocked while running!
    writeServiceLifecycleState(sbLive.formalControlRoot, {
      desired_service: 'running',
      phase: 'running',
      lease: realSelfLease(sbLive.formalControlRoot),
    });
    const startupWhileRunning = await rpcCallTool(server, 24, 'mf_recover', { mode: 'startup' });
    assert.equal(startupWhileRunning.isError, true, 'mf_recover(mode="startup") MUST fail closed while service is running');
    assert.equal(startupWhileRunning.body.reason_code, 'STARTUP_RECOVER_WHILE_RUNNING');

    // Simulate concurrent lifecycle lock held by stopService (BEGIN IMMEDIATE on service-state.sqlite):
    // MCP write fence MUST block and fail closed without writing to project.sqlite!
    const locker = openCompatSqlite(join(sbLive.formalControlRoot, 'service-state.sqlite'), { readonly: false });
    locker.exec('BEGIN IMMEDIATE');
    try {
      const contended = await rpcCallTool(server, 25, 'mf_claim_card', { idempotency_key: 'contended-1' });
      assert.equal(contended.isError, true, 'Active service-state.sqlite write lock MUST block concurrent MCP write');
    } finally {
      locker.exec('ROLLBACK');
      locker.close();
    }
    const projCheck = openCompatSqlite(sbLive.projectDbPath, { readonly: true });
    const resCount = projCheck.prepare('SELECT COUNT(*) AS cnt FROM budget_reservations').get().cnt;
    projCheck.close();
    assert.equal(resCount, 0, 'Contended MCP write must leave zero project reservations');
  } finally {
    sbLive.cleanup();
  }
});

test('M2-MCP-P1-08: enforces same-PID birth identity, mandatory discovery.json instance_id, and shared daemon/MCP write lock serialization', { timeout: 20000 }, async () => {
  const sb = setupFormalSandbox({ createControlDb: true });
  try {
    const server = createMilestoneFlowStdioMcpServer({
      configPath: sb.cfgPath,
      workspace: sb.workspace,
      forbiddenRoots: [sb.forbiddenRoot],
      env: sb.env,
    });

    // 1) Forged birth identity on SAME PID (`process.pid`) MUST be rejected (no self-PID bypass!)
    writeFileSync(join(sb.formalControlRoot, 'discovery.json'), JSON.stringify({ instance_id: 'svc-inst-1' }));
    writeServiceLifecycleState(sb.formalControlRoot, {
      instance_id: 'svc-inst-1',
      desired_service: 'running',
      phase: 'running',
      lease: {
        pid: process.pid,
        ppid: process.ppid,
        pgid: process.pid,
        boot_id: 'forged-same-pid-boot',
        start_sec: '1',
        start_usec: '0',
      },
    });
    const forgedSelfPid = await rpcCallTool(server, 30, 'mf_claim_card', { idempotency_key: 'forged-self' });
    assert.equal(forgedSelfPid.isError, true, 'Forged same-PID lease MUST be rejected without self-PID bypass');
    assert.equal(forgedSelfPid.body.reason_code, 'SERVICE_LEASE_INVALID');

    // 2) Missing discovery.json MUST be rejected (even with a genuine process birth identity!)
    const { inspectProcessBirth } = await import('../../src/application/process-identity.ts');
    const selfBirth = inspectProcessBirth(process.pid, sb.formalControlRoot);
    assert.ok(selfBirth.identity, 'Host process birth identity must be inspectable');
    writeServiceLifecycleState(sb.formalControlRoot, {
      instance_id: 'svc-inst-1',
      desired_service: 'running',
      phase: 'running',
      lease: selfBirth.identity,
    });
    rmSync(join(sb.formalControlRoot, 'discovery.json'), { force: true });
    const missingDisc = await rpcCallTool(server, 31, 'mf_claim_card', { idempotency_key: 'missing-disc' });
    assert.equal(missingDisc.isError, true, 'Missing discovery.json MUST block mutating MCP writes');
    assert.equal(missingDisc.body.reason_code, 'DISCOVERY_REQUIRED');

    // 3) discovery.json lacking string instance_id (numeric or absent) MUST fail closed!
    writeFileSync(join(sb.formalControlRoot, 'discovery.json'), JSON.stringify({ instance_id: 12345 }));
    const nonStrDisc = await rpcCallTool(server, 32, 'mf_claim_card', { idempotency_key: 'nonstr-disc' });
    assert.equal(nonStrDisc.isError, true, 'Non-string discovery.json instance_id MUST block mutating MCP writes');
    assert.equal(nonStrDisc.body.reason_code, 'DISCOVERY_INVALID');

    writeFileSync(join(sb.formalControlRoot, 'discovery.json'), JSON.stringify({}));
    const emptyDisc = await rpcCallTool(server, 33, 'mf_claim_card', { idempotency_key: 'empty-disc' });
    assert.equal(emptyDisc.isError, true, 'Missing discovery.json instance_id MUST block mutating MCP writes');
    assert.equal(emptyDisc.body.reason_code, 'DISCOVERY_INVALID');

    // 4) Valid discovery.json + genuine birth identity -> shared daemon/MCP single-writer coordination!
    writeFileSync(join(sb.formalControlRoot, 'discovery.json'), JSON.stringify({ instance_id: 'svc-inst-1' }));
    const { withControlPlaneWriteLock } = await import('../../src/application/write-coordinator.ts');
    const locker = openCompatSqlite(join(sb.formalControlRoot, 'service-state.sqlite'), { readonly: false });
    locker.exec('BEGIN IMMEDIATE');
    let daemonLockContended = false;
    try {
      withControlPlaneWriteLock(sb.formalControlRoot, () => 'should-not-run', { busyTimeoutMs: 50 });
    } catch {
      daemonLockContended = true;
    } finally {
      locker.exec('ROLLBACK');
      locker.close();
    }
    assert.equal(daemonLockContended, true, 'Daemon write coordinator MUST serialize on the exact same service-state.sqlite BEGIN IMMEDIATE lock');

    // 5) Concurrent MCP mutating writes + daemon recovery & runner tick across two processes MUST leave paired consistent dual-DB state!
    const { spawn } = await import('node:child_process');
    const childScript = `
      const { createMilestoneFlowStdioMcpServer } = await import(${JSON.stringify(new URL('../../src/mcp/stdio-server.ts', import.meta.url).href)});
      const srv = createMilestoneFlowStdioMcpServer({
        configPath: ${JSON.stringify(sb.cfgPath)},
        workspace: ${JSON.stringify(sb.workspace)},
        forbiddenRoots: [${JSON.stringify(sb.forbiddenRoot)}],
        env: ${JSON.stringify(sb.env)},
      });
      const out = await srv.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'mf_claim_card', arguments: { idempotency_key: 'concurrent-claim-1' } } }));
      process.stdout.write(out + '\\n');
    `;
    const childDone = new Promise((resolve, reject) => {
      const cp = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
        env: { ...process.env, ...sb.env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      cp.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
      cp.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
      cp.on('error', reject);
      cp.on('close', (code) => resolve({ code, stdout, stderr }));
    });

    // Concurrently run daemon business writes & startup/online reconciliation using shared write coordinator!
    const { reconcileProjectRunsOnStartup } = await import('../../src/application/recovery-startup.ts');
    const pDb = openCompatSqlite(sb.projectDbPath, { readonly: false });
    const cDb = openCompatSqlite(sb.controlDbPath, { readonly: false });
    try {
      for (let i = 0; i < 3; i += 1) {
        await reconcileProjectRunsOnStartup({
          project_db: pDb,
          control_db: cDb,
          control_root: sb.formalControlRoot,
          formal_root: sb.workspace,
        });
      }
      const childRes = await childDone;
      assert.equal(childRes.code, 0, `Concurrent MCP child failed: ${childRes.stderr}`);
      const parsedChild = JSON.parse(childRes.stdout.trim());
      const toolBody = JSON.parse(parsedChild.result.content[0].text);
      assert.equal(parsedChild.result.isError, false, `Concurrent MCP claim failed: ${JSON.stringify(toolBody)}`);

      // Verify zero half-finished state: project budget_reservations and control account_reservations MUST match 1-to-1!
      const projRows = pDb.prepare('SELECT attempt_id, status FROM budget_reservations').all();
      const ctrlRows = cDb.prepare('SELECT attempt_id, status FROM account_reservations').all();
      assert.equal(projRows.length, 1);
      assert.equal(ctrlRows.length, 1);
      assert.equal(projRows[0].attempt_id, ctrlRows[0].attempt_id);
      assert.equal(projRows[0].status, ctrlRows[0].status);
    } finally {
      pDb.close();
      cDb.close();
    }
  } finally {
    sb.cleanup();
  }
});
