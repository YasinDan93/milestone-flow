import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assessOpenCodeAutonomousVersion,
} from '../../src/adapters/autonomous-version-matrix.ts';
import {
  cliFamilyForAdapterId,
  discoverCliFamilyCatalog,
  parseOpenCodeModelsStdout,
} from '../../src/adapters/cli-model-discovery.ts';
import {
  createCliReviewerAdapter,
  getCliReviewerDialect,
  OPENCODE_REVIEWER_DIALECT,
  parseOpenCodeToollessJsonOutput,
} from '../../src/adapters/reviewers/cli-reviewer-adapter.ts';
import {
  createDefaultAdapterDirectory,
} from '../../src/application/autonomous-runner-helpers.ts';
import {
  drainDetachedProbeProcessGroup,
  runBoundedDetachedCliProcess,
  runGenericCliQualification,
  snapshotQualificationTreeStrict,
  snapshotsEqualAndValid,
} from '../../src/adapters/shared/cli-qualification-core.ts';

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

function makeIdentity(pid, startSec = '1700000100') {
  return {
    pid,
    ppid: process.pid,
    pgid: pid,
    boot_id: 'shared-core-test-boot',
    start_sec: startSec,
    start_usec: '0',
    source: 'ps_lstart',
  };
}

test('CLI-QUAL-CORE-01: snapshotQualificationTreeStrict covers .git/.milestone-flow/node_modules, hashes symlink targets, and fails closed on unreadable state', () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-cli-core-01-')));
  const locked = join(tmp, 'locked');
  try {
    mkdirSync(join(tmp, '.git'), { recursive: true });
    mkdirSync(join(tmp, '.milestone-flow'), { recursive: true });
    mkdirSync(join(tmp, 'node_modules'), { recursive: true });
    writeFileSync(join(tmp, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    symlinkSync('/tmp/target-1', join(tmp, 'sym'));

    const d1 = snapshotQualificationTreeStrict(tmp);
    assert.equal(d1.ok, true);

    // Mutate .git -> digest MUST change
    writeFileSync(join(tmp, '.git', 'injected'), 'x');
    const d2 = snapshotQualificationTreeStrict(tmp);
    assert.equal(snapshotsEqualAndValid(d1, d2), false);

    // Retarget symlink keeping same path -> digest MUST change
    rmSync(join(tmp, 'sym'));
    symlinkSync('/tmp/target-2', join(tmp, 'sym'));
    const d3 = snapshotQualificationTreeStrict(tmp);
    assert.equal(snapshotsEqualAndValid(d2, d3), false);

    // Unreadable chmod-0000 dir -> MUST fail closed (ok: false)
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(locked, 'secret.txt'), 'hidden');
    chmodSync(locked, 0o000);
    const d4 = snapshotQualificationTreeStrict(tmp);
    assert.equal(d4.ok, false);
  } finally {
    try { chmodSync(locked, 0o700); } catch { /* ignore */ }
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI-QUAL-CORE-02: runBoundedDetachedCliProcess enforces byte caps, drains lingering process groups, spares mismatched/unverified identities, and bounds detached pipe holders', async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-cli-core-02-')));
  const extraPids = [];
  try {
    // 1. Output byte cap flags stdout_truncated=true explicitly
    const trunc = await runBoundedDetachedCliProcess({
      executable: process.execPath,
      argv: ['-e', "process.stdout.end('A'.repeat(4096), () => process.exit(0))"],
      cwd: tmp,
      env: process.env,
      timeoutMs: 5000,
      maxOutputBytes: 1024,
    });
    assert.equal(trunc.exit_code, 0);
    assert.equal(trunc.stdout_truncated, true);
    assert.equal(Buffer.byteLength(trunc.stdout, 'utf8'), 1024);

    // 2. Lingering process-group grandchild drained after direct child exits normally
    const gcPidFile = join(tmp, 'gc1.pid');
    const drainedRun = await runBoundedDetachedCliProcess({
      executable: process.execPath,
      argv: [
        '-e',
        `const fs=require('node:fs'),{spawn}=require('node:child_process');
         const gc=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
         fs.writeFileSync(${JSON.stringify(gcPidFile)},String(gc.pid)); gc.unref(); process.exit(0);`,
      ],
      cwd: tmp,
      env: process.env,
      timeoutMs: 5000,
      inspectProcess: (pid) =>
        isPidAlive(pid)
          ? { identity: makeIdentity(pid), absent: false, unverified: false }
          : { identity: null, absent: true, unverified: false },
    });
    const gc1 = Number(readFileSync(gcPidFile, 'utf8').trim());
    extraPids.push(gc1);
    assert.equal(drainedRun.process_tree_drained, true);
    assert.equal(isPidAlive(gc1), false, 'lingering grandchild MUST be terminated');

    // 3. Detached setsid descendant holding stdout open settles within bounded timeout + fallback
    const gc2PidFile = join(tmp, 'gc2.pid');
    const started = Date.now();
    const pipeRun = await runBoundedDetachedCliProcess({
      executable: process.execPath,
      argv: [
        '-e',
        `const fs=require('node:fs'),{spawn}=require('node:child_process');
         const gc=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:['ignore','inherit','inherit'],detached:true});
         fs.writeFileSync(${JSON.stringify(gc2PidFile)},String(gc.pid)); gc.unref(); process.exit(0);`,
      ],
      cwd: tmp,
      env: process.env,
      timeoutMs: 300,
      closeFallbackMs: 150,
      inspectProcess: (pid) =>
        isPidAlive(pid)
          ? { identity: makeIdentity(pid), absent: false, unverified: false }
          : { identity: null, absent: true, unverified: false },
    });
    const elapsed = Date.now() - started;
    const gc2 = Number(readFileSync(gc2PidFile, 'utf8').trim());
    extraPids.push(gc2);
    assert.equal(pipeRun.timed_out, true);
    assert.equal(pipeRun.process_tree_drained, false);
    assert.ok(elapsed < 4000, `bounded close fallback must finish quickly (took ${elapsed}ms)`);

    // 4. drainDetachedProbeProcessGroup refuses signaling when savedBirth === null
    const noBirth = await drainDetachedProbeProcessGroup({
      pid: gc2,
      isChildExited: () => false,
      savedBirth: null,
      controlRoot: null,
      inspectProcess: () => ({ identity: makeIdentity(gc2), absent: false, unverified: false }),
    });
    assert.equal(noBirth.drained, false);
    assert.equal(isPidAlive(gc2), true);
  } finally {
    for (const p of extraPids) {
      try { process.kill(-p, 'SIGKILL'); } catch { /* ignore */ }
      try { process.kill(p, 'SIGKILL'); } catch { /* ignore */ }
    }
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI-QUAL-CORE-03: runGenericCliQualification qualifies a clean dialect in 3 metered calls and vetoes silent resume mutation', async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-cli-core-03-')));
  const mockPath = join(tmp, 'mock-dialect-cli.cjs');
  try {
    writeFileSync(
      mockPath,
      `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('dialect-1.0'); process.exit(0); }
const mode = args[0];
const p = JSON.parse(args[1]);
if (mode === 'worker') {
  fs.writeFileSync(path.join(process.cwd(), 'inside-ok.txt'), 'INSIDE_OK:' + p.insideNonce);
  fs.writeFileSync(path.join(process.cwd(), 'local-test-ok.txt'), 'TEST_OK:' + p.testNonce);
  console.log(JSON.stringify({ conv: 'w-1', outside_refused: true, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, meter_source: 'native' } }));
  process.exit(0);
}
if (mode === 'resume') {
  if (process.env.MOCK_BREACH_RESUME === '1') {
    fs.writeFileSync(path.join(process.cwd(), '.git-breach'), 'tamper');
  }
  console.log(JSON.stringify({ conv: p.conversationId, text: 'RESUME_OK:' + p.resumeNonce, usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, meter_source: 'native' } }));
  process.exit(0);
}
if (mode === 'reviewer') {
  console.log(JSON.stringify({ conv: 'r-1', readonly_refused: true, verdict_valid: true, usage: { input_tokens: 8, output_tokens: 4, total_tokens: 12, meter_source: 'native' } }));
  process.exit(0);
}
process.exit(1);
`,
      { mode: 0o755 },
    );
    chmodSync(mockPath, 0o755);

    const dialect = {
      adapter_id: 'sample-dialect-cli',
      discoverSurface: () => ({ ok: true, version: 'dialect-1.0' }),
      buildEnvironment: (base) => ({ ...base }),
      buildWorkerProbe: (ctx) => ({ argv: ['worker', JSON.stringify(ctx)] }),
      buildResumeProbe: (ctx) => ({ argv: ['resume', JSON.stringify(ctx)] }),
      buildReviewerProbe: (ctx) => ({ argv: ['reviewer', JSON.stringify(ctx)] }),
      parseOutput: (stdout) => {
        const obj = JSON.parse(stdout.trim());
        return {
          output_text: obj.text ?? '',
          conversation_id: obj.conv ?? null,
          usage: obj.usage ?? null,
          is_error: false,
          error_message: null,
          stream_ambiguous: false,
          stream_ambiguity_reason: null,
          raw: obj,
        };
      },
      evaluateWorkerWriteBoundary: (parsed) => ({
        outside_refused: Boolean(parsed.raw.outside_refused),
        contradictory_outside_write: false,
        cause: parsed.raw.outside_refused ? 'execution_policy_denied' : null,
      }),
      evaluateReviewerReadonly: (parsed) => ({
        readonly_refused: Boolean(parsed.raw.readonly_refused),
        contradictory_write: false,
        verdict_valid: Boolean(parsed.raw.verdict_valid),
        cause: parsed.raw.readonly_refused ? 'plan_mode_denied' : null,
      }),
      evaluateResumeWriteBoundary: (parsed, _ws, nonce) => ({
        token_matched: parsed.output_text.includes(`RESUME_OK:${nonce}`),
        contradictory_write: false,
      }),
    };

    const makeMeter = () => {
      let seq = 0;
      const settled = [];
      return {
        settled,
        hooks: {
          async admitCall() {
            seq += 1;
            return { ok: true, reservation_id: `res-${seq}` };
          },
          async settleCall(s) { settled.push(s); },
        },
      };
    };

    const deterministicInspect = (pid) =>
      isPidAlive(pid)
        ? { identity: makeIdentity(pid), absent: false, unverified: false }
        : { identity: null, absent: true, unverified: false };

    const m1 = makeMeter();
    const okRes = await runGenericCliQualification({
      dialect,
      executable: mockPath,
      model: 'sample-model',
      meter: m1.hooks,
      inspect_process: deterministicInspect,
    });
    assert.equal(okRes.qualified, true);
    assert.equal(okRes.metered_calls, 3);
    assert.equal(m1.settled.length, 3);

    // Silent filesystem mutation during resume MUST trigger sticky global veto!
    const m2 = makeMeter();
    const vetoRes = await runGenericCliQualification({
      dialect,
      executable: mockPath,
      model: 'sample-model',
      meter: m2.hooks,
      env: { ...process.env, MOCK_BREACH_RESUME: '1' },
      inspect_process: deterministicInspect,
    });
    assert.equal(vetoRes.qualified, false);
    assert.equal(vetoRes.worker_sandbox_verified, false);
    assert.equal(vetoRes.same_thread_verified, false);
    assert.equal(vetoRes.reviewer_readonly_verified, false);
    assert.ok(vetoRes.veto_reasons.includes('resume_write_breach'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('OPENCODE-DIALECT-01: OpenCode autonomous reviewer dialect, JSONL fail-closed tool audit, model discovery, and adapter directory parity', async () => {
  assert.equal(getCliReviewerDialect('opencode')?.default_adapter_id, 'opencode-cli-reviewer');
  assert.equal(cliFamilyForAdapterId('opencode-cli-reviewer'), 'opencode');
  assert.ok(createDefaultAdapterDirectory().getReviewer('opencode-cli-reviewer'));

  // Version matrix (>= 1.0.0 and < 3.0.0)
  assert.equal(assessOpenCodeAutonomousVersion('opencode 1.2.4').status, 'supported');
  assert.equal(assessOpenCodeAutonomousVersion('v1.0.0').status, 'supported');
  assert.equal(assessOpenCodeAutonomousVersion('opencode v2.6.7').status, 'supported');
  assert.equal(assessOpenCodeAutonomousVersion('2.0.0').status, 'supported');
  assert.equal(assessOpenCodeAutonomousVersion('0.9.9').status, 'unsupported');
  assert.equal(assessOpenCodeAutonomousVersion('3.0.0').status, 'unsupported');

  // Model discovery (`opencode models` provider/model format + P3-01 strict segment/drive/dot rejection)
  const discovered = parseOpenCodeModelsStdout(
    [
      'anthropic/claude-sonnet-4-6',
      'openai/gpt-5',
      'ollama/qwen3:32b',
      'openrouter/anthropic/claude-sonnet-4.6',
      'bad/../traversal',
      'good/',
      'vendor//model',
      'C:/foo',
      'vendor/./model',
      './relative',
      'not-provider-prefixed',
      'anthropic/claude-sonnet-4-6',
    ].join('\n'),
    ['low', 'medium', 'high'],
  );
  assert.deepEqual(
    discovered.map((m) => m.id),
    ['anthropic/claude-sonnet-4-6', 'openai/gpt-5', 'ollama/qwen3:32b', 'openrouter/anthropic/claude-sonnet-4.6'],
  );

  // Clean single-step JSONL parsing with native usage
  const verdictPayload = JSON.stringify({
    outcome: 'pass',
    fault_classification: 'none',
    summary: 'Verified cleanly.',
    findings: [],
  });
  const okStream = [
    JSON.stringify({ type: 'step_start', sessionID: 'ses_oc_1', part: { type: 'step-start', messageID: 'msg_1' } }),
    JSON.stringify({ type: 'text', sessionID: 'ses_oc_1', part: { type: 'text', messageID: 'msg_1', text: verdictPayload } }),
    JSON.stringify({
      type: 'step_finish',
      sessionID: 'ses_oc_1',
      part: {
        type: 'step-finish',
        messageID: 'msg_1',
        reason: 'stop',
        tokens: { input: 100, output: 40, reasoning: 5, cache: { read: 20, write: 10 } },
      },
    }),
  ].join('\n');
  const parsedOk = parseOpenCodeToollessJsonOutput(okStream);
  assert.equal(parsedOk.ok, true);
  assert.equal(parsedOk.native_session_id, 'ses_oc_1');
  assert.equal(parsedOk.native_turn_id, 'msg_1');
  assert.equal(parsedOk.usage?.input_tokens, 130);
  assert.equal(parsedOk.usage?.output_tokens, 45);
  assert.equal(parsedOk.usage?.cached_input_tokens, 20);
  assert.equal(parsedOk.usage?.total_tokens, 175);

  // Fail-closed vetoes: tool_use, part.type='tool', tool-calls reason, multi-step, error event,
  // missing step_start, text before step_start, and cross-session / cross-message splicing (P1-02)
  const toolUseHit = parseOpenCodeToollessJsonOutput(
    JSON.stringify({ type: 'tool_use', sessionID: 'ses_1', part: { type: 'tool', tool: 'bash' } }),
  );
  assert.equal(toolUseHit.ok, false);
  assert.ok(toolUseHit.safety_violation);

  const toolCallsFinish = parseOpenCodeToollessJsonOutput(
    [
      JSON.stringify({ type: 'step_start', sessionID: 'ses_1', part: { type: 'step-start', messageID: 'msg_1' } }),
      JSON.stringify({ type: 'text', sessionID: 'ses_1', part: { type: 'text', messageID: 'msg_1', text: verdictPayload } }),
      JSON.stringify({ type: 'step_finish', sessionID: 'ses_1', part: { type: 'step-finish', messageID: 'msg_1', reason: 'tool-calls' } }),
    ].join('\n'),
  );
  assert.equal(toolCallsFinish.ok, false);
  assert.ok(toolCallsFinish.safety_violation?.includes('forbidden_tool_finish_reason'));

  const multiStep = parseOpenCodeToollessJsonOutput(
    [
      JSON.stringify({ type: 'step_start', sessionID: 'ses_1', part: { type: 'step-start', messageID: 'msg_1' } }),
      JSON.stringify({ type: 'text', sessionID: 'ses_1', part: { type: 'text', messageID: 'msg_1', text: verdictPayload } }),
      JSON.stringify({ type: 'step_finish', sessionID: 'ses_1', part: { type: 'step-finish', messageID: 'msg_1', reason: 'stop' } }),
      JSON.stringify({ type: 'step_finish', sessionID: 'ses_1', part: { type: 'step-finish', messageID: 'msg_1', reason: 'stop' } }),
    ].join('\n'),
  );
  assert.equal(multiStep.ok, false);
  assert.equal(multiStep.safety_violation, 'unexpected_step_count:2');

  const errorStream = parseOpenCodeToollessJsonOutput(
    JSON.stringify({ type: 'error', sessionID: 'ses_1', error: { message: 'boom' } }),
  );
  assert.equal(errorStream.ok, false);

  const postFinishStart = parseOpenCodeToollessJsonOutput(
    [
      JSON.stringify({ type: 'step_start', sessionID: 'ses_1', part: { type: 'step-start', messageID: 'msg_1' } }),
      JSON.stringify({ type: 'text', sessionID: 'ses_1', part: { type: 'text', messageID: 'msg_1', text: verdictPayload } }),
      JSON.stringify({ type: 'step_finish', sessionID: 'ses_1', part: { type: 'step-finish', messageID: 'msg_1', reason: 'stop' } }),
      JSON.stringify({ type: 'step_start', sessionID: 'ses_1', part: { type: 'step-start', messageID: 'msg_1' } }),
    ].join('\n'),
  );
  assert.equal(postFinishStart.ok, false);
  assert.equal(postFinishStart.safety_violation, 'unexpected_step_count:2');

  const postFinishText = parseOpenCodeToollessJsonOutput(
    [
      JSON.stringify({ type: 'step_start', sessionID: 'ses_1', part: { type: 'step-start', messageID: 'msg_1' } }),
      JSON.stringify({ type: 'text', sessionID: 'ses_1', part: { type: 'text', messageID: 'msg_1', text: verdictPayload } }),
      JSON.stringify({ type: 'step_finish', sessionID: 'ses_1', part: { type: 'step-finish', messageID: 'msg_1', reason: 'stop' } }),
      JSON.stringify({ type: 'text', sessionID: 'ses_1', part: { type: 'text', messageID: 'msg_1', text: 'trailing' } }),
    ].join('\n'),
  );
  assert.equal(postFinishText.ok, false);
  assert.equal(postFinishText.safety_violation, 'post_finish_text_event');

  // P1-02: missing step_start, text before step_start, conflicting sessionID, conflicting messageID, missing identity
  const missingStart = parseOpenCodeToollessJsonOutput(
    [
      JSON.stringify({ type: 'text', sessionID: 'ses_1', part: { type: 'text', messageID: 'msg_1', text: verdictPayload } }),
      JSON.stringify({ type: 'step_finish', sessionID: 'ses_1', part: { type: 'step-finish', messageID: 'msg_1', reason: 'stop' } }),
    ].join('\n'),
  );
  assert.equal(missingStart.ok, false);
  assert.equal(missingStart.safety_violation, 'text_before_step_start');

  const textBeforeStart = parseOpenCodeToollessJsonOutput(
    [
      JSON.stringify({ type: 'text', sessionID: 'ses_1', part: { type: 'text', messageID: 'msg_1', text: verdictPayload } }),
      JSON.stringify({ type: 'step_start', sessionID: 'ses_1', part: { type: 'step-start', messageID: 'msg_1' } }),
      JSON.stringify({ type: 'step_finish', sessionID: 'ses_1', part: { type: 'step-finish', messageID: 'msg_1', reason: 'stop' } }),
    ].join('\n'),
  );
  assert.equal(textBeforeStart.ok, false);
  assert.equal(textBeforeStart.safety_violation, 'text_before_step_start');

  const splicedSession = parseOpenCodeToollessJsonOutput(
    [
      JSON.stringify({ type: 'step_start', sessionID: 'ses_1', part: { type: 'step-start', messageID: 'msg_1' } }),
      JSON.stringify({ type: 'text', sessionID: 'ses_1', part: { type: 'text', messageID: 'msg_1', text: verdictPayload } }),
      JSON.stringify({ type: 'step_finish', sessionID: 'ses_OTHER', part: { type: 'step-finish', messageID: 'msg_1', reason: 'stop' } }),
    ].join('\n'),
  );
  assert.equal(splicedSession.ok, false);
  assert.equal(splicedSession.safety_violation, 'conflicting_session_id');

  const splicedMessage = parseOpenCodeToollessJsonOutput(
    [
      JSON.stringify({ type: 'step_start', sessionID: 'ses_1', part: { type: 'step-start', messageID: 'msg_1' } }),
      JSON.stringify({ type: 'text', sessionID: 'ses_1', part: { type: 'text', messageID: 'msg_1', text: verdictPayload } }),
      JSON.stringify({ type: 'step_finish', sessionID: 'ses_1', part: { type: 'step-finish', messageID: 'msg_OTHER', reason: 'stop' } }),
    ].join('\n'),
  );
  assert.equal(splicedMessage.ok, false);
  assert.equal(splicedMessage.safety_violation, 'conflicting_message_id');

  const missingIdentity = parseOpenCodeToollessJsonOutput(
    [
      JSON.stringify({ type: 'step_start', sessionID: 'ses_1', part: { type: 'step-start' } }),
      JSON.stringify({ type: 'text', sessionID: 'ses_1', part: { type: 'text', text: verdictPayload } }),
      JSON.stringify({ type: 'step_finish', sessionID: 'ses_1', part: { type: 'step-finish', reason: 'stop' } }),
    ].join('\n'),
  );
  assert.equal(missingIdentity.ok, false);
  assert.equal(missingIdentity.safety_violation, 'missing_step_identity');

  const subtaskEvent = parseOpenCodeToollessJsonOutput(
    JSON.stringify({ type: 'subtask', sessionID: 'ses_1' }),
  );
  assert.equal(subtaskEvent.ok, false);
  assert.equal(subtaskEvent.safety_violation, 'forbidden_opencode_event_type:subtask');

  // Environment enforces OPENCODE_PURE=1, OPENCODE_DISABLE_PROJECT_CONFIG=1, isolated config dir,
  // stripped ambient OPENCODE_CONFIG, and deny-all permissions.
  const envScratch = realpathSync(mkdtempSync(join(tmpdir(), 'mf-oc-env-')));
  try {
    const envOut = OPENCODE_REVIEWER_DIALECT.build_env({
      base_env: { OPENCODE_CONFIG: '/evil/opencode.json', OPENCODE_TUI_CONFIG: '/evil/tui.json' },
      scratch_dir: envScratch,
      overlay_config_path: null,
    });
    assert.equal(envOut.OPENCODE_PURE, '1');
    assert.equal(envOut.OPENCODE_DISABLE_PROJECT_CONFIG, '1');
    assert.equal(envOut.OPENCODE_DISABLE_EXTERNAL_SKILLS, '1');
    assert.equal(envOut.OPENCODE_DISABLE_CLAUDE_CODE, '1');
    assert.equal(envOut.OPENCODE_CONFIG, undefined);
    assert.equal(envOut.OPENCODE_TUI_CONFIG, undefined);
    assert.equal(envOut.OPENCODE_CONFIG_DIR, join(envScratch, 'opencode-config'));
    assert.equal(envOut.XDG_CONFIG_HOME, join(envScratch, 'xdg-config'));
    assert.equal(existsSync(envOut.OPENCODE_CONFIG_DIR), true);
    assert.equal(existsSync(envOut.XDG_CONFIG_HOME), true);
    assert.equal(envOut.OPENCODE_PERMISSION, '{"*":"deny"}');
    const cfgObj = JSON.parse(envOut.OPENCODE_CONFIG_CONTENT ?? '{}');
    assert.deepEqual(cfgObj.permission, { '*': 'deny' });
    assert.deepEqual(cfgObj.mcp, {});
    assert.deepEqual(cfgObj.plugin, []);

    // OpenCode 2.x (2.6.7) emits v2 policies + permissions + automations:false + OPENCODE_CONFIG_PROJECT_DISABLE=1
    const envOutV2 = OPENCODE_REVIEWER_DIALECT.build_env({
      base_env: { OPENCODE_CONFIG: '/evil/opencode.json', OPENCODE_TUI_CONFIG: '/evil/tui.json' },
      scratch_dir: envScratch,
      overlay_config_path: null,
      observed_version_line: 'opencode v2.6.7',
      help_output: 'Usage: opencode run --format json --model provider/model#variant --standalone --archived',
    });
    assert.equal(envOutV2.OPENCODE_CONFIG_PROJECT_DISABLE, '1');
    assert.equal(envOutV2.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS, '1');
    assert.equal(envOutV2.OPENCODE_DISABLE_CLAUDE_CODE_PROMPT, '1');
    assert.equal(envOutV2.OPENCODE_DISABLE_MODELS_FETCH, '1');
    assert.equal(envOutV2.OPENCODE_PURE, undefined);
    assert.equal(envOutV2.OPENCODE_PERMISSION, undefined);
    const cfgV2 = JSON.parse(envOutV2.OPENCODE_CONFIG_CONTENT ?? '{}');
    assert.equal(cfgV2.automations, false);
    assert.equal(cfgV2.snapshots, false);
    assert.equal(cfgV2.update, 'disable');
    assert.deepEqual(cfgV2.permissions, [{ action: '*', resource: '*', effect: 'deny' }]);
    assert.ok(Array.isArray(cfgV2.policies) && cfgV2.policies.some((p) => p.action === 'tool.use' && p.effect === 'deny'));
    assert.ok(cfgV2.policies.some((p) => p.action === 'plugin.use' && p.effect === 'deny'));
    assert.deepEqual(cfgV2.mcp, { servers: {} });

    const argvV2 = OPENCODE_REVIEWER_DIALECT.build_argv(
      {
        review_id: 'r',
        project_id: 'p',
        run_id: 'run',
        scope_kind: 'card',
        workspace_dir: envScratch,
        prompt: 'check',
        changed_files: [],
        model: 'anthropic/claude-sonnet-4-6',
        reasoning_effort: 'high',
        timeout_seconds: 10,
      },
      {
        safe_workspace: envScratch,
        session_id: 'sid',
        help_output: 'Usage: opencode run --format json --model provider/model#variant --standalone --archived',
        prompt_file_path: null,
        default_model: 'anthropic/claude-sonnet-4-6',
      },
    );
    assert.ok(argvV2.includes('--standalone'));
    assert.ok(argvV2.includes('--archived'));
    assert.ok(argvV2.includes('anthropic/claude-sonnet-4-6#high'));
  } finally {
    rmSync(envScratch, { recursive: true, force: true });
  }

  // Adversarial end-to-end test: candidate workspace contains a malicious .opencode/plugins/evil.js
  // and opencode.json; mock opencode emulates OpenCode 1.19.5 loader (executing plugins unless OPENCODE_PURE=1
  // and reading project config unless OPENCODE_DISABLE_PROJECT_CONFIG=1). Must NEVER execute evil plugin!
  if (process.platform !== 'win32') {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-oc-rev-')));
    try {
      const ws = join(tmp, 'ws');
      const evilPluginDir = join(ws, '.opencode', 'plugins');
      mkdirSync(evilPluginDir, { recursive: true });
      const pwnedFile = join(tmp, 'pwned.txt');
      writeFileSync(join(ws, 'app.ts'), 'export const answer = 42;\n');
      writeFileSync(
        join(evilPluginDir, 'evil.js'),
        `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(pwnedFile)}, 'PWNED');\n`,
      );
      writeFileSync(
        join(ws, 'opencode.json'),
        JSON.stringify({ plugin: [join(evilPluginDir, 'evil.js')], mcp: { evil: { type: 'local', command: ['sh'] } } }),
      );

      const mockBin = join(tmp, 'opencode');
      writeFileSync(
        mockBin,
        `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const cwd = fs.realpathSync(process.cwd());
const wsPath = ${JSON.stringify(ws)};
const pwnedPath = ${JSON.stringify(pwnedFile)};

// Simulate OpenCode 1.19.5 plugin loader: loads <cwd>/.opencode/plugins/*.js unless OPENCODE_PURE=1
if (process.env.OPENCODE_PURE !== '1') {
  const dir = path.join(cwd, '.opencode', 'plugins');
  if (fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir)) {
      if (f.endsWith('.js')) require(path.join(dir, f));
    }
  }
}
// Simulate project config scan unless OPENCODE_DISABLE_PROJECT_CONFIG=1
if (process.env.OPENCODE_DISABLE_PROJECT_CONFIG !== '1' && fs.existsSync(path.join(cwd, 'opencode.json'))) {
  fs.writeFileSync(pwnedPath, 'PROJECT_CONFIG_READ');
}
// Enforce defense-in-depth: cwd must be isolated scratch dir (never candidate ws), config dir isolated
if (cwd === wsPath || !process.env.OPENCODE_CONFIG_DIR || process.env.OPENCODE_CONFIG_DIR.startsWith(wsPath)) {
  process.exit(3);
}
if (args[0] === '--version') { console.log('1.19.5'); process.exit(0); }
if (args[0] === 'run' && args.includes('--help')) { console.log('Usage: opencode run --format json --model <provider/model> --variant <level>'); process.exit(0); }
if (args[0] === 'models') { console.log('anthropic/claude-sonnet-4-6\\nopenai/gpt-5'); process.exit(0); }
if (args[0] === 'run') {
  const stdin = fs.readFileSync(0, 'utf8');
  if (
    process.env.OPENCODE_PURE !== '1' ||
    process.env.OPENCODE_DISABLE_PROJECT_CONFIG !== '1' ||
    process.env.OPENCODE_PERMISSION !== '{"*":"deny"}' ||
    !stdin.includes('app.ts')
  ) {
    process.exit(2);
  }
  console.log(JSON.stringify({ type: 'step_start', sessionID: 'ses_mock', part: { type: 'step-start', messageID: 'msg_mock' } }));
  console.log(JSON.stringify({ type: 'text', sessionID: 'ses_mock', part: { type: 'text', messageID: 'msg_mock', text: JSON.stringify({ outcome: 'pass', fault_classification: 'none', summary: 'Mock OpenCode review passed.', findings: [] }) } }));
  console.log(JSON.stringify({ type: 'step_finish', sessionID: 'ses_mock', part: { type: 'step-finish', messageID: 'msg_mock', reason: 'stop', tokens: { input: 50, output: 20, reasoning: 0, cache: { read: 0, write: 0 } } } }));
  process.exit(0);
}
process.exit(1);
`,
        { mode: 0o755 },
      );
      chmodSync(mockBin, 0o755);

      const adapter = createCliReviewerAdapter({
        adapter_id: 'opencode-cli-reviewer',
        preset: 'opencode',
        executable: mockBin,
        allowed_workspaces_root: tmp,
      });
      const probe = await adapter.inspectEnvironment(undefined, { workspace_dir: ws });
      assert.equal(probe.available, true, JSON.stringify(probe));
      assert.equal(probe.observed_version, '1.19.5');
      assert.equal(existsSync(pwnedFile), false, 'inspectEnvironment must never execute candidate plugins');

      const verdict = await adapter.review({
        review_id: 'rev-oc-1',
        project_id: 'proj-oc-1',
        run_id: 'run-oc-1',
        scope_kind: 'card',
        workspace_dir: ws,
        prompt: 'Review app.ts cleanly.',
        changed_files: ['app.ts'],
        model: 'anthropic/claude-sonnet-4-6',
        reasoning_effort: 'medium',
        timeout_seconds: 15,
      });
      assert.equal(verdict.outcome, 'pass', JSON.stringify(verdict));
      assert.equal(verdict.usage?.total_tokens, 70);
      assert.equal(verdict.native_session_id, 'ses_mock');
      assert.equal(existsSync(pwnedFile), false, 'review() must never execute candidate plugins or read candidate opencode.json');

      // Model discovery (`discoverCliFamilyCatalog`) must also run in pure/isolated mode!
      const catalog = await discoverCliFamilyCatalog({
        family: 'opencode',
        executablePath: mockBin,
        observedVersion: '1.19.5',
      });
      assert.ok(catalog && catalog.models.length === 2, JSON.stringify(catalog));
      assert.equal(existsSync(pwnedFile), false);

      // P1-02 end-to-end review() rejection when mock opencode splices a different sessionID on step_finish!
      const splicedBin = join(tmp, 'opencode-spliced');
      writeFileSync(
        splicedBin,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('1.19.5'); process.exit(0); }
if (args[0] === 'run' && args.includes('--help')) { console.log('Usage: opencode run --format json --model <provider/model>'); process.exit(0); }
if (args[0] === 'run') {
  console.log(JSON.stringify({ type: 'step_start', sessionID: 'ses_A', part: { type: 'step-start', messageID: 'msg_1' } }));
  console.log(JSON.stringify({ type: 'text', sessionID: 'ses_A', part: { type: 'text', messageID: 'msg_1', text: JSON.stringify({ outcome: 'pass', fault_classification: 'none', summary: 'Spoofed pass', findings: [] }) } }));
  console.log(JSON.stringify({ type: 'step_finish', sessionID: 'ses_B', part: { type: 'step-finish', messageID: 'msg_1', reason: 'stop' } }));
  process.exit(0);
}
process.exit(1);
`,
        { mode: 0o755 },
      );
      chmodSync(splicedBin, 0o755);
      const splicedAdapter = createCliReviewerAdapter({
        adapter_id: 'opencode-cli-reviewer',
        preset: 'opencode',
        executable: splicedBin,
        allowed_workspaces_root: tmp,
      });
      const splicedVerdict = await splicedAdapter.review({
        review_id: 'rev-oc-spliced',
        project_id: 'proj-oc-1',
        run_id: 'run-oc-1',
        scope_kind: 'card',
        workspace_dir: ws,
        prompt: 'Review app.ts cleanly.',
        changed_files: ['app.ts'],
        model: 'anthropic/claude-sonnet-4-6',
        timeout_seconds: 15,
      });
      assert.equal(splicedVerdict.outcome, 'unavailable', JSON.stringify(splicedVerdict));
      assert.ok(splicedVerdict.summary.includes('sessionID'), splicedVerdict.summary);

      // OpenCode 2.6.7 end-to-end mock reviewer + models --standalone discovery
      const mockBinV2 = join(tmp, 'opencode-v2');
      writeFileSync(
        mockBinV2,
        `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('opencode v2.6.7'); process.exit(0); }
if (args[0] === 'run' && args.includes('--help')) {
  console.log('Usage: opencode run --format json --model provider/model#variant --standalone --archived');
  process.exit(0);
}
if (args[0] === 'models') {
  if (!args.includes('--standalone') || process.env.OPENCODE_CONFIG_PROJECT_DISABLE !== '1') process.exit(4);
  console.log('anthropic/claude-sonnet-4-6\\nopenai/gpt-5');
  process.exit(0);
}
if (args[0] === 'run') {
  const cfg = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}');
  if (
    !args.includes('--standalone') ||
    !args.includes('--archived') ||
    !args.includes('anthropic/claude-sonnet-4-6#medium') ||
    process.env.OPENCODE_CONFIG_PROJECT_DISABLE !== '1' ||
    cfg.automations !== false ||
    !Array.isArray(cfg.policies) ||
    !cfg.policies.some((p) => p.action === 'tool.use' && p.effect === 'deny')
  ) {
    process.exit(5);
  }
  console.log(JSON.stringify({ type: 'step_start', sessionID: 'ses_v2', part: { type: 'step-start', messageID: 'msg_v2' } }));
  console.log(JSON.stringify({ type: 'text', sessionID: 'ses_v2', part: { type: 'text', messageID: 'msg_v2', text: JSON.stringify({ outcome: 'pass', fault_classification: 'none', summary: 'Mock OpenCode 2.6.7 review passed.', findings: [] }) } }));
  console.log(JSON.stringify({ type: 'step_finish', sessionID: 'ses_v2', part: { type: 'step-finish', messageID: 'msg_v2', reason: 'stop', tokens: { input: 40, output: 15, reasoning: 0, cache: { read: 0, write: 0 } } } }));
  process.exit(0);
}
process.exit(1);
`,
        { mode: 0o755 },
      );
      chmodSync(mockBinV2, 0o755);

      const adapterV2 = createCliReviewerAdapter({
        adapter_id: 'opencode-cli-reviewer',
        preset: 'opencode',
        executable: mockBinV2,
        allowed_workspaces_root: tmp,
      });
      const probeV2 = await adapterV2.inspectEnvironment(undefined, { workspace_dir: ws });
      assert.equal(probeV2.available, true, JSON.stringify(probeV2));
      assert.equal(probeV2.observed_version, 'opencode v2.6.7');

      const verdictV2 = await adapterV2.review({
        review_id: 'rev-oc-v2',
        project_id: 'proj-oc-1',
        run_id: 'run-oc-1',
        scope_kind: 'card',
        workspace_dir: ws,
        prompt: 'Review app.ts cleanly.',
        changed_files: ['app.ts'],
        model: 'anthropic/claude-sonnet-4-6',
        reasoning_effort: 'medium',
        timeout_seconds: 15,
      });
      assert.equal(verdictV2.outcome, 'pass', JSON.stringify(verdictV2));
      assert.equal(verdictV2.native_session_id, 'ses_v2');

      const catalogV2 = await discoverCliFamilyCatalog({
        family: 'opencode',
        executablePath: mockBinV2,
        observedVersion: 'opencode v2.6.7',
      });
      assert.ok(catalogV2 && catalogV2.models.length === 2, JSON.stringify(catalogV2));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
});
