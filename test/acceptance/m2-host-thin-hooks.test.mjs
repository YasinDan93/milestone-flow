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
  assert.ok(files.length >= 18);
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    assert.equal(src.includes('RegExp('), false, `RegExp( forbidden in ${f}`);
  }
});
