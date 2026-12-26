import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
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
import { runAgyHookEntry } from '../../src/host/agy/hook-entry.ts';
import { loadAgyConversationState } from '../../src/host/agy/conversation-state.ts';
import { MF_AGY_CONTEXT_PREFIX, MF_AGY_SUPERSEDE_NOTICE } from '../../src/host/agy/hook-runtime.ts';
import { runClaudeHookEntry } from '../../src/host/claude-code/hook-entry.ts';
import { parseClaudeFailureError } from '../../src/host/claude-code/tool-event-mapper.ts';
import { runCodexHookEntry } from '../../src/host/codex/hook-entry.ts';
import { runGrokBuildHookEntry } from '../../src/host/grokbuild/hook-entry.ts';
import { assessGrokBuildVersion } from '../../src/host/grokbuild/version-matrix.ts';
import { runOpenCodeHookEntry } from '../../src/host/opencode/hook-entry.ts';
import {
  assessOpenCodeVersion,
  isOpenCodeV2Version,
} from '../../src/host/opencode/version-matrix.ts';
import { setWorkspaceHostGrant } from '../../src/host/shared/workspace-runtime.ts';
import { foundationMigration, initializeDatabase } from '../../src/storage/project-store.ts';
import { openCompatSqlite } from '../../src/storage/sqlite-compat.ts';

function createSandboxRoot() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mf-thin-hooks-')));
  const forbiddenRoot = join(root, 'forbidden-tmp');
  const mfHome = join(root, 'mf-home');
  const workspace = join(root, 'workspace');
  const codexHome = join(root, 'codex-home');
  const agyDataDir = join(root, 'agy-data');
  const agyStateDir = join(mfHome, 'state', 'agy-test');
  const cfgDir = join(mfHome, 'config');
  const logDir = join(mfHome, 'logs');
  mkdirSync(forbiddenRoot, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(agyDataDir, { recursive: true });
  mkdirSync(agyStateDir, { recursive: true });
  mkdirSync(cfgDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });
  const env = {
    HOME: join(root, 'fake-home'),
    MILESTONE_FLOW_HOME: mfHome,
    CLAUDE_CONFIG_DIR: join(root, 'claude-cfg'),
    CODEX_HOME: codexHome,
  };
  return {
    root,
    forbiddenRoot,
    mfHome,
    workspace,
    codexHome,
    agyDataDir,
    agyStateDir,
    cfgDir,
    logDir,
    env,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function seedAuthorizedProject(workspace, principal = 'owner:local') {
  const mfDir = join(workspace, '.milestone-flow');
  mkdirSync(mfDir, { recursive: true });
  const dbPath = join(mfDir, 'state.sqlite');
  const db = openCompatSqlite(dbPath, { readonly: false });
  const projectId = randomUUID();
  initializeDatabase(db, foundationMigration('project'), () => {
    db.prepare(
      'INSERT INTO project_meta(singleton, project_id, store_id, epoch, state_version, event_sequence) VALUES(1,?,?,?,0,?)',
    ).run(projectId, randomUUID(), randomUUID(), '0');
  });
  ensureAutonomousDeliverySchema(db, null);
  approveAndStartPlan({
    project_db: db,
    project_id: projectId,
    approval_id: 'approval-hook-1',
    actor_ref: principal,
    session_ref: 'owner-session-1',
    plan: {
      milestone_id: 'M2-HOOKS',
      packages: [{ package_id: 'pkg-a' }],
      cards: [
        {
          card_id: 'card-a1',
          package_id: 'pkg-a',
          allowed_paths: ['src/app.ts'],
          initial_prompt: 'Build app',
          model: 'test-model',
          checks: [{ id: 'c1', command: 'true' }],
        },
      ],
      budget_limit_units: 5,
    },
  });
  setWorkspaceHostGrant(db, { principal, status: 'active' });
  db.close();
  return { dbPath, projectId };
}

test('HOST-CLAUDE-01: Claude Code thin hook enforces config trust, injects prompt-free context, parses Exit code 1..255 strictly, and logs zero plaintext', () => {
  const sb = createSandboxRoot();
  try {
    const auditLog = join(sb.logDir, 'claude.jsonl');
    const cfgPath = join(sb.cfgDir, 'claude.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 1,
        workspace: sb.workspace,
        authenticatedPrincipal: 'owner:local',
        claudeCodeVersion: '2.1.340',
        auditLog,
        storageRoot: sb.mfHome,
      }),
    );

    // Blank workspace: never creates .milestone-flow and outputs empty stdout
    const blankRes = runClaudeHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        session_id: 'sess-1',
        prompt_id: 'prompt-1',
        cwd: sb.workspace,
        prompt: 'TOP_SECRET_USER_PROMPT_DO_NOT_ECHO',
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(blankRes.exitCode, 0);
    assert.equal(blankRes.stderr, '');
    assert.equal(blankRes.stdout, '');
    assert.equal(blankRes.reason, 'no_authorized_project');
    assert.equal(existsSync(join(sb.workspace, '.milestone-flow')), false);

    // Seed authorized project -> UserPromptSubmit injects context without echoing prompt
    const { dbPath } = seedAuthorizedProject(sb.workspace, 'owner:local');
    const promptRes1 = runClaudeHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        session_id: 'sess-1',
        prompt_id: 'prompt-1',
        cwd: sb.workspace,
        prompt: 'TOP_SECRET_USER_PROMPT_DO_NOT_ECHO',
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(promptRes1.exitCode, 0);
    assert.equal(promptRes1.stderr, '');
    assert.equal(promptRes1.reason, 'injected');
    assert.ok(promptRes1.deliveryId && promptRes1.deliveryId.startsWith('dlv-mf-claude-'));
    const injected = JSON.parse(promptRes1.stdout);
    assert.equal(injected.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.ok(injected.hookSpecificOutput.additionalContext.includes('M2-HOOKS'));
    assert.ok(!promptRes1.stdout.includes('TOP_SECRET_USER_PROMPT_DO_NOT_ECHO'));

    // Deterministic deliveryId on retry
    const promptRes2 = runClaudeHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        session_id: 'sess-1',
        prompt_id: 'prompt-1',
        cwd: sb.workspace,
        prompt: 'TOP_SECRET_USER_PROMPT_DO_NOT_ECHO',
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(promptRes2.deliveryId, promptRes1.deliveryId);
    assert.equal(promptRes2.stdout, promptRes1.stdout);

    // Strict Exit code parser boundaries
    assert.deepEqual(parseClaudeFailureError('Exit code 3\nfailed output'), {
      ok: true,
      exitCode: 3,
      output: 'failed output',
    });
    for (const bad of ['Exit code 0\nx', 'Exit code 03\nx', 'Exit code 256\nx', 'Exit code +3\nx', 'Exit code 3 \nx', 'Exit code 3\r\nx']) {
      assert.equal(parseClaudeFailureError(bad).ok, false, `must reject: ${JSON.stringify(bad)}`);
    }

    // PostToolUse success + idempotent replay + conflict rejection
    const okToolPayload = JSON.stringify({
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      session_id: 'sess-1',
      prompt_id: 'prompt-1',
      tool_use_id: 'call-1',
      cwd: sb.workspace,
      tool_input: { command: 'echo SUPER_SECRET_CMD_1' },
      tool_response: { stdout: 'SUPER_SECRET_OUT_1', stderr: '', interrupted: false, isImage: false, noOutputExpected: false },
    });
    const t1 = runClaudeHookEntry({ argv: ['--config', cfgPath], stdinText: okToolPayload, env: sb.env, forbiddenRoots: [sb.forbiddenRoot] });
    assert.equal(t1.reason, 'recorded');
    assert.equal(t1.stdout, '');
    const t1Replay = runClaudeHookEntry({ argv: ['--config', cfgPath], stdinText: okToolPayload, env: sb.env, forbiddenRoots: [sb.forbiddenRoot] });
    assert.equal(t1Replay.reason, 'already_recorded');
    assert.equal(t1Replay.observationId, t1.observationId);

    const conflictPayload = JSON.stringify({
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      session_id: 'sess-1',
      prompt_id: 'prompt-1',
      tool_use_id: 'call-1',
      cwd: sb.workspace,
      tool_input: { command: 'echo DIFFERENT_CMD' },
      tool_response: { stdout: 'changed', stderr: '', interrupted: false },
    });
    const tConflict = runClaudeHookEntry({ argv: ['--config', cfgPath], stdinText: conflictPayload, env: sb.env, forbiddenRoots: [sb.forbiddenRoot] });
    assert.equal(tConflict.reason, 'observation_conflict');

    // PostToolUseFailure with Exit code 7 (ignores tool_response)
    const failPayload = JSON.stringify({
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'Bash',
      session_id: 'sess-1',
      prompt_id: 'prompt-1',
      tool_use_id: 'call-2',
      cwd: sb.workspace,
      tool_input: { command: 'exit 7' },
      is_interrupt: false,
      error: 'Exit code 7\nboom-line',
      tool_response: { stdout: 'ignored', stderr: '', interrupted: false },
    });
    const tFail = runClaudeHookEntry({ argv: ['--config', cfgPath], stdinText: failPayload, env: sb.env, forbiddenRoots: [sb.forbiddenRoot] });
    assert.equal(tFail.reason, 'recorded');

    // Background command rejected
    const bgRes = runClaudeHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        session_id: 'sess-1',
        prompt_id: 'prompt-1',
        tool_use_id: 'call-bg',
        cwd: sb.workspace,
        tool_input: { command: 'sleep 1', run_in_background: true },
        tool_response: { stdout: '', stderr: '', interrupted: false },
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(bgRes.reason, 'background_command');

    // Verify stored observations in SQLite & zero secrets/prompts/commands/outputs in audit JSONL
    const db = openCompatSqlite(dbPath, { readonly: true });
    const obsRows = db.prepare('SELECT event_id, exit_code, output_excerpt FROM host_command_observations ORDER BY event_id').all();
    db.close();
    assert.equal(obsRows.length, 2);
    assert.equal(obsRows[0].exit_code, 0);
    assert.equal(obsRows[1].exit_code, 7);

    const auditText = readFileSync(auditLog, 'utf8');
    assert.ok(!auditText.includes('TOP_SECRET_USER_PROMPT_DO_NOT_ECHO'));
    assert.ok(!auditText.includes('SUPER_SECRET_CMD_1'));
    assert.ok(!auditText.includes('SUPER_SECRET_OUT_1'));
    assert.ok(!auditText.includes('boom-line'));

    // Version mismatch fails closed silently
    const badVerCfg = join(sb.cfgDir, 'claude-bad-ver.json');
    writeFileSync(badVerCfg, JSON.stringify({ schemaVersion: 1, workspace: sb.workspace, authenticatedPrincipal: 'owner:local', claudeCodeVersion: '9.9.9', storageRoot: sb.mfHome }));
    const badVerRes = runClaudeHookEntry({ argv: ['--config', badVerCfg], stdinText: okToolPayload, env: sb.env, forbiddenRoots: [sb.forbiddenRoot] });
    assert.equal(badVerRes.exitCode, 0);
    assert.equal(badVerRes.stderr, '');
    assert.equal(badVerRes.reason, 'unsupported_version');
  } finally {
    sb.cleanup();
  }
});

test('HOST-CODEX-01: Codex thin hook injects context and verifies transcript_path strictly inside CODEX_HOME', () => {
  const sb = createSandboxRoot();
  try {
    seedAuthorizedProject(sb.workspace, 'owner:local');
    const auditLog = join(sb.logDir, 'codex.jsonl');
    const cfgPath = join(sb.cfgDir, 'codex.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 1,
        workspace: sb.workspace,
        authenticatedPrincipal: 'owner:local',
        codexHome: sb.codexHome,
        codexVersion: '0.174.0-alpha.17',
        auditLog,
        storageRoot: sb.mfHome,
      }),
    );

    const promptRes = runCodexHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        session_id: 'codex-s1',
        turn_id: 'turn-1',
        cwd: sb.workspace,
        prompt: 'CODEX_SECRET_PROMPT',
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(promptRes.reason, 'injected');
    assert.ok(promptRes.stdout.includes('M2-HOOKS'));
    assert.ok(!promptRes.stdout.includes('CODEX_SECRET_PROMPT'));

    // Valid transcript strictly inside codexHome
    const sessionDir = join(sb.codexHome, 'sessions');
    mkdirSync(sessionDir, { recursive: true });
    const transcriptPath = join(sessionDir, 'rollout-1.jsonl');
    writeFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          thread_id: 'codex-s1',
          turn_id: 'turn-1',
          item: {
            type: 'CommandExecution',
            id: 'call-c1',
            status: 'completed',
            exit_code: 0,
            aggregated_output: 'CODEX_OUT_SECRET',
            command: ['/bin/zsh', '-lc', 'echo codex-ok'],
          },
        },
      }) + '\n',
    );

    const toolRes = runCodexHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        session_id: 'codex-s1',
        turn_id: 'turn-1',
        tool_use_id: 'call-c1',
        cwd: sb.workspace,
        transcript_path: transcriptPath,
        tool_input: { command: 'echo codex-ok' },
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      transcriptRetry: { attempts: 1, delayMs: 0 },
    });
    assert.equal(toolRes.reason, 'recorded');
    assert.equal(toolRes.stdout, '');

    // Symlink transcript rejected as transcript_untrusted
    const linkPath = join(sessionDir, 'symlink.jsonl');
    symlinkSync(transcriptPath, linkPath);
    const linkRes = runCodexHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        session_id: 'codex-s1',
        turn_id: 'turn-1',
        tool_use_id: 'call-c2',
        cwd: sb.workspace,
        transcript_path: linkPath,
        tool_input: { command: 'echo codex-ok' },
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
      transcriptRetry: { attempts: 1, delayMs: 0 },
    });
    assert.equal(linkRes.reason, 'transcript_untrusted');

    const auditText = readFileSync(auditLog, 'utf8');
    assert.ok(!auditText.includes('CODEX_SECRET_PROMPT'));
    assert.ok(!auditText.includes('CODEX_OUT_SECRET'));
  } finally {
    sb.cleanup();
  }
});

test('HOST-AGY-01: AGY thin hook enforces protojson, fingerprint dedup, single supersede notice, desktop double-header, and R-6a cursor advancement', () => {
  const sb = createSandboxRoot();
  try {
    const { dbPath } = seedAuthorizedProject(sb.workspace, 'owner:local');
    const auditLog = join(sb.logDir, 'agy.jsonl');
    const cfgPath = join(sb.cfgDir, 'agy.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 1,
        workspace: sb.workspace,
        authenticatedPrincipal: 'owner:local',
        agyVersion: '1.4.10',
        agyDataDir: sb.agyDataDir,
        stateDir: sb.agyStateDir,
        auditLog,
        storageRoot: sb.mfHome,
      }),
    );

    const convId = 'conv-agy-1';
    const transcriptDir = join(sb.agyDataDir, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(transcriptDir, { recursive: true });
    const transcriptPath = join(transcriptDir, 'transcript_full.jsonl');

    // Turn 1: invocationNum=0, initialNumSteps=2 -> initializes cursor at 2 & injects protojson
    const turn1 = runAgyHookEntry({
      argv: ['--config', cfgPath, '--event', 'PreInvocation'],
      stdinText: JSON.stringify({
        conversationId: convId,
        workspacePaths: [sb.workspace],
        transcriptPath,
        invocationNum: 0,
        initialNumSteps: 2,
        lastUserInput: 'AGY_SECRET_PROMPT',
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(turn1.exitCode, 0);
    assert.equal(turn1.stderr, '');
    assert.equal(turn1.reason, 'injected');
    assert.equal(turn1.receiptReason, 'cursor_initialized');
    const parsedOut1 = JSON.parse(turn1.stdout);
    assert.deepEqual(Object.keys(parsedOut1), ['injectSteps']);
    const msg1 = parsedOut1.injectSteps[0].systemMessage.systemMessage;
    assert.ok(msg1.startsWith(MF_AGY_CONTEXT_PREFIX));
    assert.ok(!msg1.includes('AGY_SECRET_PROMPT'));

    // Write transcript with step 2 (PLANNER_RESPONSE) + step 3 (CLI single-header) + step 4 (Desktop double-header)
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          tool_calls: [
            { name: 'run_command', args: { CommandLine: 'echo cli-ok' } },
            { name: 'run_command', args: { CommandLine: 'exit 4' } },
          ],
        }),
        JSON.stringify({
          step_index: 3,
          type: 'GENERIC',
          status: 'DONE',
          content: 'Created At: 2026-12-08T00:00:00Z\nCompleted At: 2026-12-08T00:00:01Z\nCommand exited with code 0.\n\nCommand output:\nAGY_CLI_OUT\n',
        }),
        JSON.stringify({
          step_index: 4,
          type: 'GENERIC',
          status: 'DONE',
          content:
            'Created At: 2026-12-08T00:00:00Z\nCompleted At: 2026-12-08T00:00:01Z\nCreated At: 2026-12-08T00:00:00Z\nCompleted At: 2026-12-08T00:00:01Z\nCommand exited with code 4.\n\nNo output from the command.\n',
        }),
      ].join('\n') + '\n',
    );

    // Turn 2: same context -> unchanged_context -> stdout "{}" AND deferred receipts record steps 3 & 4!
    const turn2 = runAgyHookEntry({
      argv: ['--config', cfgPath, '--event', 'PreInvocation'],
      stdinText: JSON.stringify({
        conversationId: convId,
        workspacePaths: [sb.workspace],
        transcriptPath,
        invocationNum: 0,
        initialNumSteps: 5,
        lastUserInput: 'second turn',
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(turn2.stdout, '{}');
    assert.equal(turn2.reason, 'unchanged_context');
    assert.equal(turn2.receiptReason, 'recorded');
    assert.equal(turn2.receiptCount, 2);

    const stateAfter2 = loadAgyConversationState(sb.agyStateDir, convId);
    assert.equal(stateAfter2.status, 'ok');
    assert.equal(stateAfter2.state.scanFrom, 5);

    // Revoke grant -> Turn 3 appends step 5/6 in transcript -> MUST emit single supersede notice AND advance cursor to 7 (R-6a) with 0 new receipts!
    const dbMut = openCompatSqlite(dbPath, { readonly: false });
    setWorkspaceHostGrant(dbMut, { principal: 'owner:local', status: 'revoked' });
    dbMut.close();

    writeFileSync(
      transcriptPath,
      readFileSync(transcriptPath, 'utf8') +
        [
          JSON.stringify({
            step_index: 5,
            type: 'PLANNER_RESPONSE',
            tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo while-revoked' } }],
          }),
          JSON.stringify({
            step_index: 6,
            type: 'GENERIC',
            status: 'DONE',
            content: 'Created At: 2026-12-08T00:01:00Z\nCompleted At: 2026-12-08T00:01:01Z\nCommand exited with code 0.\n\nCommand output:\nrevoked-out\n',
          }),
        ].join('\n') +
        '\n',
    );

    const turn3 = runAgyHookEntry({
      argv: ['--config', cfgPath, '--event', 'PreInvocation'],
      stdinText: JSON.stringify({
        conversationId: convId,
        workspacePaths: [sb.workspace],
        transcriptPath,
        invocationNum: 0,
        initialNumSteps: 7,
        lastUserInput: 'third turn revoked',
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(turn3.reason, 'superseded_notice:grant_revoked');
    assert.equal(turn3.receiptReason, 'grant_revoked');
    assert.equal(turn3.receiptCount, 0);
    const supOut = JSON.parse(turn3.stdout);
    assert.equal(supOut.injectSteps[0].systemMessage.systemMessage, MF_AGY_SUPERSEDE_NOTICE);

    // R-6a check: cursor advanced to 7 even though grant was revoked!
    const stateAfter3 = loadAgyConversationState(sb.agyStateDir, convId);
    assert.equal(stateAfter3.status, 'ok');
    assert.equal(stateAfter3.state.scanFrom, 7);
    assert.equal(stateAfter3.state.lastFingerprint, 'none');

    // Subsequent revoked turn outputs "{}" (supersede notice is ONCE only!)
    const turn4 = runAgyHookEntry({
      argv: ['--config', cfgPath, '--event', 'PreInvocation'],
      stdinText: JSON.stringify({
        conversationId: convId,
        workspacePaths: [sb.workspace],
        transcriptPath,
        invocationNum: 0,
        initialNumSteps: 7,
        lastUserInput: 'fourth turn still revoked',
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(turn4.stdout, '{}');
    assert.equal(turn4.reason, 'grant_revoked');

    // Re-authorize grant & call Stop -> step 6 MUST NEVER be retroactively recorded (R-6a)!
    const dbReauth = openCompatSqlite(dbPath, { readonly: false });
    setWorkspaceHostGrant(dbReauth, { principal: 'owner:local', status: 'active' });
    dbReauth.close();

    const stopAfterReauth = runAgyHookEntry({
      argv: ['--config', cfgPath, '--event', 'Stop'],
      stdinText: JSON.stringify({
        conversationId: convId,
        workspacePaths: [sb.workspace],
        transcriptPath,
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(stopAfterReauth.stdout, '{}');
    assert.equal(stopAfterReauth.receiptCount, 0);

    const dbRead = openCompatSqlite(dbPath, { readonly: true });
    const count = dbRead.prepare('SELECT COUNT(*) AS cnt FROM host_command_observations').get().cnt;
    dbRead.close();
    assert.equal(count, 2, 'step 6 scanned while revoked must never be retroactively recorded');

    const auditText = readFileSync(auditLog, 'utf8');
    assert.ok(!auditText.includes('AGY_SECRET_PROMPT'));
    assert.ok(!auditText.includes('AGY_CLI_OUT'));
    assert.ok(!auditText.includes('revoked-out'));
  } finally {
    sb.cleanup();
  }
});

test('HOST-OPENCODE-01: OpenCode thin hook enforces fail-closed config/version/exit-code, migrates legacy 3-host SQLite table, and logs zero plaintext', () => {
  const sb = createSandboxRoot();
  try {
    // Version range boundaries (>= 1.0.0 and < 3.0.0)
    for (const v of ['1.0.0', '1.0.1', '1.25.3', '2.0.0', '2.6.7']) {
      assert.equal(assessOpenCodeVersion(v).status, 'supported', `expected ${v} supported`);
    }
    for (const v of ['0.9.9', '3.0.0', '1.0', '1.0.0-beta', 'v1.0.0', '01.0.0', '1.0.0 ', '', null, 1]) {
      assert.equal(assessOpenCodeVersion(v).status, 'unsupported', `expected ${JSON.stringify(v)} unsupported`);
    }
    assert.equal(isOpenCodeV2Version('1.19.5'), false);
    assert.equal(isOpenCodeV2Version('2.6.7'), true);
    assert.equal(isOpenCodeV2Version('3.0.0'), false);

    const auditLog = join(sb.logDir, 'opencode.jsonl');
    const cfgPath = join(sb.cfgDir, 'opencode.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 1,
        workspace: sb.workspace,
        authenticatedPrincipal: 'owner:local',
        opencodeVersion: '1.2.3',
        auditLog,
        storageRoot: sb.mfHome,
      }),
    );

    // Blank workspace: zero writes & empty stdout
    const blankRes = runOpenCodeHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        event: 'experimental.chat.system.transform',
        sessionID: 'oc-sess-1',
        cwd: sb.workspace,
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(blankRes.exitCode, 0);
    assert.equal(blankRes.stderr, '');
    assert.equal(blankRes.stdout, '');
    assert.equal(blankRes.reason, 'no_authorized_project');
    assert.equal(existsSync(join(sb.workspace, '.milestone-flow')), false);

    // Seed authorized project with a LEGACY 3-host host_command_observations table + existing row
    const { dbPath, projectId } = seedAuthorizedProject(sb.workspace, 'owner:local');
    const dbLegacy = openCompatSqlite(dbPath, { readonly: false });
    dbLegacy.exec(`
      CREATE TABLE host_command_observations (
        observation_id TEXT PRIMARY KEY NOT NULL,
        event_id TEXT NOT NULL UNIQUE,
        host TEXT NOT NULL CHECK(host IN ('claude_code', 'codex', 'agy')),
        project_id TEXT NOT NULL,
        run_id TEXT,
        attempt_id TEXT,
        command_sha256 TEXT NOT NULL,
        exit_code INTEGER NOT NULL,
        output_excerpt TEXT NOT NULL,
        content_digest TEXT NOT NULL,
        recorded_at TEXT NOT NULL
      ) STRICT;
    `);
    dbLegacy
      .prepare(
        `INSERT INTO host_command_observations(
          observation_id, event_id, host, project_id, run_id, attempt_id,
          command_sha256, exit_code, output_excerpt, content_digest, recorded_at)
         VALUES('obs-legacy-1','claude_code:s0:p0:c0','claude_code',?,NULL,NULL,'sha256:00',0,'legacy-ok','sha256:11','2026-12-01T00:00:00.000Z')`,
      )
      .run(projectId);
    dbLegacy.close();

    // Context injection via experimental.chat.system.transform and session.context
    const ctxRes = runOpenCodeHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        event: 'experimental.chat.system.transform',
        sessionID: 'oc-sess-1',
        cwd: sb.workspace,
        prompt: 'OC_SECRET_PROMPT_NEVER_ECHO',
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(ctxRes.exitCode, 0);
    assert.equal(ctxRes.stderr, '');
    assert.equal(ctxRes.reason, 'injected');
    assert.ok(ctxRes.deliveryId && ctxRes.deliveryId.startsWith('dlv-mf-opencode-'));
    const ctxJson = JSON.parse(ctxRes.stdout);
    assert.ok(ctxJson.additionalContext.includes('[milestone-flow]'));
    assert.equal(ctxJson.additionalContext.includes('OC_SECRET_PROMPT_NEVER_ECHO'), false);

    const ctxRes2 = runOpenCodeHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        event: 'session.context',
        sessionID: 'oc-sess-1',
        messageID: 'msg-2',
        directory: sb.workspace,
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(ctxRes2.reason, 'injected');
    assert.notEqual(ctxRes2.deliveryId, ctxRes.deliveryId);

    // tool.execute.after migrates legacy 3-host table atomically, preserves old row, records opencode row
    const toolOk = runOpenCodeHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        event: 'tool.execute.after',
        sessionID: 'oc-sess-1',
        callID: 'oc-call-1',
        tool: 'bash',
        cwd: sb.workspace,
        args: { command: 'npm test -- --secret-arg=OC_CMD_SECRET' },
        output: 'OC_OUTPUT_SECRET_OK',
        metadata: { exit: 0, output: 'OC_OUTPUT_SECRET_OK' },
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(toolOk.exitCode, 0);
    assert.equal(toolOk.reason, 'recorded');
    assert.ok(toolOk.observationId);

    // Idempotent replay vs conflict
    const toolReplay = runOpenCodeHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        event: 'tool.execute.after',
        sessionID: 'oc-sess-1',
        callID: 'oc-call-1',
        tool: 'bash',
        cwd: sb.workspace,
        args: { command: 'npm test -- --secret-arg=OC_CMD_SECRET' },
        output: 'OC_OUTPUT_SECRET_OK',
        metadata: { exit: 0 },
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(toolReplay.reason, 'already_recorded');
    assert.equal(toolReplay.observationId, toolOk.observationId);

    const toolConflict = runOpenCodeHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        event: 'tool.execute.after',
        sessionID: 'oc-sess-1',
        callID: 'oc-call-1',
        tool: 'bash',
        cwd: sb.workspace,
        args: { command: 'npm test -- --secret-arg=OC_CMD_SECRET' },
        output: 'DIFFERENT_OUTPUT',
        metadata: { exit: 1 },
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(toolConflict.reason, 'observation_conflict');

    // Non-zero exit code + relative in-workspace workdir
    const toolFail = runOpenCodeHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        event: 'tool.execute.after',
        sessionID: 'oc-sess-1',
        callID: 'oc-call-2',
        tool: 'Shell',
        cwd: sb.workspace,
        args: { command: 'exit 17', workdir: '.' },
        metadata: { exit: 17, output: 'failed-17' },
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(toolFail.reason, 'recorded');

    // Fail-closed rejections: missing exit code, invalid primary exit code (not masked by fallback),
    // non-shell tool, background, interrupted, timeout, cwd outside workspace, workdir escaping workspace
    for (const [label, payload, expectedReason] of [
      ['missing exit', { event: 'tool.execute.after', sessionID: 'oc-sess-1', callID: 'c3', tool: 'bash', cwd: sb.workspace, args: { command: 'echo hi' }, output: 'hi', metadata: {} }, 'exit_code_unavailable'],
      ['invalid primary exit not masked', { event: 'tool.execute.after', sessionID: 'oc-sess-1', callID: 'c4', tool: 'bash', cwd: sb.workspace, args: { command: 'echo hi' }, exit: 0, metadata: { exit: -1 } }, 'exit_code_unavailable'],
      ['non-shell tool', { event: 'tool.execute.after', sessionID: 'oc-sess-1', callID: 'c5', tool: 'read', cwd: sb.workspace, args: { command: 'echo hi' }, metadata: { exit: 0 } }, 'unsupported_tool'],
      ['background', { event: 'tool.execute.after', sessionID: 'oc-sess-1', callID: 'c6', tool: 'bash', cwd: sb.workspace, args: { command: 'sleep 1', background: true }, metadata: { exit: 0 } }, 'background_command'],
      ['interrupted', { event: 'tool.execute.after', sessionID: 'oc-sess-1', callID: 'c7', tool: 'bash', cwd: sb.workspace, args: { command: 'sleep 1' }, metadata: { exit: 130, interrupted: true } }, 'interrupted'],
      ['bash timeout', { event: 'tool.execute.after', sessionID: 'oc-sess-1', callID: 'c7b', tool: 'bash', cwd: sb.workspace, args: { command: 'sleep 99' }, metadata: { exit: 124, timeout: true } }, 'interrupted'],
      ['top-level timeout', { event: 'tool.execute.after', sessionID: 'oc-sess-1', callID: 'c7c', tool: 'bash', cwd: sb.workspace, args: { command: 'sleep 99' }, exit: 124, timeout: true }, 'interrupted'],
      ['conflicting metadata vs top-level exit', { event: 'tool.execute.after', sessionID: 'oc-sess-1', callID: 'c7d', tool: 'bash', cwd: sb.workspace, args: { command: 'echo hi' }, exit: 0, metadata: { exit: 2 } }, 'exit_code_unavailable'],
      ['outside cwd', { event: 'tool.execute.after', sessionID: 'oc-sess-1', callID: 'c8', tool: 'bash', cwd: sb.root, args: { command: 'ls' }, metadata: { exit: 0 } }, 'cwd_outside_workspace'],
      ['outside args.workdir relative', { event: 'tool.execute.after', sessionID: 'oc-sess-1', callID: 'c9', tool: 'bash', cwd: sb.workspace, args: { command: 'ls', workdir: '..' }, metadata: { exit: 0 } }, 'cwd_outside_workspace'],
      ['outside args.workdir absolute', { event: 'tool.execute.after', sessionID: 'oc-sess-1', callID: 'c10', tool: 'bash', cwd: sb.workspace, args: { command: 'ls', workdir: sb.root }, metadata: { exit: 0 } }, 'cwd_outside_workspace'],
    ]) {
      const r = runOpenCodeHookEntry({
        argv: ['--config', cfgPath],
        stdinText: JSON.stringify(payload),
        env: sb.env,
        forbiddenRoots: [sb.forbiddenRoot],
      });
      assert.equal(r.exitCode, 0, label);
      assert.equal(r.reason, expectedReason, label);
    }

    // Verify legacy row preserved + 2 opencode rows stored
    const dbCheck = openCompatSqlite(dbPath, { readonly: true });
    const rows = dbCheck
      .prepare('SELECT host, exit_code, event_id FROM host_command_observations ORDER BY event_id ASC')
      .all();
    dbCheck.close();
    assert.deepEqual(rows, [
      { host: 'claude_code', exit_code: 0, event_id: 'claude_code:s0:p0:c0' },
      { host: 'opencode', exit_code: 0, event_id: 'opencode:oc-sess-1:oc-call-1' },
      { host: 'opencode', exit_code: 17, event_id: 'opencode:oc-sess-1:oc-call-2' },
    ]);

    // Revoked grant blocks context & observation
    const dbRevoke = openCompatSqlite(dbPath, { readonly: false });
    setWorkspaceHostGrant(dbRevoke, { principal: 'owner:local', status: 'revoked' });
    dbRevoke.close();
    const revRes = runOpenCodeHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({ event: 'experimental.chat.system.transform', sessionID: 'oc-sess-1', cwd: sb.workspace }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(revRes.reason, 'grant_revoked');
    assert.equal(revRes.stdout, '');

    // Zero plaintext leakage in audit log
    const auditText = readFileSync(auditLog, 'utf8');
    assert.equal(auditText.includes('OC_SECRET_PROMPT_NEVER_ECHO'), false);
    assert.equal(auditText.includes('OC_CMD_SECRET'), false);
    assert.equal(auditText.includes('OC_OUTPUT_SECRET_OK'), false);
  } finally {
    sb.cleanup();
  }
});

test('HOST-OPENCODE-02: OpenCode 2.x (2.6.7) shell object output mapping fails closed on shellID, signal/killed, status=error, exitCode=null, and conflicts', () => {
  const sb = createSandboxRoot();
  try {
    const auditLog = join(sb.logDir, 'opencode-v2.jsonl');
    const cfgPath = join(sb.cfgDir, 'opencode-v2.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 1,
        workspace: sb.workspace,
        authenticatedPrincipal: 'owner:local',
        opencodeVersion: '2.6.7',
        auditLog,
        storageRoot: sb.mfHome,
      }),
    );
    const { dbPath } = seedAuthorizedProject(sb.workspace, 'owner:local');

    // session.context works cleanly under opencodeVersion 2.6.7
    const ctxV2 = runOpenCodeHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        event: 'session.context',
        sessionID: 'oc2-sess-1',
        messageID: 'oc2-msg-1',
        cwd: sb.workspace,
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(ctxV2.exitCode, 0);
    assert.equal(ctxV2.reason, 'injected');
    assert.ok(JSON.parse(ctxV2.stdout).additionalContext.includes('[milestone-flow]'));

    // OpenCode 2.6.7 completed shell tool output object ({ exitCode, output }) for exit 0 and exit 7
    const okZero = runOpenCodeHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        event: 'tool.execute.after',
        sessionID: 'oc2-sess-1',
        id: 'oc2-call-0',
        tool: 'shell',
        cwd: sb.workspace,
        input: { command: 'npm test', workdir: '.' },
        status: 'completed',
        result: {
          output: { exitCode: 0, output: 'OC2_PASS_SECRET' },
        },
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(okZero.exitCode, 0);
    assert.equal(okZero.reason, 'recorded');

    const okSeven = runOpenCodeHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        event: 'tool.execute.after',
        sessionID: 'oc2-sess-1',
        callID: 'oc2-call-7',
        tool: 'shell',
        cwd: sb.workspace,
        args: { command: 'exit 7' },
        status: 'completed',
        result: {
          output: { exitCode: 7, output: 'OC2_FAIL_7_SECRET' },
          content: [{ type: 'text', text: 'fallback' }],
        },
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(okSeven.exitCode, 0);
    assert.equal(okSeven.reason, 'recorded');

    // R4 P2-03: split exitCode & output text across layers must preserve output_excerpt (never shadowed by object choice)
    const splitMeta = runOpenCodeHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        event: 'tool.execute.after',
        sessionID: 'oc2-sess-1',
        callID: 'oc2-call-split-meta',
        tool: 'shell',
        cwd: sb.workspace,
        args: { command: 'echo split-meta' },
        status: 'completed',
        metadata: { exitCode: 0 },
        result: { metadata: { output: 'R4_SPLIT_META_TEXT' } },
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(splitMeta.exitCode, 0);
    assert.equal(splitMeta.reason, 'recorded');

    const splitOut = runOpenCodeHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        event: 'tool.execute.after',
        sessionID: 'oc2-sess-1',
        callID: 'oc2-call-split-out',
        tool: 'shell',
        cwd: sb.workspace,
        args: { command: 'echo split-out' },
        status: 'completed',
        output: { output: 'R4_SPLIT_OUT_TEXT' },
        result: { output: { exitCode: 0 } },
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(splitOut.exitCode, 0);
    assert.equal(splitOut.reason, 'recorded');

    // Fail-closed 2.6.7 edge cases
    for (const [label, payload, expectedReason] of [
      ['background shellID present', { event: 'tool.execute.after', sessionID: 'oc2-sess-1', id: 'bg-1', tool: 'shell', cwd: sb.workspace, input: { command: 'npm run dev' }, status: 'completed', result: { output: { shellID: 'sh_123', exitCode: 0, output: 'running' } } }, 'background_command'],
      ['signal killed shell', { event: 'tool.execute.after', sessionID: 'oc2-sess-1', id: 'sig-1', tool: 'shell', cwd: sb.workspace, input: { command: 'sleep 99' }, status: 'completed', result: { output: { exitCode: 137, signal: 'SIGKILL', output: '' } } }, 'interrupted'],
      ['killed reason present', { event: 'tool.execute.after', sessionID: 'oc2-sess-1', id: 'kill-1', tool: 'shell', cwd: sb.workspace, input: { command: 'sleep 99' }, status: 'completed', result: { output: { exitCode: 124, killed: 'timeout', output: '' } } }, 'interrupted'],
      ['status error fails closed even with metadata exit', { event: 'tool.execute.after', sessionID: 'oc2-sess-1', id: 'err-1', tool: 'shell', cwd: sb.workspace, input: { command: 'ls' }, status: 'error', metadata: { exit: 0 } }, 'exit_code_unavailable'],
      ['explicit exitCode null fails closed even with metadata exit', { event: 'tool.execute.after', sessionID: 'oc2-sess-1', id: 'null-1', tool: 'shell', cwd: sb.workspace, input: { command: 'sleep 9' }, status: 'completed', result: { output: { exitCode: null, output: '' }, metadata: { exit: 0 } } }, 'exit_code_unavailable'],
      ['conflicting result.output.exitCode vs metadata.exit', { event: 'tool.execute.after', sessionID: 'oc2-sess-1', id: 'conf-1', tool: 'shell', cwd: sb.workspace, input: { command: 'npm test' }, status: 'completed', result: { output: { exitCode: 0, output: 'ok' }, metadata: { exit: 2 } } }, 'exit_code_unavailable'],
      ['metadata.signal fails closed as interrupted (R2 P3-4)', { event: 'tool.execute.after', sessionID: 'oc2-sess-1', id: 'msig-1', tool: 'shell', cwd: sb.workspace, input: { command: 'sleep 9' }, status: 'completed', metadata: { exit: 0, signal: 'SIGTERM' } }, 'interrupted'],
      ['metadata.killed fails closed as interrupted (R2 P3-4)', { event: 'tool.execute.after', sessionID: 'oc2-sess-1', id: 'mkill-1', tool: 'shell', cwd: sb.workspace, input: { command: 'sleep 9' }, status: 'completed', metadata: { exit: 0, killed: 'timeout' } }, 'interrupted'],
      ['metadata.status=timeout fails closed as interrupted (R2 P3-4)', { event: 'tool.execute.after', sessionID: 'oc2-sess-1', id: 'mstat-1', tool: 'shell', cwd: sb.workspace, input: { command: 'sleep 9' }, status: 'completed', metadata: { exit: 0, status: 'timeout' } }, 'interrupted'],
      ['result.output.status=timeout fails closed as interrupted (R3 P2-01)', { event: 'tool.execute.after', sessionID: 'oc2-sess-1', id: 'ostat-1', tool: 'shell', cwd: sb.workspace, input: { command: 'sleep 9' }, status: 'completed', result: { output: { exitCode: 0, status: 'timeout', output: '' } } }, 'interrupted'],
      ['metadata.exitCode=null fails closed even with valid result.output.exitCode (R3 P2-01)', { event: 'tool.execute.after', sessionID: 'oc2-sess-1', id: 'mnull-1', tool: 'shell', cwd: sb.workspace, input: { command: 'sleep 9' }, status: 'completed', result: { output: { exitCode: 0, output: 'ok' }, metadata: { exitCode: null } } }, 'exit_code_unavailable'],
      ['two-layer metadata exitCode conflict fails closed (R3 P2-01)', { event: 'tool.execute.after', sessionID: 'oc2-sess-1', id: 'mconf-1', tool: 'shell', cwd: sb.workspace, input: { command: 'npm test' }, status: 'completed', metadata: { exitCode: 7 }, result: { metadata: { exitCode: 0 } } }, 'exit_code_unavailable'],
      ['outer metadata.killed with empty inner result.metadata fails closed (R3 P2-01)', { event: 'tool.execute.after', sessionID: 'oc2-sess-1', id: 'okill-1', tool: 'shell', cwd: sb.workspace, input: { command: 'sleep 9' }, status: 'completed', metadata: { killed: true }, result: { output: { exitCode: 0, output: '' }, metadata: {} } }, 'interrupted'],
      ['top-level signal fails closed as interrupted (R3 P2-01)', { event: 'tool.execute.after', sessionID: 'oc2-sess-1', id: 'tsig-1', tool: 'shell', cwd: sb.workspace, input: { command: 'sleep 9' }, status: 'completed', signal: 'SIGTERM', result: { output: { exitCode: 0, output: '' } } }, 'interrupted'],
      ['top-level conflicting exitCode fails closed (R3 P2-01)', { event: 'tool.execute.after', sessionID: 'oc2-sess-1', id: 'tconf-1', tool: 'shell', cwd: sb.workspace, input: { command: 'npm test' }, status: 'completed', exitCode: 9, result: { output: { exitCode: 0, output: '' } } }, 'exit_code_unavailable'],
    ]) {
      const r = runOpenCodeHookEntry({
        argv: ['--config', cfgPath],
        stdinText: JSON.stringify(payload),
        env: sb.env,
        forbiddenRoots: [sb.forbiddenRoot],
      });
      assert.equal(r.exitCode, 0, label);
      assert.equal(r.reason, expectedReason, label);
    }

    const dbCheck = openCompatSqlite(dbPath, { readonly: true });
    const rows = dbCheck
      .prepare('SELECT host, event_id, exit_code, output_excerpt FROM host_command_observations ORDER BY event_id ASC')
      .all();
    dbCheck.close();
    assert.deepEqual(rows, [
      { host: 'opencode', event_id: 'opencode:oc2-sess-1:oc2-call-0', exit_code: 0, output_excerpt: 'OC2_PASS_SECRET' },
      { host: 'opencode', event_id: 'opencode:oc2-sess-1:oc2-call-7', exit_code: 7, output_excerpt: 'OC2_FAIL_7_SECRET' },
      { host: 'opencode', event_id: 'opencode:oc2-sess-1:oc2-call-split-meta', exit_code: 0, output_excerpt: 'R4_SPLIT_META_TEXT' },
      { host: 'opencode', event_id: 'opencode:oc2-sess-1:oc2-call-split-out', exit_code: 0, output_excerpt: 'R4_SPLIT_OUT_TEXT' },
    ]);

    const auditText = readFileSync(auditLog, 'utf8');
    assert.equal(auditText.includes('OC2_PASS_SECRET'), false);
    assert.equal(auditText.includes('OC2_FAIL_7_SECRET'), false);
  } finally {
    sb.cleanup();
  }
});

test('HOST-GROKBUILD-01: Grok Build / Cursor thin hook normalizes real snake_case + PascalCase + camelCase payloads, enforces fail-closed exit-code/workspace, and logs zero plaintext', () => {
  const sb = createSandboxRoot();
  try {
    // Version range boundaries (>= 1.0.0 and < 2.0.0)
    for (const v of ['1.0.0', '1.0.67', '1.9.9']) {
      assert.equal(assessGrokBuildVersion(v).status, 'supported', `expected ${v} supported`);
    }
    for (const v of ['0.9.9', '2.0.0', '1.0', '1.0.67-beta', 'v1.0.67', '1.0.67 ', '', null, 1]) {
      assert.equal(assessGrokBuildVersion(v).status, 'unsupported', `expected ${JSON.stringify(v)} unsupported`);
    }

    const auditLog = join(sb.logDir, 'grokbuild.jsonl');
    const cfgPath = join(sb.cfgDir, 'grokbuild.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 1,
        workspace: sb.workspace,
        authenticatedPrincipal: 'owner:local',
        grokBuildVersion: '1.0.67',
        auditLog,
        storageRoot: sb.mfHome,
      }),
    );

    // Blank workspace: legacy Cursor sessionStart returns no_authorized_project with zero writes
    const blankRes = runGrokBuildHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        hook_event_name: 'sessionStart',
        conversation_id: 'cur-blank-1',
        workspace_roots: [sb.workspace],
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(blankRes.exitCode, 0);
    assert.equal(blankRes.stdout, '');
    assert.equal(blankRes.reason, 'no_authorized_project');
    assert.equal(existsSync(join(sb.workspace, '.milestone-flow')), false);

    const { dbPath } = seedAuthorizedProject(sb.workspace, 'owner:local');

    // 1. Real Grok Build user_prompt_submit (snake_case hookEventName + PascalCase hook_event_name)
    //    is recognized (not unsupported_event) and stays quiet because Grok discards allow stdout.
    const gbPromptReal = runGrokBuildHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        hookEventName: 'user_prompt_submit',
        hook_event_name: 'UserPromptSubmit',
        sessionId: 'gb-sess-1',
        cwd: sb.workspace,
        workspaceRoot: sb.workspace,
        prompt: 'GB_SECRET_PROMPT_DO_NOT_ECHO',
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(gbPromptReal.exitCode, 0);
    assert.equal(gbPromptReal.event, 'UserPromptSubmit');
    assert.equal(gbPromptReal.stdout, '');
    assert.equal(gbPromptReal.reason, 'context_injection_unsupported_by_host');

    // Env-only snake_case fallback GROK_HOOK_EVENT=user_prompt_submit
    const gbPromptEnv = runGrokBuildHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({ prompt: 'GB_SECRET_PROMPT_DO_NOT_ECHO' }),
      env: {
        ...sb.env,
        GROK_HOOK_EVENT: 'user_prompt_submit',
        GROK_SESSION_ID: 'gb-sess-env-1',
        GROK_WORKSPACE_ROOT: sb.workspace,
      },
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(gbPromptEnv.exitCode, 0);
    assert.equal(gbPromptEnv.event, 'UserPromptSubmit');
    assert.equal(gbPromptEnv.stdout, '');
    assert.equal(gbPromptEnv.reason, 'context_injection_unsupported_by_host');

    // 2. Legacy Cursor sessionStart injects additional_context; beforeSubmitPrompt stays quiet
    const cursorStart = runGrokBuildHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        hook_event_name: 'sessionStart',
        conversation_id: 'cur-conv-1',
        workspace_roots: [sb.workspace],
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(cursorStart.reason, 'injected');
    assert.ok(JSON.parse(cursorStart.stdout).additional_context.includes('[milestone-flow]'));

    const cursorPrompt = runGrokBuildHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        hook_event_name: 'beforeSubmitPrompt',
        conversation_id: 'cur-conv-1',
        generation_id: 'cur-gen-1',
        workspace_roots: [sb.workspace],
        prompt: 'CURSOR_SECRET_PROMPT',
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(cursorPrompt.exitCode, 0);
    assert.equal(cursorPrompt.stdout, '');
    assert.equal(cursorPrompt.reason, 'context_injection_unsupported_by_host');

    // 3. Real Grok Build PostToolUse wire format (hookEventName="post_tool_use", toolName="run_terminal_command",
    //    toolResult={ type:"Bash", exit_code, output_for_prompt }) for BOTH exit 0 and non-zero exit 7!
    const gbToolOk = runGrokBuildHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        hookEventName: 'post_tool_use',
        hook_event_name: 'PostToolUse',
        sessionId: 'gb-sess-1',
        toolUseId: 'call-gb-1',
        toolName: 'run_terminal_command',
        cwd: sb.workspace,
        workspaceRoot: sb.workspace,
        toolInput: { command: 'echo GB_CMD_SECRET' },
        toolResult: {
          type: 'Bash',
          command: 'echo GB_CMD_SECRET',
          exit_code: 0,
          output_for_prompt: 'GB_STDOUT_SECRET',
        },
        toolResultTruncated: false,
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(gbToolOk.exitCode, 0);
    assert.equal(gbToolOk.event, 'PostToolUse');
    assert.equal(gbToolOk.reason, 'recorded');

    // Non-zero exit 7 delivered via Grok Build post_tool_use (snake_case hookEventName only!)
    const gbToolNonZeroPost = runGrokBuildHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        hookEventName: 'post_tool_use',
        sessionId: 'gb-sess-1',
        toolUseId: 'call-gb-2',
        toolName: 'run_terminal_command',
        cwd: sb.workspace,
        workspaceRoot: sb.workspace,
        toolInput: { command: 'npm run lint' },
        toolResult: {
          type: 'Bash',
          command: 'npm run lint',
          exit_code: 7,
          output_for_prompt: 'GB_FAIL_7_SECRET',
        },
        toolResultTruncated: false,
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(gbToolNonZeroPost.exitCode, 0);
    assert.equal(gbToolNonZeroPost.event, 'PostToolUse');
    assert.equal(gbToolNonZeroPost.reason, 'recorded');

    // Real Grok Build post_tool_use_failure with Exit code error string
    const gbToolFailure = runGrokBuildHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        hookEventName: 'post_tool_use_failure',
        hook_event_name: 'PostToolUseFailure',
        sessionId: 'gb-sess-1',
        promptId: 'p1',
        toolUseId: 'call-gb-3',
        toolName: 'run_terminal_command',
        cwd: sb.workspace,
        toolInput: { command: 'npm run typecheck' },
        is_interrupt: false,
        error: 'Exit code 9\ntypecheck failed',
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(gbToolFailure.exitCode, 0);
    assert.equal(gbToolFailure.event, 'PostToolUseFailure');
    assert.equal(gbToolFailure.reason, 'recorded');

    // Legacy Cursor afterShellExecution WITH explicit exit code records & replays idempotently
    const cursorShell = runGrokBuildHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        hook_event_name: 'afterShellExecution',
        conversation_id: 'cur-conv-1',
        generation_id: 'cur-shell-1',
        workspace_roots: [sb.workspace],
        command: 'node --test',
        output: 'CURSOR_SHELL_OUTPUT_SECRET',
        exit: 0,
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(cursorShell.reason, 'recorded');

    const cursorShellReplay = runGrokBuildHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        hook_event_name: 'afterShellExecution',
        conversation_id: 'cur-conv-1',
        generation_id: 'cur-shell-1',
        workspace_roots: [sb.workspace],
        command: 'node --test',
        output: 'CURSOR_SHELL_OUTPUT_SECRET',
        exit: 0,
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(cursorShellReplay.reason, 'already_recorded');
    assert.equal(cursorShellReplay.observationId, cursorShell.observationId);

    // Fail-closed rejections: conflicting event names, truncated >128KiB string toolResult without exit_code,
    // missing exit_code on PostToolUse (never fabricate 0!), pre_formatted background shell, toolInput.cwd escape,
    // standard Cursor afterShellExecution lacking exit code, exit 0 on PostToolUseFailure, unsupported tool.
    for (const [label, payload, expectedReason] of [
      ['conflicting event headers', { hookEventName: 'post_tool_use', hook_event_name: 'UserPromptSubmit', sessionId: 's1', toolUseId: 't0', cwd: sb.workspace }, 'unsupported_event'],
      ['multi-root workspace_roots', { hook_event_name: 'sessionStart', conversation_id: 'c1', workspace_roots: [sb.workspace, sb.root] }, 'cwd_outside_workspace'],
      ['invalid cwd not masked by workspace_roots', { hook_event_name: 'sessionStart', conversation_id: 'c1', cwd: sb.root, workspace_roots: [sb.workspace] }, 'cwd_outside_workspace'],
      ['toolInput.cwd escape relative', { hookEventName: 'post_tool_use', sessionId: 's1', toolUseId: 't-cwd1', toolName: 'run_terminal_command', cwd: sb.workspace, toolInput: { command: 'ls', cwd: '..' }, toolResult: { type: 'Bash', exit_code: 0, output_for_prompt: 'ok' } }, 'cwd_outside_workspace'],
      ['toolInput.cwd escape absolute', { hookEventName: 'post_tool_use', sessionId: 's1', toolUseId: 't-cwd2', toolName: 'run_terminal_command', cwd: sb.workspace, toolInput: { command: 'ls', cwd: sb.root }, toolResult: { type: 'Bash', exit_code: 0, output_for_prompt: 'ok' } }, 'cwd_outside_workspace'],
      ['truncated >128KiB toolResult string fails closed', { hookEventName: 'post_tool_use', sessionId: 's1', toolUseId: 't-trunc', toolName: 'run_terminal_command', cwd: sb.workspace, toolInput: { command: 'cat big' }, toolResult: 'huge text output', toolResultTruncated: true }, 'exit_code_unavailable'],
      ['truncated toolInput fails closed (P2-02)', { hookEventName: 'post_tool_use', sessionId: 's1', toolUseId: 't-intrunc', toolName: 'run_terminal_command', cwd: sb.workspace, toolInput: { command: 'echo abc [truncated]' }, toolInputTruncated: true, toolResult: { type: 'Bash', exit_code: 0, output_for_prompt: 'ok' } }, 'tool_input_truncated'],
      ['conflicting toolResult vs tool_response exit_code (P2-02)', { hookEventName: 'post_tool_use', sessionId: 's1', toolUseId: 't-conflict1', toolName: 'run_terminal_command', cwd: sb.workspace, toolInput: { command: 'npm test' }, toolResult: { type: 'Bash', exit_code: 0, output_for_prompt: 'ok' }, tool_response: { type: 'Bash', exit_code: 9, output_for_prompt: 'fail' } }, 'exit_code_unavailable'],
      ['conflicting toolResult vs top-level exit_code (P2-02)', { hookEventName: 'post_tool_use', sessionId: 's1', toolUseId: 't-conflict2', toolName: 'run_terminal_command', cwd: sb.workspace, toolInput: { command: 'npm test' }, exit_code: 7, toolResult: { type: 'Bash', exit_code: 0, output_for_prompt: 'ok' } }, 'exit_code_unavailable'],
      ['conflicting PostToolUseFailure exit_code vs error text (P2-02)', { hookEventName: 'post_tool_use_failure', sessionId: 's1', toolUseId: 't-conflict3', toolName: 'run_terminal_command', cwd: sb.workspace, toolInput: { command: 'npm test' }, exitCode: 7, error: 'Exit code 9\nfail' }, 'exit_code_unavailable'],
      ['conflicting afterShellExecution exit vs exit_code (P2-02)', { hook_event_name: 'afterShellExecution', conversation_id: 'c1', generation_id: 'g-conf', workspace_roots: [sb.workspace], command: 'ls', exit: 0, exit_code: 2 }, 'exit_code_unavailable'],
      ['PostToolUse missing exit_code never fabricates 0', { hookEventName: 'post_tool_use', sessionId: 's1', toolUseId: 't-noexit', toolName: 'run_terminal_command', cwd: sb.workspace, toolInput: { command: 'npm test' }, toolResult: { stdout: 'ok', stderr: '' } }, 'exit_code_unavailable'],
      ['backgrounded pre_formatted shell', { hookEventName: 'post_tool_use', sessionId: 's1', toolUseId: 't-bg2', toolName: 'run_terminal_command', cwd: sb.workspace, toolInput: { command: 'sleep 5' }, toolResult: { type: 'Bash', exit_code: 0, pre_formatted: 'Started background shell' } }, 'background_command'],
      ['standard Cursor afterShellExecution without exit', { hook_event_name: 'afterShellExecution', conversation_id: 'c1', generation_id: 'g1', workspace_roots: [sb.workspace], command: 'ls', output: 'ok', duration: 42 }, 'exit_code_unavailable'],
      ['PostToolUseFailure exit 0 rejected', { hookEventName: 'post_tool_use_failure', sessionId: 's1', toolUseId: 't1', toolName: 'run_terminal_command', cwd: sb.workspace, toolInput: { command: 'false' }, exitCode: 0 }, 'exit_code_unavailable'],
      ['background command flag', { hookEventName: 'post_tool_use', sessionId: 's1', toolUseId: 't2', toolName: 'run_terminal_command', cwd: sb.workspace, toolInput: { command: 'sleep 5', run_in_background: true }, toolResult: { type: 'Bash', exit_code: 0 } }, 'background_command'],
      ['interrupted', { hook_event_name: 'afterShellExecution', conversation_id: 'c1', generation_id: 'g2', workspace_roots: [sb.workspace], command: 'sleep 5', exit: 130, interrupted: true }, 'interrupted'],
      ['unsupported tool', { hookEventName: 'post_tool_use', sessionId: 's1', toolUseId: 't3', toolName: 'search_replace', cwd: sb.workspace, toolInput: { command: 'x' }, toolResult: { exit_code: 0 } }, 'unsupported_tool'],
    ]) {
      const r = runGrokBuildHookEntry({
        argv: ['--config', cfgPath],
        stdinText: JSON.stringify(payload),
        env: sb.env,
        forbiddenRoots: [sb.forbiddenRoot],
      });
      assert.equal(r.exitCode, 0, label);
      assert.equal(r.reason, expectedReason, label);
    }

    const dbRead = openCompatSqlite(dbPath, { readonly: true });
    const rows = dbRead
      .prepare('SELECT host, exit_code, event_id FROM host_command_observations ORDER BY event_id ASC')
      .all();
    dbRead.close();
    assert.deepEqual(rows, [
      { host: 'grokbuild', exit_code: 0, event_id: 'grokbuild:cur-conv-1:turn:cur-shell-1' },
      { host: 'grokbuild', exit_code: 9, event_id: 'grokbuild:gb-sess-1:p1:call-gb-3' },
      { host: 'grokbuild', exit_code: 0, event_id: 'grokbuild:gb-sess-1:turn:call-gb-1' },
      { host: 'grokbuild', exit_code: 7, event_id: 'grokbuild:gb-sess-1:turn:call-gb-2' },
    ]);

    const auditText = readFileSync(auditLog, 'utf8');
    assert.equal(auditText.includes('GB_SECRET_PROMPT_DO_NOT_ECHO'), false);
    assert.equal(auditText.includes('CURSOR_SECRET_PROMPT'), false);
    assert.equal(auditText.includes('GB_CMD_SECRET'), false);
    assert.equal(auditText.includes('GB_STDOUT_SECRET'), false);
    assert.equal(auditText.includes('GB_FAIL_7_SECRET'), false);
    assert.equal(auditText.includes('CURSOR_SHELL_OUTPUT_SECRET'), false);
  } finally {
    sb.cleanup();
  }
});

test('HOST-GROKBUILD-02: Grok Build unified exit-code conflict detection rejects CRLF, zero-exit contradictions, invalid Exit code headers, and cross-event conflicts (R4 P2-01)', () => {
  const sb = createSandboxRoot();
  try {
    const auditLog = join(sb.logDir, 'grokbuild-r4.jsonl');
    const cfgPath = join(sb.cfgDir, 'grokbuild-r4.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 1,
        workspace: sb.workspace,
        authenticatedPrincipal: 'owner:local',
        grokBuildVersion: '1.0.67',
        auditLog,
        storageRoot: sb.mfHome,
      }),
    );
    const { dbPath } = seedAuthorizedProject(sb.workspace, 'owner:local');

    // All contradictory / malformed Exit code error headers MUST fail closed with zero SQLite writes
    for (const [label, payload] of [
      ['Failure structured 7 vs CRLF Exit code 9', { hookEventName: 'post_tool_use_failure', sessionId: 'r4-s1', toolUseId: 'r4-c1', toolName: 'run_terminal_command', cwd: sb.workspace, toolInput: { command: 'npm test' }, exitCode: 7, error: 'Exit code 9\r\nerror' }],
      ['Failure structured 7 vs bare CR Exit code 9', { hookEventName: 'post_tool_use_failure', sessionId: 'r4-s1', toolUseId: 'r4-c2', toolName: 'run_terminal_command', cwd: sb.workspace, toolInput: { command: 'npm test' }, exitCode: 7, error: 'Exit code 9\rerror' }],
      ['Failure structured 7 vs Exit code 0 (LF)', { hookEventName: 'post_tool_use_failure', sessionId: 'r4-s1', toolUseId: 'r4-c3', toolName: 'run_terminal_command', cwd: sb.workspace, toolInput: { command: 'npm test' }, exitCode: 7, error: 'Exit code 0\nerr' }],
      ['Failure structured 7 vs Exit code 0 (CRLF)', { hookEventName: 'post_tool_use_failure', sessionId: 'r4-s1', toolUseId: 'r4-c4', toolName: 'run_terminal_command', cwd: sb.workspace, toolInput: { command: 'npm test' }, exitCode: 7, error: 'Exit code 0\r\nerr' }],
      ['Failure structured 7 vs invalid Exit code 256', { hookEventName: 'post_tool_use_failure', sessionId: 'r4-s1', toolUseId: 'r4-c5', toolName: 'run_terminal_command', cwd: sb.workspace, toolInput: { command: 'npm test' }, exitCode: 7, error: 'Exit code 256\nerr' }],
      ['Failure structured 7 vs invalid Exit code -1', { hookEventName: 'post_tool_use_failure', sessionId: 'r4-s1', toolUseId: 'r4-c6', toolName: 'run_terminal_command', cwd: sb.workspace, toolInput: { command: 'npm test' }, exitCode: 7, error: 'Exit code -1\nerr' }],
      ['Failure structured 7 vs toolResult.error CRLF conflict', { hookEventName: 'post_tool_use_failure', sessionId: 'r4-s1', toolUseId: 'r4-c7', toolName: 'run_terminal_command', cwd: sb.workspace, toolInput: { command: 'npm test' }, exitCode: 7, toolResult: { error: 'Exit code 9\r\nerr' } }],
      ['Failure structured 7 vs string toolResult conflict', { hookEventName: 'post_tool_use_failure', sessionId: 'r4-s1', toolUseId: 'r4-c7b', toolName: 'run_terminal_command', cwd: sb.workspace, toolInput: { command: 'npm test' }, exitCode: 7, toolResult: 'Exit code 9\r\nerr' }],
      ['Failure no structured exit vs Exit code 0', { hookEventName: 'post_tool_use_failure', sessionId: 'r4-s1', toolUseId: 'r4-c8', toolName: 'run_terminal_command', cwd: sb.workspace, toolInput: { command: 'npm test' }, error: 'Exit code 0\nerr' }],
      ['PostToolUse structured 0 vs Exit code 9 (LF)', { hookEventName: 'post_tool_use', sessionId: 'r4-s1', toolUseId: 'r4-c9', toolName: 'run_terminal_command', cwd: sb.workspace, toolInput: { command: 'npm test' }, toolResult: { type: 'Bash', exit_code: 0, output_for_prompt: 'ok' }, error: 'Exit code 9\nerr' }],
      ['PostToolUse structured 0 vs Exit code 9 (CRLF)', { hookEventName: 'post_tool_use', sessionId: 'r4-s1', toolUseId: 'r4-c10', toolName: 'run_terminal_command', cwd: sb.workspace, toolInput: { command: 'npm test' }, toolResult: { type: 'Bash', exit_code: 0, output_for_prompt: 'ok' }, error: 'Exit code 9\r\nerr' }],
      ['PostToolUse structured 7 vs Exit code 0', { hookEventName: 'post_tool_use', sessionId: 'r4-s1', toolUseId: 'r4-c11', toolName: 'run_terminal_command', cwd: sb.workspace, toolInput: { command: 'npm test' }, toolResult: { type: 'Bash', exit_code: 7, output_for_prompt: 'fail' }, error: 'Exit code 0\nerr' }],
      ['PostToolUse structured 0 vs toolResult.error Exit code 9', { hookEventName: 'post_tool_use', sessionId: 'r4-s1', toolUseId: 'r4-c12', toolName: 'run_terminal_command', cwd: sb.workspace, toolInput: { command: 'npm test' }, toolResult: { type: 'Bash', exit_code: 0, error: 'Exit code 9\nerr' } }],
      ['PostToolUse without structured exit never derives from error text', { hookEventName: 'post_tool_use', sessionId: 'r4-s1', toolUseId: 'r4-c13', toolName: 'run_terminal_command', cwd: sb.workspace, toolInput: { command: 'npm test' }, toolResult: { stdout: 'ok' }, error: 'Exit code 9\nerr' }],
      ['afterShellExecution structured 0 vs CRLF Exit code 9', { hook_event_name: 'afterShellExecution', conversation_id: 'r4-s1', generation_id: 'r4-c14', workspace_roots: [sb.workspace], command: 'npm test', exit: 0, error: 'Exit code 9\r\nerr' }],
    ]) {
      const r = runGrokBuildHookEntry({
        argv: ['--config', cfgPath],
        stdinText: JSON.stringify(payload),
        env: sb.env,
        forbiddenRoots: [sb.forbiddenRoot],
      });
      assert.equal(r.exitCode, 0, label);
      assert.equal(r.reason, 'exit_code_unavailable', label);
    }

    // Positive CRLF cases: pure CRLF failure header + consistent structured/CRLF header
    const crlfOnly = runGrokBuildHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        hookEventName: 'post_tool_use_failure',
        sessionId: 'r4-s1',
        promptId: 'p1',
        toolUseId: 'r4-ok-1',
        toolName: 'run_terminal_command',
        cwd: sb.workspace,
        toolInput: { command: 'npm run build' },
        error: 'Exit code 11\r\ncrlf build failed',
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(crlfOnly.exitCode, 0);
    assert.equal(crlfOnly.reason, 'recorded');

    const crlfConsistent = runGrokBuildHookEntry({
      argv: ['--config', cfgPath],
      stdinText: JSON.stringify({
        hookEventName: 'post_tool_use_failure',
        sessionId: 'r4-s1',
        promptId: 'p1',
        toolUseId: 'r4-ok-2',
        toolName: 'run_terminal_command',
        cwd: sb.workspace,
        toolInput: { command: 'npm run check' },
        exitCode: 12,
        error: 'Exit code 12\r\nconsistent crlf failure',
      }),
      env: sb.env,
      forbiddenRoots: [sb.forbiddenRoot],
    });
    assert.equal(crlfConsistent.exitCode, 0);
    assert.equal(crlfConsistent.reason, 'recorded');

    const dbRead = openCompatSqlite(dbPath, { readonly: true });
    const rows = dbRead
      .prepare('SELECT event_id, exit_code, output_excerpt FROM host_command_observations ORDER BY event_id ASC')
      .all();
    dbRead.close();
    assert.deepEqual(rows, [
      { event_id: 'grokbuild:r4-s1:p1:r4-ok-1', exit_code: 11, output_excerpt: 'crlf build failed' },
      { event_id: 'grokbuild:r4-s1:p1:r4-ok-2', exit_code: 12, output_excerpt: 'consistent crlf failure' },
    ]);
  } finally {
    sb.cleanup();
  }
});

test('HOST-STATIC-01: all new src/host/ and sqlite-compat files contain zero RegExp constructors', () => {
  const hostDir = join(process.cwd(), 'src', 'host');
  const walk = (dir, out = []) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full, out);
      else if (name.endsWith('.ts')) out.push(full);
    }
    return out;
  };
  const files = [
    ...walk(hostDir),
    join(process.cwd(), 'src', 'storage', 'sqlite-compat.ts'),
    join(process.cwd(), 'src', 'storage', 'embedded-schemas.ts'),
  ];
  assert.ok(files.length >= 28);
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    assert.equal(src.includes('RegExp('), false, `RegExp( forbidden in ${f}`);
  }
});
