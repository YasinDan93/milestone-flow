import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  approveAndStartPlan,
  ensureAutonomousDeliverySchema,
} from '../../src/application/autonomous-runner-plan.ts';
import { inspectProcessBirth } from '../../src/application/process-identity.ts';
import { setWorkspaceHostGrant } from '../../src/host/shared/workspace-runtime.ts';
import { loadMilestoneFlowMcpConfig } from '../../src/mcp/config.ts';
import { createMilestoneFlowStdioMcpServer } from '../../src/mcp/stdio-server.ts';
import { foundationMigration, initializeDatabase } from '../../src/storage/project-store.ts';
import { openCompatSqlite } from '../../src/storage/sqlite-compat.ts';

function setupMcpSandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mf-stdio-mcp-')));
  const forbiddenRoot = join(root, 'forbidden');
  const mfHome = join(root, 'mf-home');
  const workspace = join(root, 'workspace');
  const cfgDir = join(mfHome, 'config');
  mkdirSync(forbiddenRoot, { recursive: true });
  mkdirSync(join(workspace, 'src'), { recursive: true });
  mkdirSync(cfgDir, { recursive: true });

  const env = {
    HOME: join(root, 'fake-home'),
    MILESTONE_FLOW_HOME: mfHome,
  };

  return {
    root,
    forbiddenRoot,
    mfHome,
    workspace,
    cfgDir,
    env,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function seedAuthorizedStores(workspace, mfHome, principal = 'owner:local') {
  const mfDir = join(workspace, '.milestone-flow');
  const controlDir = join(mfHome, 'user-data', 'control');
  mkdirSync(mfDir, { recursive: true });
  mkdirSync(controlDir, { recursive: true });
  const projectDb = openCompatSqlite(join(mfDir, 'state.sqlite'), { readonly: false });
  const controlDb = openCompatSqlite(join(controlDir, 'control.sqlite'), { readonly: false });
  const selfBirth = inspectProcessBirth(process.pid, controlDir);
  assert.ok(selfBirth.identity, 'Host process birth identity must be inspectable');
  const svcDb = openCompatSqlite(join(controlDir, 'service-state.sqlite'), { readonly: false });
  svcDb.exec('CREATE TABLE IF NOT EXISTS service_state (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL)');
  svcDb
    .prepare('INSERT INTO service_state(id, body) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET body=excluded.body')
    .run(
      JSON.stringify({
        instance_id: 'svc-stdio-test-1',
        desired_service: 'running',
        phase: 'running',
        state_version: 1,
        lease: selfBirth.identity,
        identity: null,
        events: [],
        launches: {},
      }),
    );
  svcDb.close();
  writeFileSync(join(controlDir, 'discovery.json'), JSON.stringify({ instance_id: 'svc-stdio-test-1' }));
  const projectId = randomUUID();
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
  approveAndStartPlan({
    project_db: projectDb,
    control_db: controlDb,
    project_id: projectId,
    approval_id: 'owner-approval-stdio-1',
    actor_ref: principal,
    session_ref: 'owner-session-stdio',
    plan: {
      milestone_id: 'M2-STDIO',
      packages: [{ package_id: 'pkg-1' }],
      cards: [
        {
          card_id: 'card-1',
          package_id: 'pkg-1',
          allowed_paths: ['src/hello.ts'],
          initial_prompt: 'Create hello.ts',
          model: 'test-model',
          checks: [{ id: 'c1', command: 'true' }],
        },
      ],
      budget_limit_units: 2,
      overhead_budget_limit_units: 1,
    },
  });
  setWorkspaceHostGrant(projectDb, { principal, status: 'active' });
  projectDb.close();
  controlDb.close();
  return { projectId };
}

test('MCP-STDIO-01: config loader enforces key whitelist, refuses symlinks, workspace placement, and forbidden roots', () => {
  const sb = setupMcpSandbox();
  try {
    const validCfg = join(sb.cfgDir, 'mcp.json');
    writeFileSync(
      validCfg,
      JSON.stringify({
        schemaVersion: 1,
        storageRoot: sb.mfHome,
        workspaces: [{ path: sb.workspace, authenticatedPrincipal: 'owner:local', isolationMode: 'docker' }],
      }),
    );
    const okRes = loadMilestoneFlowMcpConfig(validCfg, [sb.forbiddenRoot], sb.env);
    assert.equal(okRes.ok, true);

    // Unknown top-level key rejected
    const extraKeyCfg = join(sb.cfgDir, 'mcp-extra.json');
    writeFileSync(
      extraKeyCfg,
      JSON.stringify({
        schemaVersion: 1,
        trustOverride: true,
        workspaces: [{ path: sb.workspace, authenticatedPrincipal: 'owner:local' }],
      }),
    );
    assert.equal(loadMilestoneFlowMcpConfig(extraKeyCfg, [sb.forbiddenRoot], sb.env).ok, false);

    // Symlink config rejected
    const linkCfg = join(sb.cfgDir, 'mcp-link.json');
    symlinkSync(validCfg, linkCfg);
    assert.equal(loadMilestoneFlowMcpConfig(linkCfg, [sb.forbiddenRoot], sb.env).ok, false);

    // Config inside workspace rejected
    const inWsCfg = join(sb.workspace, 'mcp.json');
    writeFileSync(inWsCfg, JSON.stringify({ schemaVersion: 1, workspaces: [{ path: sb.workspace, authenticatedPrincipal: 'owner:local' }] }));
    assert.equal(loadMilestoneFlowMcpConfig(inWsCfg, [sb.forbiddenRoot], sb.env).ok, false);

    // Config inside forbidden root rejected
    const inForbCfg = join(sb.forbiddenRoot, 'mcp.json');
    writeFileSync(inForbCfg, JSON.stringify({ schemaVersion: 1, workspaces: [{ path: sb.workspace, authenticatedPrincipal: 'owner:local' }] }));
    assert.equal(loadMilestoneFlowMcpConfig(inForbCfg, [sb.forbiddenRoot], sb.env).ok, false);
  } finally {
    sb.cleanup();
  }
});

test('MCP-STDIO-02: stdio JSON-RPC server runs initialize/ping/tools/list/tools/call end-to-end and blocks authority spoofing', async () => {
  const sb = setupMcpSandbox();
  try {
    const cfgPath = join(sb.cfgDir, 'mcp.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 1,
        storageRoot: sb.mfHome,
        workspaces: [{ path: sb.workspace, authenticatedPrincipal: 'owner:local', isolationMode: 'docker' }],
      }),
    );

    const server = createMilestoneFlowStdioMcpServer({
      configPath: cfgPath,
      workspace: sb.workspace,
      forbiddenRoots: [sb.forbiddenRoot],
      env: sb.env,
    });
    assert.equal(server.state, 'ready');

    // initialize + notification (no response) + ping + tools/list
    const initResp = JSON.parse(
      await server.handleLine(
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
      ),
    );
    assert.equal(initResp.result.protocolVersion, '2025-06-18');
    assert.equal(initResp.result.serverInfo.name, 'milestone-flow-mcp');

    assert.equal(
      await server.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })),
      null,
    );

    const pingResp = JSON.parse(await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })));
    assert.deepEqual(pingResp.result, {});

    const listResp = JSON.parse(await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' })));
    assert.deepEqual(
      listResp.result.tools.map((t) => t.name),
      ['mf_status', 'mf_claim_card', 'mf_submit_candidate', 'mf_request_review', 'mf_get_presentation', 'mf_recover'],
    );

    // Blank workspace: mf_status returns isError=true NO_AUTHORIZED_PROJECT and creates ZERO files!
    const blankCall = JSON.parse(
      await server.handleLine(
        JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'mf_status', arguments: {} } }),
      ),
    );
    assert.equal(blankCall.result.isError, true);
    assert.equal(JSON.parse(blankCall.result.content[0].text).reason_code, 'NO_AUTHORIZED_PROJECT');
    assert.equal(existsSync(join(sb.workspace, '.milestone-flow')), false);

    // Seed authorized stores -> full mf_status -> mf_claim_card -> mf_submit_candidate -> mf_request_review flow!
    seedAuthorizedStores(sb.workspace, sb.mfHome, 'owner:local');

    const statusCall = JSON.parse(
      await server.handleLine(
        JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'mf_status', arguments: {} } }),
      ),
    );
    assert.equal(statusCall.result.isError, false);
    const statusBody = JSON.parse(statusCall.result.content[0].text);
    assert.equal(statusBody.isolation_mode, 'docker');
    assert.equal(statusBody.active_run.milestone_id, 'M2-STDIO');

    // Authority spoofing rejected with FORBIDDEN
    const spoofCall = JSON.parse(
      await server.handleLine(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: { name: 'mf_status', arguments: { actor_ref: 'fake-owner' } },
        }),
      ),
    );
    assert.equal(spoofCall.result.isError, true);
    assert.equal(JSON.parse(spoofCall.result.content[0].text).reason_code, 'FORBIDDEN_AUTHORITY_KEY');

    // Claim -> submit -> request_review over stdio JSON-RPC
    const claimResp = JSON.parse(
      await server.handleLine(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: { name: 'mf_claim_card', arguments: { idempotency_key: 'stdio-claim-1' } },
        }),
      ),
    );
    assert.equal(claimResp.result.isError, false);
    const attemptId = JSON.parse(claimResp.result.content[0].text).attempt_id;

    writeFileSync(join(sb.workspace, 'src', 'hello.ts'), 'export const hello = () => "world";\n');
    const subResp = JSON.parse(
      await server.handleLine(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 8,
          method: 'tools/call',
          params: { name: 'mf_submit_candidate', arguments: { attempt_id: attemptId } },
        }),
      ),
    );
    assert.equal(subResp.result.isError, false);
    const digest = JSON.parse(subResp.result.content[0].text).candidate_digest;

    const revResp = JSON.parse(
      await server.handleLine(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 9,
          method: 'tools/call',
          params: { name: 'mf_request_review', arguments: { attempt_id: attemptId, candidate_digest: digest } },
        }),
      ),
    );
    assert.equal(revResp.result.isError, false);
    assert.equal(JSON.parse(revResp.result.content[0].text).delivery, 'dispatchable');
  } finally {
    sb.cleanup();
  }
});
