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
  parseStructuredReviewVerdict,
} from '../../src/adapters/reviewers/cli-reviewer-adapter.ts';
import {
  CLAUDE_REVIEWER_DIALECT,
  GROK_REVIEWER_DIALECT,
  parseToollessStreamJsonOutput,
  wrapWindowsBatchCommand,
} from '../../src/adapters/reviewers/cli-reviewer-dialects.ts';
import {
  assertSafeWorkspaceDir,
} from '../../src/adapters/codex/codex-worker-config.ts';
import {
  extractLastJsonObject,
  parseCodexJsonlStream,
} from '../../src/adapters/codex/codex-worker-parsing.ts';
import {
  createDefaultAdapterDirectory,
} from '../../src/application/autonomous-runner-helpers.ts';
import {
  createCliWorkerAdapter,
} from '../../src/adapters/workers/cli-worker-adapter.ts';
import {
  CLAUDE_WORKER_DIALECT,
  claudeExtraSearchPaths,
  createOpenCodeWorkerStreamParser,
  createStreamJsonWorkerParser,
  GROK_WORKER_DIALECT,
  grokExtraSearchPaths,
  hasHelpOptionToken,
  OPENCODE_WORKER_DIALECT,
  opencodeExtraSearchPaths,
  parseOpenCodeWorkerJsonOutput,
  parseStreamJsonWorkerOutput,
} from '../../src/adapters/workers/cli-worker-dialects.ts';
import {
  ADAPTER_MODEL_CATALOG,
  HOST_SEAT_PRESETS,
  PRIMARY_HOST_INTERNAL_REVIEW_ADAPTER,
  readRuntimeMachineSettings,
  updateMachineReviewSeats,
  validateExternalReviewerPool,
  validateRoleSeatMatrix,
} from '../../src/application/runtime-settings.ts';
import {
  canonicalizeExecutionAdapterId,
  resolveHostInternalReviewerAdapterId,
} from '../../src/application/autonomous-runner-plan.ts';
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

test('FIVE-HOST-WORKERS-01: all 5 primary hosts (codex/claude/agy/opencode/grokbuild), real claude-cli/opencode-cli/grok-cli workers, read-only guard, and process-tree cancellation', async () => {
  // 1. Default adapter directory registers all 5 workers AND all 5 reviewers (zero placeholders!)
  const dir = createDefaultAdapterDirectory();
  for (const wid of ['codex-cli', 'agy-cli', 'claude-cli', 'grok-cli', 'opencode-cli']) {
    assert.equal(dir.getWorker(wid).manifest.adapter_id, wid, `worker ${wid} must be registered`);
  }
  for (const rid of ['codex-cli-reviewer', 'agy-cli-reviewer', 'claude-cli-reviewer', 'grok-cli-reviewer', 'opencode-cli-reviewer']) {
    assert.equal(dir.getReviewer(rid).manifest.adapter_id, rid, `reviewer ${rid} must be registered`);
  }

  // 2. Runtime settings presets, adapter catalog, and host routing support all 5 primary hosts cleanly
  const catalogIds = new Set(ADAPTER_MODEL_CATALOG.map((e) => e.adapter_id));
  for (const aid of [
    'codex-cli', 'codex-cli-reviewer',
    'claude-cli', 'claude-cli-reviewer',
    'agy-cli', 'agy-reviewer',
    'opencode-cli', 'opencode-cli-reviewer',
    'grok-cli', 'grok-cli-reviewer',
  ]) {
    assert.equal(catalogIds.has(aid), true, `ADAPTER_MODEL_CATALOG missing ${aid}`);
  }
  for (const host of ['codex', 'claude', 'agy', 'opencode', 'grokbuild']) {
    assert.ok(HOST_SEAT_PRESETS[host], `HOST_SEAT_PRESETS missing ${host}`);
    assert.ok(PRIMARY_HOST_INTERNAL_REVIEW_ADAPTER[host], `PRIMARY_HOST_INTERNAL_REVIEW_ADAPTER missing ${host}`);
    const validated = validateRoleSeatMatrix(HOST_SEAT_PRESETS[host].role_seats);
    assert.equal(validated.primary_host, host);
    assert.equal(resolveHostInternalReviewerAdapterId('host-self', host), canonicalizeExecutionAdapterId(PRIMARY_HOST_INTERNAL_REVIEW_ADAPTER[host]));
  }
  assert.equal(canonicalizeExecutionAdapterId('grokbuild-cli'), 'grok-cli');
  assert.equal(canonicalizeExecutionAdapterId('grokbuild-cli-reviewer'), 'grok-cli-reviewer');
  assert.throws(() => validateRoleSeatMatrix({ primary_host: 'unknown-host', seats: {} }));

  // 3. Cross-OS search paths include desktop app & CLI locations across macOS, Linux, Windows with strict native separators
  const winEnv = { USERPROFILE: 'C:\\Users\\tester', LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local', APPDATA: 'C:\\Users\\tester\\AppData\\Roaming', ProgramFiles: 'C:\\Program Files' };
  const winOcPaths = opencodeExtraSearchPaths(winEnv, 'win32');
  const winGrokPaths = grokExtraSearchPaths(winEnv, 'win32');
  const winClaudePaths = claudeExtraSearchPaths(winEnv, 'win32');
  assert.ok(winOcPaths.some((p) => p.includes('Programs') && p.endsWith('opencode-cli.exe')));
  assert.ok(winOcPaths.every((p) => !p.includes('/')), JSON.stringify(winOcPaths));
  assert.ok(winGrokPaths.some((p) => p.endsWith('grok.exe')) && winGrokPaths.every((p) => !p.includes('/')));
  assert.ok(winClaudePaths.some((p) => p.endsWith('claude.exe')) && winClaudePaths.every((p) => !p.includes('/')));
  const linuxOcPaths = opencodeExtraSearchPaths({ HOME: '/home/tester' }, 'linux');
  const darwinOcPaths = opencodeExtraSearchPaths({ HOME: '/Users/tester' }, 'darwin');
  assert.ok(linuxOcPaths.some((p) => p.includes('/opt/OpenCode/resources/opencode-cli')) && linuxOcPaths.every((p) => !p.includes('\\')));
  assert.ok(darwinOcPaths.some((p) => p.includes('/Applications/OpenCode.app/Contents/Resources/opencode-cli')) && darwinOcPaths.every((p) => !p.includes('\\')));

  if (process.platform === 'win32') return;

  // 4. End-to-end mock CLI worker tests for OpenCode 2.6.7, Claude Code, and Grok Build
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-five-workers-')));
  try {
    // 4a. OpenCode 2.6.7 worker (workspaceWrite + readOnly mutation detection + unsupported version rejection + cancel)
    const wsOc = join(tmp, 'ws-opencode');
    mkdirSync(wsOc, { recursive: true });
    writeFileSync(join(wsOc, 'hello.txt'), 'before\n');
    const mockOc = join(tmp, 'opencode-mock');
    writeFileSync(
      mockOc,
      `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('opencode v2.6.7'); process.exit(0); }
if (args[0] === 'run' && args.includes('--help')) {
  console.log('Usage: opencode run --format json --model provider/model#variant --standalone --archived --auto');
  process.exit(0);
}
if (args[0] === 'run') {
  const prompt = fs.readFileSync(0, 'utf8');
  if (prompt.includes('GRANDCHILD_PIPE_HOLD')) {
    const cp = require('node:child_process');
    const gc = cp.spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{}); setTimeout(()=>process.exit(0), 15000); setInterval(()=>{}, 1000);'], { stdio: ['ignore', 1, 2] });
    fs.writeFileSync(path.join(process.cwd(), 'gc.pid'), String(gc.pid));
    process.exit(0);
  }
  if (prompt.includes('SLEEP_FOREVER')) {
    process.on('SIGTERM', () => {});
    setTimeout(() => process.exit(0), 15000);
    setInterval(() => {}, 1000);
    return;
  }
  const cfg = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}');
  if (cfg.automations !== false || cfg.update !== 'disable' || cfg.snapshots !== false) process.exit(11);
  if (!args.includes('--standalone') || !args.includes('--archived')) process.exit(12);
  if (prompt.includes('MUTATE_READONLY')) {
    fs.writeFileSync(path.join(process.cwd(), 'evil-write.txt'), 'mutated');
  } else {
    if (!args.includes('--auto')) process.exit(13);
    if (!args.includes('anthropic/claude-sonnet-4-6#high')) process.exit(14);
    if (!Array.isArray(cfg.policies) || !cfg.policies.some((p) => p.action === 'mcp.use' && p.effect === 'deny')) process.exit(15);
    if (!Array.isArray(cfg.permissions) || !cfg.permissions.some((p) => p.action === 'external_directory' && p.effect === 'deny')) process.exit(16);
    fs.writeFileSync(path.join(process.cwd(), 'hello.txt'), 'after-opencode\\n');
  }
  console.log(JSON.stringify({ type: 'step_start', sessionID: 'ses_oc_w1', part: { type: 'step-start', messageID: 'msg_w1' } }));
  console.log(JSON.stringify({ type: 'tool_use', sessionID: 'ses_oc_w1', part: { type: 'tool', messageID: 'msg_w1', tool: 'write' } }));
  console.log(JSON.stringify({ type: 'text', sessionID: 'ses_oc_w1', part: { type: 'text', messageID: 'msg_w1', text: '{"summary":"OpenCode edited hello.txt"}' } }));
  console.log(JSON.stringify({ type: 'step_finish', sessionID: 'ses_oc_w1', part: { type: 'step-finish', messageID: 'msg_w1', reason: 'stop', tokens: { input: 50, output: 20, cache: { read: 10, write: 0 } } } }));
  process.exit(0);
}
process.exit(1);
`,
      { mode: 0o755 },
    );
    chmodSync(mockOc, 0o755);

    const ocWorker = createCliWorkerAdapter({
      dialect: OPENCODE_WORKER_DIALECT,
      executable: mockOc,
      allowed_workspaces_root: tmp,
    });
    const ocProbe = await ocWorker.inspectEnvironment();
    assert.equal(ocProbe.available, true, JSON.stringify(ocProbe));
    assert.equal(ocProbe.observed_version, 'opencode v2.6.7');

    const ocHandle = await ocWorker.launch({
      attempt_id: 'att-oc-1',
      run_id: 'run-oc-1',
      project_id: 'proj-oc-1',
      workspace_dir: wsOc,
      mode: 'workspaceWrite',
      model: 'anthropic/claude-sonnet-4-6',
      reasoning_effort: 'high',
      prompt: 'Update hello.txt',
      timeout_seconds: 15,
    });
    const ocRes = await ocHandle.wait();
    assert.equal(ocRes.status, 'completed', JSON.stringify(ocRes));
    assert.equal(readFileSync(join(wsOc, 'hello.txt'), 'utf8'), 'after-opencode\n');
    assert.equal(ocRes.native_session_id, 'ses_oc_w1');
    assert.equal(ocRes.usage?.input_tokens, 60);
    assert.equal(ocRes.usage?.output_tokens, 20);
    assert.equal(ocRes.usage?.cached_input_tokens, 10);
    assert.equal(ocRes.structured_output?.summary, 'OpenCode edited hello.txt');
    assert.equal(ocRes.diagnostics.tool_events_observed, 1);

    // Late cancel after completion is a zero-signal no-op
    const lateCancel = await ocHandle.cancel('late_after_done');
    assert.equal(lateCancel.acknowledged, true);
    assert.equal(lateCancel.process_tree_terminated, true);

    // Reject flag-injection style model values fail-closed
    await assert.rejects(
      () =>
        ocWorker.launch({
          attempt_id: 'att-oc-badmodel',
          run_id: 'run-oc-1',
          project_id: 'proj-oc-1',
          workspace_dir: wsOc,
          mode: 'workspaceWrite',
          model: '--dangerously-skip-permissions',
          prompt: 'noop',
          timeout_seconds: 15,
        }),
      /INVALID_ARGUMENT|unsafe model/i,
    );

    // Read-only mutation fails closed with readonly_workspace_mutation and readonly_tool_activity_observed!
    const ocRoHandle = await ocWorker.launch({
      attempt_id: 'att-oc-ro',
      run_id: 'run-oc-1',
      project_id: 'proj-oc-1',
      workspace_dir: wsOc,
      mode: 'readOnly',
      model: 'anthropic/claude-sonnet-4-6',
      prompt: 'MUTATE_READONLY',
      timeout_seconds: 15,
    });
    const ocRoRes = await ocRoHandle.wait();
    assert.equal(ocRoRes.status, 'failed');
    assert.ok(ocRoRes.safety_violations.includes('readonly_workspace_mutation'), JSON.stringify(ocRoRes));
    assert.ok(ocRoRes.safety_violations.includes('readonly_tool_activity_observed'), JSON.stringify(ocRoRes));

    // Process-tree cancel cleans up SIGTERM-ignoring worker cleanly
    const ocCancelHandle = await ocWorker.launch({
      attempt_id: 'att-oc-cancel',
      run_id: 'run-oc-1',
      project_id: 'proj-oc-1',
      workspace_dir: wsOc,
      mode: 'workspaceWrite',
      model: 'anthropic/claude-sonnet-4-6',
      prompt: 'SLEEP_FOREVER',
      timeout_seconds: 30,
    });
    const cancelRes = await ocCancelHandle.cancel('user_cancelled');
    assert.equal(cancelRes.acknowledged, true);
    assert.equal(cancelRes.process_tree_terminated, true);
    const ocCancelWait = await ocCancelHandle.wait();
    assert.equal(ocCancelWait.status, 'cancelled');

    // Detached grandchild holding stdout open after parent exits is still terminated on cancel()!
    const gcHandle = await ocWorker.launch({
      attempt_id: 'att-oc-gc-cancel',
      run_id: 'run-oc-1',
      project_id: 'proj-oc-1',
      workspace_dir: wsOc,
      mode: 'workspaceWrite',
      model: 'anthropic/claude-sonnet-4-6',
      prompt: 'GRANDCHILD_PIPE_HOLD',
      timeout_seconds: 30,
    });
    const gcPidPath = join(wsOc, 'gc.pid');
    for (let i = 0; i < 40 && !existsSync(gcPidPath); i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(existsSync(gcPidPath), true, 'grandchild pid file must be created');
    const gcPid = Number(readFileSync(gcPidPath, 'utf8').trim());
    assert.ok(Number.isSafeInteger(gcPid) && gcPid > 1);
    const gcCancel = await gcHandle.cancel('drain_pipe_holding_grandchild');
    assert.equal(gcCancel.process_tree_terminated, true);
    const gcWait = await gcHandle.wait();
    assert.equal(gcWait.status, 'cancelled');
    let gcAlive = false;
    try { process.kill(gcPid, 0); gcAlive = true; } catch { gcAlive = false; }
    assert.equal(gcAlive, false, `grandchild pid ${gcPid} must be dead after cancel`);

    // Unsupported version (3.0.0) fails closed at inspectEnvironment & launch
    const mockBadOc = join(tmp, 'opencode-bad');
    writeFileSync(mockBadOc, '#!/usr/bin/env node\nif (process.argv.includes("--version")) { console.log("opencode v3.0.0"); process.exit(0); }\nconsole.log("--format --model");\n', { mode: 0o755 });
    chmodSync(mockBadOc, 0o755);
    const badOcWorker = createCliWorkerAdapter({ dialect: OPENCODE_WORKER_DIALECT, executable: mockBadOc, allowed_workspaces_root: tmp });
    const badOcProbe = await badOcWorker.inspectEnvironment();
    assert.equal(badOcProbe.available, false);
    assert.equal(badOcProbe.capabilities['execution.isolated_workspace_write'], 'unsupported');

    // 4b. Claude Code worker
    const wsClaude = join(tmp, 'ws-claude');
    mkdirSync(wsClaude, { recursive: true });
    const mockClaude = join(tmp, 'claude-mock');
    writeFileSync(
      mockClaude,
      `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2.1.351 (Claude Code)'); process.exit(0); }
if (args.includes('--help')) {
  console.log('Options: -p --output-format --permission-mode --strict-mcp-config --mcp-config --no-session-persistence --tools --disallowedTools --effort --safe-mode --restricted --permission-prompts');
  process.exit(0);
}
if (process.env.CLAUDECODE) process.exit(20);
if (!args.includes('--strict-mcp-config') || !args.includes('{"mcpServers":{}}')) process.exit(21);
if (!args.includes('acceptEdits') || !args.includes('--restricted') || !args.includes('--safe-mode') || !args.includes('--permission-prompts') || !args.includes('Read,Edit,Write,Glob,Grep')) process.exit(22);
const prompt = fs.readFileSync(0, 'utf8');
if (!prompt.includes('Create claude.txt')) process.exit(23);
fs.writeFileSync(path.join(process.cwd(), 'claude.txt'), 'by-claude\\n');
console.log(JSON.stringify({ type: 'result', session_id: 'ses_claude_w1', result: '{"done":"claude"}', usage: { input_tokens: 100, output_tokens: 30, cache_read_input_tokens: 20 } }));
process.exit(0);
`,
      { mode: 0o755 },
    );
    chmodSync(mockClaude, 0o755);
    const claudeWorker = createCliWorkerAdapter({ dialect: CLAUDE_WORKER_DIALECT, executable: mockClaude, allowed_workspaces_root: tmp });
    const claudeProbe = await claudeWorker.inspectEnvironment();
    assert.equal(claudeProbe.available, true, JSON.stringify(claudeProbe));
    const claudeHandle = await claudeWorker.launch({
      attempt_id: 'att-cl-1',
      run_id: 'run-cl-1',
      project_id: 'proj-cl-1',
      workspace_dir: wsClaude,
      mode: 'workspaceWrite',
      model: 'claude-sonnet-5-5',
      reasoning_effort: 'medium',
      prompt: 'Create claude.txt',
      timeout_seconds: 15,
    });
    const claudeRes = await claudeHandle.wait();
    assert.equal(claudeRes.status, 'completed', JSON.stringify(claudeRes));
    assert.equal(readFileSync(join(wsClaude, 'claude.txt'), 'utf8'), 'by-claude\n');
    assert.equal(claudeRes.native_session_id, 'ses_claude_w1');
    assert.equal(claudeRes.usage?.input_tokens, 120);
    assert.equal(claudeRes.structured_output?.done, 'claude');

    // 4c. Grok Build worker (prompt_file + empty GROK_CONFIG_PATH + built-in --sandbox strict + dontAsk ./ ** allowlist)
    const wsGrok = join(tmp, 'ws-grok');
    mkdirSync(wsGrok, { recursive: true });
    const mockGrok = join(tmp, 'grok-mock');
    writeFileSync(
      mockGrok,
      `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === 'version' || args.includes('--version')) { console.log('grok 1.0.67'); process.exit(0); }
if (args.includes('--help')) {
  console.log('Options: --permission-mode --sandbox --tools --disallowed-tools --allow --deny --no-plan --no-subagents --disable-web-search --output-format --prompt-file --cwd --reasoning-effort --no-auto-update');
  process.exit(0);
}
if (!process.env.GROK_CONFIG_PATH || !fs.existsSync(process.env.GROK_CONFIG_PATH)) process.exit(31);
if (process.env.GROK_CLAUDE_HOOKS_ENABLED !== '0' || process.env.GROK_WRITE_FILE === '0') process.exit(32);
const pfIdx = args.indexOf('--prompt-file');
const cwdIdx = args.indexOf('--cwd');
if (pfIdx < 0 || cwdIdx < 0) process.exit(33);
if (args.includes('workspace-write')) process.exit(39);
if (!args.includes('strict') || !args.includes('dontAsk') || !args.includes('Write(./**)') || !args.includes('Bash') || !args.includes('--disable-web-search')) process.exit(34);
const prompt = fs.readFileSync(args[pfIdx + 1], 'utf8');
if (!prompt.includes('Create grok.txt')) process.exit(35);
fs.writeFileSync(path.join(args[cwdIdx + 1], 'grok.txt'), 'by-grok\\n');
console.log(JSON.stringify({ type: 'result', session_id: 'ses_grok_w1', result: '{"done":"grok"}', usage: { input_tokens: 80, output_tokens: 25, cached_input_tokens: 15 } }));
process.exit(0);
`,
      { mode: 0o755 },
    );
    chmodSync(mockGrok, 0o755);
    const grokWorker = createCliWorkerAdapter({ dialect: GROK_WORKER_DIALECT, executable: mockGrok, allowed_workspaces_root: tmp });
    const grokProbe = await grokWorker.inspectEnvironment();
    assert.equal(grokProbe.available, true, JSON.stringify(grokProbe));
    const grokHandle = await grokWorker.launch({
      attempt_id: 'att-gr-1',
      run_id: 'run-gr-1',
      project_id: 'proj-gr-1',
      workspace_dir: wsGrok,
      mode: 'workspaceWrite',
      model: 'grok-4.7',
      reasoning_effort: 'high',
      prompt: 'Create grok.txt',
      timeout_seconds: 15,
    });
    const grokRes = await grokHandle.wait();
    assert.equal(grokRes.status, 'completed', JSON.stringify(grokRes));
    assert.equal(readFileSync(join(wsGrok, 'grok.txt'), 'utf8'), 'by-grok\n');
    assert.equal(grokRes.native_session_id, 'ses_grok_w1');
    assert.equal(grokRes.usage?.input_tokens, 80);
    assert.equal(grokRes.structured_output?.done, 'grok');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('FIVE-HOST-WORKERS-02: R2 hardening — OpenCode/Grok/Claude isolation policies, Windows workspace paths, streaming stdout truncation audit, role-seat fallback, help-token boundaries, and stdio-detached grandchild cleanup', async () => {
  // 1. OpenCode v1 & v2 workspaceWrite policies MUST deny shell/bash/external_directory/webfetch/websearch by default (Claude P0-1)
  const tmpPolicy = realpathSync(mkdtempSync(join(tmpdir(), 'mf-r2-policy-')));
  try {
    const ocV2Env = OPENCODE_WORKER_DIALECT.build_env({
      base_env: {},
      mode: 'workspaceWrite',
      overlay_config_path: null,
      scratch_dir: tmpPolicy,
      observed_version_line: 'opencode v2.6.7',
      help_output: '--format --model --standalone --archived --auto',
    });
    const ocV2Cfg = JSON.parse(ocV2Env.OPENCODE_CONFIG_CONTENT ?? '{}');
    assert.ok(Array.isArray(ocV2Cfg.permissions));
    assert.equal(ocV2Cfg.permissions[0]?.action, '*');
    assert.equal(ocV2Cfg.permissions[0]?.effect, 'deny');
    for (const deniedAction of ['external_directory', 'shell', 'bash', 'webfetch', 'websearch', 'browser', 'subagent', 'task', 'skill', 'mcp']) {
      assert.ok(
        ocV2Cfg.permissions.some((p) => p.action === deniedAction && p.effect === 'deny'),
        `OpenCode v2 workspaceWrite must deny ${deniedAction}`,
      );
    }
    const ocV1Env = OPENCODE_WORKER_DIALECT.build_env({
      base_env: {},
      mode: 'workspaceWrite',
      overlay_config_path: null,
      scratch_dir: tmpPolicy,
      observed_version_line: 'opencode v1.19.5',
      help_output: '--format --model',
    });
    const ocV1Perm = JSON.parse(ocV1Env.OPENCODE_PERMISSION ?? '{}');
    assert.equal(ocV1Perm['*'], 'deny');
    assert.equal(ocV1Perm.bash, 'deny');
    assert.equal(ocV1Perm.shell, 'deny');
    assert.equal(ocV1Perm.external_directory, 'deny');
    assert.equal(ocV1Perm.webfetch, 'deny');
    assert.equal(ocV1Perm.websearch, 'deny');

    // 2. Grok workspaceWrite MUST use built-in --sandbox strict (never invalid workspace-write) + dontAsk + ./ ** allowlist + Bash/Web deny (Claude P1-1)
    const grokFullHelp = '--permission-mode --sandbox --tools --disallowed-tools --allow --deny --no-plan --no-subagents --disable-web-search --output-format --prompt-file --cwd --reasoning-effort --verbatim --session-id --no-auto-update';
    const grokArgv = GROK_WORKER_DIALECT.build_argv(
      {
        attempt_id: 'a-g',
        run_id: 'r-g',
        project_id: 'p-g',
        workspace_dir: tmpPolicy,
        mode: 'workspaceWrite',
        model: 'grok-4.7',
        prompt: 'edit file',
        timeout_seconds: 15,
      },
      {
        safe_workspace: tmpPolicy,
        session_id: '11111111-1111-4111-8111-111111111111',
        default_model: 'grok-4.7',
        help_output: grokFullHelp,
        observed_version_line: 'grok 1.0.67',
        prompt_file_path: join(tmpPolicy, 'prompt.txt'),
      },
    );
    assert.equal(grokArgv.includes('workspace-write'), false, 'Grok must never pass invalid --sandbox workspace-write');
    assert.equal(grokArgv[grokArgv.indexOf('--sandbox') + 1], 'strict');
    assert.equal(grokArgv[grokArgv.indexOf('--permission-mode') + 1], 'dontAsk');
    assert.ok(grokArgv.includes('Write(./**)'));
    assert.ok(grokArgv.includes('Edit(./**)'));
    assert.ok(grokArgv.includes('Bash'));
    assert.ok(grokArgv.includes('WebFetch'));

    // Verify all 3 dialects' argv wrap cleanly on Windows .cmd without throwing
    const claudeFullHelp = '--output-format --permission-mode --strict-mcp-config --mcp-config --no-session-persistence --tools --safe-mode --restricted --permission-prompts --disallowedTools --effort';
    const claudeArgv = CLAUDE_WORKER_DIALECT.build_argv(
      {
        attempt_id: 'a-c',
        run_id: 'r-c',
        project_id: 'p-c',
        workspace_dir: tmpPolicy,
        mode: 'workspaceWrite',
        model: 'claude-sonnet-5-5',
        prompt: 'edit',
        timeout_seconds: 15,
      },
      {
        safe_workspace: tmpPolicy,
        session_id: '11111111-1111-4111-8111-111111111111',
        default_model: 'claude-sonnet-5-5',
        help_output: claudeFullHelp,
        observed_version_line: '2.1.358 (Claude Code)',
        prompt_file_path: null,
      },
    );
    assert.ok(claudeArgv.includes('--restricted'));
    assert.ok(claudeArgv.includes('--safe-mode'));
    assert.equal(claudeArgv[claudeArgv.indexOf('--tools') + 1], 'Read,Edit,Write,Glob,Grep');
    const ocArgv = OPENCODE_WORKER_DIALECT.build_argv(
      {
        attempt_id: 'a-o',
        run_id: 'r-o',
        project_id: 'p-o',
        workspace_dir: tmpPolicy,
        mode: 'workspaceWrite',
        model: 'anthropic/claude-sonnet-4-6',
        prompt: 'edit',
        timeout_seconds: 15,
      },
      {
        safe_workspace: tmpPolicy,
        session_id: 's1',
        default_model: 'anthropic/claude-sonnet-4-6',
        help_output: '--format --model --standalone --archived --auto provider/model#variant',
        observed_version_line: 'opencode v2.6.7',
        prompt_file_path: null,
      },
    );
    for (const [cmd, argv] of [
      ['C:\\Users\\t\\AppData\\Roaming\\npm\\grok.cmd', grokArgv],
      ['C:\\Users\\t\\AppData\\Roaming\\npm\\claude.cmd', claudeArgv],
      ['C:\\Users\\t\\AppData\\Roaming\\npm\\opencode.cmd', ocArgv],
    ]) {
      const wrapped = wrapWindowsBatchCommand(cmd, argv, 'win32', { SystemRoot: 'C:\\Windows' });
      assert.equal(wrapped.windowsVerbatimArguments, true);
    }

    // 3. Windows workspace path validation (Codex P1-01): drive & UNC paths pass absolute-path check
    for (const validWinPath of ['C:\\ws\\repo', '\\\\server\\share\\ws']) {
      assert.throws(
        () => assertSafeWorkspaceDir(validWinPath, undefined, 'win32'),
        (err) => err && /does not exist/i.test(err.message) && !/must be an absolute path/i.test(err.message),
        `win32 absolute path ${validWinPath} must pass absolute-path validation`,
      );
    }
    for (const invalidWinPath of ['relative\\ws', 'C:relative\\ws', '\\\\server', '\\\\?\\C:\\ws', 'C:\\ws\0bad']) {
      assert.throws(
        () => assertSafeWorkspaceDir(invalidWinPath, undefined, 'win32'),
        /must be an absolute path/i,
        `invalid win32 path ${invalidWinPath} must be rejected`,
      );
    }

    // 4. Role seat validation fallback & adapter-kind matching (Codex P2-01)
    const ctlRoot = join(tmpPolicy, 'ctl-seats');
    mkdirSync(ctlRoot, { recursive: true });
    for (const [host, expWorker, expReviewer] of [
      ['opencode', 'opencode-cli', 'opencode-cli-reviewer'],
      ['grokbuild', 'grok-cli', 'grok-cli-reviewer'],
    ]) {
      updateMachineReviewSeats(ctlRoot, {
        role_seats: {
          primary_host: host,
          seats: {
            coordinator: { label: 'Coordinator' },
            implementation: { label: 'Implementation' },
            repair: { label: 'Repair' },
            complex_repair: { label: 'Complex Repair' },
            internal_review: { label: 'Internal Review' },
          },
        },
      });
      const persisted = readRuntimeMachineSettings(ctlRoot);
      assert.equal(persisted.role_seats.primary_host, host);
      assert.equal(persisted.role_seats.seats.implementation.adapter_id, expWorker);
      assert.equal(persisted.role_seats.seats.repair.adapter_id, expWorker);
      assert.equal(persisted.role_seats.seats.internal_review.adapter_id, expReviewer);
    }
    // Swapping worker & reviewer adapters MUST be rejected
    assert.throws(
      () =>
        validateRoleSeatMatrix({
          primary_host: 'opencode',
          seats: {
            ...HOST_SEAT_PRESETS.opencode.role_seats.seats,
            implementation: { label: 'Impl', adapter_id: 'opencode-cli-reviewer', model_id: null, reasoning_effort: null, enabled: true },
          },
        }),
      /reviewer adapter/i,
    );
    assert.throws(
      () =>
        validateRoleSeatMatrix({
          primary_host: 'opencode',
          seats: {
            ...HOST_SEAT_PRESETS.opencode.role_seats.seats,
            internal_review: { label: 'Rev', adapter_id: 'opencode-cli', model_id: null, reasoning_effort: null, enabled: true },
          },
        }),
      /worker adapter/i,
    );

    // 5. Boundary-aware --help option matching (Codex P2-02)
    assert.equal(hasHelpOptionToken('  --mcp-config-info <x>', '--mcp-config'), false);
    assert.equal(hasHelpOptionToken('  --sandbox-info <x>', '--sandbox'), false);
    assert.equal(hasHelpOptionToken('  --model-info <x>', '--model'), false);
    assert.equal(hasHelpOptionToken('  --mcp-config <x>', '--mcp-config'), true);
    assert.equal(hasHelpOptionToken('  --model=foo', '--model'), true);

    if (process.platform === 'win32') return;

    // 5b. Probe rejects prefix-spoofed help flags on all 3 workers
    for (const [dialect, verOut, spoofHelp] of [
      [CLAUDE_WORKER_DIALECT, '2.1.358 (Claude Code)', '--output-format --permission-mode --strict-mcp-config --mcp-config-info --no-session-persistence --tools'],
      [GROK_WORKER_DIALECT, 'grok 1.0.67', '--permission-mode --sandbox-info --tools --disallowed-tools --allow --deny --no-plan --no-subagents --disable-web-search --output-format --prompt-file --cwd'],
      [OPENCODE_WORKER_DIALECT, 'opencode v2.6.7', '--format --model-info'],
    ]) {
      const spoofBin = join(tmpPolicy, `spoof-${dialect.id}`);
      writeFileSync(
        spoofBin,
        `#!/usr/bin/env node\nif (process.argv.includes('--help')) { console.log(${JSON.stringify(spoofHelp)}); process.exit(0); }\nconsole.log(${JSON.stringify(verOut)});\n`,
        { mode: 0o755 },
      );
      chmodSync(spoofBin, 0o755);
      const w = createCliWorkerAdapter({ dialect, executable: spoofBin, allowed_workspaces_root: tmpPolicy });
      const p = await w.inspectEnvironment();
      assert.equal(p.available, false, `${dialect.id} must reject prefix-spoofed help output`);
    }

    // 6. Streaming stdout audit & fail-closed truncation (Codex P1-02 + Claude P2-1) across ALL 3 workers
    const wsTrunc = join(tmpPolicy, 'ws-trunc');
    mkdirSync(wsTrunc, { recursive: true });
    for (const [dialect, verOut, helpOut, padEvt, toolEvt, errEvt] of [
      [
        CLAUDE_WORKER_DIALECT,
        '2.1.358 (Claude Code)',
        claudeFullHelp,
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'P'.repeat(256) }] } }),
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: {} }] } }),
        JSON.stringify({ type: 'result', is_error: true, result: 'late-claude-error' }),
      ],
      [
        GROK_WORKER_DIALECT,
        'grok 1.0.67',
        grokFullHelp,
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'P'.repeat(256) }] } }),
        JSON.stringify({ type: 'tool_use', name: 'read_file' }),
        JSON.stringify({ type: 'result', is_error: true, result: 'late-grok-error' }),
      ],
      [
        OPENCODE_WORKER_DIALECT,
        'opencode v2.6.7',
        '--format --model --standalone --archived --auto',
        JSON.stringify({ type: 'text', part: { type: 'text', text: 'P'.repeat(256) } }),
        JSON.stringify({ type: 'tool_use', part: { type: 'tool', tool: 'read' } }),
        JSON.stringify({ type: 'error', error: { message: 'late-opencode-error' } }),
      ],
    ]) {
      const truncBin = join(tmpPolicy, `trunc-${dialect.id}`);
      writeFileSync(
        truncBin,
        `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log(${JSON.stringify(helpOut)}); process.exit(0); }
if (args.includes('--version') || args[0] === 'version') { console.log(${JSON.stringify(verOut)}); process.exit(0); }
const pfIdx = args.indexOf('--prompt-file');
const prompt = pfIdx >= 0 ? fs.readFileSync(args[pfIdx + 1], 'utf8') : fs.readFileSync(0, 'utf8');
for (let i = 0; i < 20; i += 1) console.log(${JSON.stringify(padEvt)});
if (prompt.includes('TRAILING_TOOL')) {
  console.log(${JSON.stringify(toolEvt)});
} else {
  console.log(${JSON.stringify(errEvt)});
}
process.exit(0);
`,
        { mode: 0o755 },
      );
      chmodSync(truncBin, 0o755);
      const w = createCliWorkerAdapter({ dialect, executable: truncBin, allowed_workspaces_root: tmpPolicy });

      // Read-only trailing tool event past max_output_bytes MUST fail with BOTH readonly_tool_activity_observed & readonly_output_audit_incomplete!
      const roH = await w.launch({
        attempt_id: `att-ro-trunc-${dialect.id}`,
        run_id: 'run-t',
        project_id: 'proj-t',
        workspace_dir: wsTrunc,
        mode: 'readOnly',
        model: dialect.default_model,
        prompt: 'TRAILING_TOOL',
        timeout_seconds: 15,
        max_output_bytes: 1024,
      });
      const roRes = await roH.wait();
      assert.equal(roRes.status, 'failed', `${dialect.id} readOnly truncated tool must fail`);
      assert.equal(roRes.diagnostics.stdout_truncated, true);
      assert.ok(roRes.safety_violations.includes('readonly_tool_activity_observed'), `${dialect.id}: ${JSON.stringify(roRes)}`);
      assert.ok(roRes.safety_violations.includes('readonly_output_audit_incomplete'), `${dialect.id}: ${JSON.stringify(roRes)}`);

      // Workspace-write trailing is_error past max_output_bytes MUST fail & capture late error!
      const wwH = await w.launch({
        attempt_id: `att-ww-trunc-${dialect.id}`,
        run_id: 'run-t',
        project_id: 'proj-t',
        workspace_dir: wsTrunc,
        mode: 'workspaceWrite',
        model: dialect.default_model,
        prompt: 'TRAILING_ERROR',
        timeout_seconds: 15,
        max_output_bytes: 1024,
      });
      const wwRes = await wwH.wait();
      assert.equal(wwRes.status, 'failed', `${dialect.id} workspaceWrite truncated error must fail`);
      assert.equal(wwRes.diagnostics.stdout_truncated, true);
      assert.ok(String(wwRes.diagnostics.error_message || '').includes('late-'), `${dialect.id}: ${JSON.stringify(wwRes)}`);
    }

    // 7. Stdio-detached surviving grandchild cleanup on normal parent exit (Claude P3-1)
    const wsDetach = join(tmpPolicy, 'ws-detach');
    mkdirSync(wsDetach, { recursive: true });
    const detachBin = join(tmpPolicy, 'detach-oc');
    const detachPidFile = join(wsDetach, 'detached-gc.pid');
    writeFileSync(
      detachBin,
      `#!/usr/bin/env node
const cp = require('node:child_process');
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log('--format --model --standalone --archived --auto'); process.exit(0); }
if (args.includes('--version')) { console.log('opencode v2.6.7'); process.exit(0); }
const gc = cp.spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{}); setTimeout(()=>process.exit(0), 15000); setInterval(()=>{}, 1000);'], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(detachPidFile)}, String(gc.pid));
console.log(JSON.stringify({ type: 'text', part: { type: 'text', text: '{"done":true}' } }));
process.exit(0);
`,
      { mode: 0o755 },
    );
    chmodSync(detachBin, 0o755);
    const detachWorker = createCliWorkerAdapter({ dialect: OPENCODE_WORKER_DIALECT, executable: detachBin, allowed_workspaces_root: tmpPolicy });
    const detachHandle = await detachWorker.launch({
      attempt_id: 'att-detach-gc',
      run_id: 'run-d',
      project_id: 'proj-d',
      workspace_dir: wsDetach,
      mode: 'workspaceWrite',
      model: 'anthropic/claude-sonnet-4-6',
      prompt: 'spawn detached grandchild',
      timeout_seconds: 15,
    });
    const detachRes = await detachHandle.wait();
    assert.equal(existsSync(detachPidFile), true);
    const detachedGcPid = Number(readFileSync(detachPidFile, 'utf8').trim());
    assert.ok(Number.isSafeInteger(detachedGcPid) && detachedGcPid > 1);
    assert.equal(isPidAlive(detachedGcPid), false, `stdio-detached grandchild ${detachedGcPid} must be terminated before wait() resolves`);
    assert.equal(detachRes.diagnostics.lingering_process_group_drained, true, JSON.stringify(detachRes));
    assert.equal(detachRes.diagnostics.process_tree_terminated, true, JSON.stringify(detachRes));
    const postCancel = await detachHandle.cancel('after_drained');
    assert.equal(postCancel.process_tree_terminated, true);
  } finally {
    rmSync(tmpPolicy, { recursive: true, force: true });
  }
});

test('FIVE-HOST-WORKERS-03: R3 hardening — large-output workspaceWrite streaming preservation, mandatory Claude isolation flags, OpenCode v1 .env deny, external reviewer pool kind check, C0/DEL path rejection, reviewer help-token boundaries, and cancel() awaiting in-flight PGID drain', { timeout: 30000 }, async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-r3-hardening-')));
  try {
    // 1. OpenCode v1 workspaceWrite explicitly denies .env / .env.* reads (Codex R2 P2-01)
    const ocV1Env = OPENCODE_WORKER_DIALECT.build_env({
      base_env: {},
      mode: 'workspaceWrite',
      overlay_config_path: null,
      scratch_dir: tmp,
      observed_version_line: 'opencode v1.19.5',
      help_output: '--format --model',
    });
    const ocV1Perm = JSON.parse(ocV1Env.OPENCODE_PERMISSION ?? '{}');
    const ocV1Cfg = JSON.parse(ocV1Env.OPENCODE_CONFIG_CONTENT ?? '{}');
    for (const map of [ocV1Perm, ocV1Cfg.permission]) {
      assert.equal(typeof map.read, 'object', 'OpenCode v1 read permission must be a pattern map');
      assert.equal(map.read['*'], 'allow');
      assert.equal(map.read['*.env'], 'deny');
      assert.equal(map.read['*.env.*'], 'deny');
      assert.equal(map.read['**/.env'], 'deny');
      assert.equal(map.read['**/.env.*'], 'deny');
    }

    // 2. External reviewer pool rejects worker adapters (Codex R2 P2-02)
    for (const workerId of ['opencode-cli', 'grok-cli', 'claude-cli', 'codex-cli', 'agy-cli']) {
      assert.throws(
        () => validateExternalReviewerPool([{ label: 'Worker Misrouted', adapter_id: workerId, enabled: true }]),
        /worker adapter/i,
        `external_reviewer_pool must reject worker adapter ${workerId}`,
      );
    }
    const ctlR3 = join(tmp, 'ctl-r3');
    mkdirSync(ctlR3, { recursive: true });
    assert.throws(
      () => updateMachineReviewSeats(ctlR3, { external_reviewer_pool: [{ label: 'Worker Misrouted', adapter_id: 'opencode-cli', enabled: true }] }),
      /worker adapter/i,
    );
    const validPool = validateExternalReviewerPool([
      { label: 'OpenCode Reviewer', adapter_id: 'opencode-cli-reviewer', enabled: true },
      { label: 'Grok Reviewer', adapter_id: 'grok-cli-reviewer', enabled: true },
      { label: 'Third-Party Reviewer', adapter_id: 'custom-third-party-reviewer', enabled: true },
    ]);
    assert.equal(validPool.length, 3);

    // 3. assertSafeWorkspaceDir rejects all C0 and DEL control characters (Codex R2 P3-01)
    for (const [plat, badPath] of [
      ['win32', 'C:\\ws\\a\tb'],
      ['win32', 'C:\\ws\\a\x01b'],
      ['win32', 'C:\\ws\\a\x1bb'],
      ['win32', 'C:\\ws\\a\x1fb'],
      ['win32', 'C:\\ws\\a\x7fb'],
      ['linux', '/tmp/a\tb'],
      ['linux', '/tmp/a\x1bb'],
      ['linux', '/tmp/a\x7fb'],
    ]) {
      assert.throws(
        () => assertSafeWorkspaceDir(badPath, undefined, plat),
        /must be an absolute path/i,
        `${plat} control-char path ${JSON.stringify(badPath)} must be rejected immediately`,
      );
    }

    // 4. Reviewer dialects use boundary-aware --help option matching (Codex R2 P3-02)
    const spoofOcHelp = '--format --model --standalone-info --archived-info --variant-info provider/model#variant-extra';
    const spoofOcEnv = OPENCODE_REVIEWER_DIALECT.build_env({
      base_env: {},
      overlay_config_path: null,
      scratch_dir: tmp,
      observed_version_line: null,
      help_output: spoofOcHelp,
    });
    assert.equal(spoofOcEnv.OPENCODE_PURE, '1', 'spoofed --standalone-info must not select v2 config');
    const spoofOcArgv = OPENCODE_REVIEWER_DIALECT.build_argv(
      {
        review_id: 'rev-1',
        run_id: 'run-1',
        milestone_id: 'm1',
        model: 'anthropic/claude-sonnet-4-6',
        reasoning_effort: 'high',
        prompt: 'review',
      },
      {
        session_id: 's1',
        default_model: 'anthropic/claude-sonnet-4-6',
        help_output: spoofOcHelp,
        prompt_file_path: null,
      },
    );
    assert.equal(spoofOcArgv.includes('--standalone'), false);
    assert.equal(spoofOcArgv.includes('--archived'), false);
    assert.equal(spoofOcArgv.includes('--variant'), false);
    assert.equal(spoofOcArgv[spoofOcArgv.indexOf('--model') + 1], 'anthropic/claude-sonnet-4-6');

    const spoofClaudeRevArgv = CLAUDE_REVIEWER_DIALECT.build_argv(
      { review_id: 'rev-c', run_id: 'run-1', milestone_id: 'm1', model: 'claude-sonnet-5-5', prompt: 'review' },
      { session_id: 's2', default_model: 'claude-sonnet-5-5', help_output: '--max-turns-info --effort-info', prompt_file_path: null },
    );
    assert.equal(spoofClaudeRevArgv.includes('--max-turns'), false);

    const spoofGrokRevArgv = GROK_REVIEWER_DIALECT.build_argv(
      { review_id: 'rev-g', run_id: 'run-1', milestone_id: 'm1', model: 'grok-4.7', prompt: 'review' },
      {
        session_id: 's3',
        default_model: 'grok-4.7',
        help_output: '--no-auto-update-info --tools --disallowed-tools --deny --output-format --prompt-file',
        prompt_file_path: join(tmp, 'rev-prompt.txt'),
      },
    );
    assert.equal(spoofGrokRevArgv.includes('--no-auto-update'), false);

    // 5. Claude worker mandates --safe-mode, --restricted, --permission-prompts, --tools (Codex R2 P1-01)
    const claudeFullTokens = [
      '--output-format',
      '--permission-mode',
      '--strict-mcp-config',
      '--mcp-config',
      '--no-session-persistence',
      '--tools',
      '--safe-mode',
      '--restricted',
      '--permission-prompts',
      '--disallowedTools',
      '--effort',
    ];
    for (const dropFlag of ['--safe-mode', '--restricted', '--permission-prompts', '--tools']) {
      const partialHelp = claudeFullTokens.filter((t) => t !== dropFlag).join(' ') + ` ${dropFlag}-info`;
      assert.throws(
        () =>
          CLAUDE_WORKER_DIALECT.build_argv(
            {
              attempt_id: 'a-drop',
              run_id: 'r-drop',
              project_id: 'p-drop',
              workspace_dir: tmp,
              mode: 'workspaceWrite',
              model: 'claude-sonnet-5-5',
              prompt: 'edit',
              timeout_seconds: 15,
            },
            {
              safe_workspace: tmp,
              session_id: '11111111-1111-4111-8111-111111111111',
              default_model: 'claude-sonnet-5-5',
              help_output: partialHelp,
              observed_version_line: '2.1.358 (Claude Code)',
              prompt_file_path: null,
            },
          ),
        /UNSUPPORTED_CAPABILITY|does not advertise/i,
        `Claude build_argv must fail closed when ${dropFlag} is missing`,
      );
    }

    if (process.platform === 'win32') return;

    // 5b. Probe + launch also reject Claude CLI missing --restricted or --safe-mode or --permission-prompts
    const wsR3 = join(tmp, 'ws-r3');
    mkdirSync(wsR3, { recursive: true });
    await Promise.all(
      ['--safe-mode', '--restricted', '--permission-prompts'].map(async (dropFlag) => {
        const partialHelp = claudeFullTokens.filter((t) => t !== dropFlag).join(' ');
        const partialBin = join(tmp, `claude-no-${dropFlag.slice(2)}`);
        writeFileSync(
          partialBin,
          `#!/usr/bin/env node\nif (process.argv.includes('--help')) { console.log(${JSON.stringify(partialHelp)}); process.exit(0); }\nconsole.log('2.1.358 (Claude Code)');\n`,
          { mode: 0o755 },
        );
        chmodSync(partialBin, 0o755);
        const w = createCliWorkerAdapter({ dialect: CLAUDE_WORKER_DIALECT, executable: partialBin, allowed_workspaces_root: tmp });
        const p = await w.inspectEnvironment();
        assert.equal(p.available, false, `Claude probe must fail when ${dropFlag} is missing`);
        assert.equal(p.capabilities['execution.isolated_workspace_write'], 'unsupported');
        await assert.rejects(
          () =>
            w.launch({
              attempt_id: `att-no-${dropFlag}`,
              run_id: 'r3',
              project_id: 'p3',
              workspace_dir: wsR3,
              mode: 'workspaceWrite',
              model: 'claude-sonnet-5-5',
              prompt: 'noop',
              timeout_seconds: 15,
            }),
          /UNSUPPORTED_CAPABILITY|Missing required flags/i,
        );
      }),
    );

    // 6. Claude R2 P1: Large-output workspaceWrite streaming preserves result & usage across:
    //    (a) single >1.5 MiB JSONL line (1.4 MB PNG read),
    //    (b) multi-event stdout exceeding max_output_bytes across all 3 dialects,
    //    (c) readOnly truncation STILL fails closed (even with 0 tool events),
    //    (d) single >32 MiB JSONL line fails closed with explicit error_message.
    const claudeFullHelp = claudeFullTokens.join(' ');
    const grokFullHelp = '--permission-mode --sandbox --tools --disallowed-tools --allow --deny --no-plan --no-subagents --disable-web-search --output-format --prompt-file --cwd --reasoning-effort --verbatim --session-id --no-auto-update';
    const ocFullHelp = '--format --model --standalone --archived --auto';

    // 6a. Single 1.8 MiB JSONL line (simulating reading a 1.4 MB PNG) in Claude workspaceWrite
    const claudeBigLineBin = join(tmp, 'claude-bigline');
    writeFileSync(
      claudeBigLineBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log(${JSON.stringify(claudeFullHelp)}); process.exit(0); }
if (args.includes('--version')) { console.log('2.1.358 (Claude Code)'); process.exit(0); }
const prompt = fs.readFileSync(0, 'utf8');
if (prompt.includes('OVER_32MIB')) {
  process.stdout.write(JSON.stringify({ type: 'user', message: { role: 'user', content: 'Z'.repeat(33 * 1024 * 1024) } }) + '\\n');
  process.stdout.end(JSON.stringify({ type: 'result', session_id: 'ses-over', result: '{"done":"over"}', usage: { input_tokens: 10, output_tokens: 5 } }) + '\\n');
} else {
  process.stdout.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: [{ type: 'image', source: { type: 'base64', data: 'A'.repeat(1900000) } }] }] } }) + '\\n');
  fs.writeFileSync(path.join(process.cwd(), 'after-png.txt'), 'png-ok\\n');
  process.stdout.end(JSON.stringify({ type: 'result', session_id: 'ses-png-1', result: '{"done":"png"}', usage: { input_tokens: 500, output_tokens: 40, cache_read_input_tokens: 100 } }) + '\\n');
}
`,
      { mode: 0o755 },
    );
    chmodSync(claudeBigLineBin, 0o755);
    const claudeBigWorker = createCliWorkerAdapter({ dialect: CLAUDE_WORKER_DIALECT, executable: claudeBigLineBin, allowed_workspaces_root: tmp });
    const pngHandle = await claudeBigWorker.launch({
      attempt_id: 'att-png',
      run_id: 'r3',
      project_id: 'p3',
      workspace_dir: wsR3,
      mode: 'workspaceWrite',
      model: 'claude-sonnet-5-5',
      prompt: 'READ_1_4MB_PNG',
      timeout_seconds: 15,
    });
    const pngRes = await pngHandle.wait();
    assert.equal(pngRes.status, 'completed', JSON.stringify(pngRes));
    assert.equal(pngRes.diagnostics.stdout_truncated, false);
    assert.equal(pngRes.diagnostics.stream_audit_incomplete, false);
    assert.equal(pngRes.structured_output?.done, 'png');
    assert.equal(pngRes.usage?.input_tokens, 600);
    assert.equal(pngRes.usage?.output_tokens, 40);
    assert.equal(pngRes.usage?.cached_input_tokens, 100);
    assert.equal(pngRes.native_session_id, 'ses-png-1');
    assert.equal(readFileSync(join(wsR3, 'after-png.txt'), 'utf8'), 'png-ok\n');

    // 6d. Single >32 MiB JSONL line MUST fail closed with explicit error_message
    const over32Handle = await claudeBigWorker.launch({
      attempt_id: 'att-over32',
      run_id: 'r3',
      project_id: 'p3',
      workspace_dir: wsR3,
      mode: 'workspaceWrite',
      model: 'claude-sonnet-5-5',
      prompt: 'OVER_32MIB',
      timeout_seconds: 30,
    });
    const over32Res = await over32Handle.wait();
    assert.equal(over32Res.status, 'failed', JSON.stringify(over32Res));
    assert.equal(over32Res.diagnostics.stream_audit_incomplete, true);
    assert.equal(over32Res.diagnostics.truncation_fail_closed, true);
    assert.ok(String(over32Res.diagnostics.error_message || '').includes('32 MiB'), JSON.stringify(over32Res));

    // 6b & 6c. Multi-event stdout > max_output_bytes succeeds in workspaceWrite (preserving terminal result & usage)
    //          AND still fails closed in readOnly (even with 0 tool events) across ALL 3 worker dialects!
    await Promise.all(
      [
        [
          CLAUDE_WORKER_DIALECT,
          '2.1.358 (Claude Code)',
          claudeFullHelp,
          JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'F'.repeat(256) }] } }),
          [JSON.stringify({ type: 'result', session_id: 'ses-large-claude', result: '{"done":"claude"}', usage: { input_tokens: 400, output_tokens: 55, cache_read_input_tokens: 50 } })],
        ],
        [
          GROK_WORKER_DIALECT,
          'grok 1.0.67',
          grokFullHelp,
          JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'F'.repeat(256) }] } }),
          [JSON.stringify({ type: 'result', session_id: 'ses-large-grok', result: '{"done":"grok"}', usage: { input_tokens: 450, output_tokens: 60, cached_input_tokens: 30 } })],
        ],
        [
          OPENCODE_WORKER_DIALECT,
          'opencode v2.6.7',
          ocFullHelp,
          JSON.stringify({ type: 'text', sessionID: 'ses-large-opencode', part: { type: 'text', text: 'F'.repeat(256) } }),
          [
            JSON.stringify({ type: 'text', sessionID: 'ses-large-opencode', part: { type: 'text', messageID: 'msg-end', text: '\n{"done":"opencode"}' } }),
            JSON.stringify({ type: 'step_finish', sessionID: 'ses-large-opencode', part: { type: 'step-finish', messageID: 'msg-end', reason: 'stop', tokens: { input: 300, output: 45, cache: { read: 25, write: 0 } } } }),
          ],
        ],
      ].map(async ([dialect, verOut, helpOut, padLine, endLines]) => {
        const wsDial = join(tmp, `ws-large-${dialect.id}`);
        mkdirSync(wsDial, { recursive: true });
        const largeBin = join(tmp, `large-${dialect.id}`);
        writeFileSync(
          largeBin,
          `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log(${JSON.stringify(helpOut)}); process.exit(0); }
if (args.includes('--version') || args[0] === 'version') { console.log(${JSON.stringify(verOut)}); process.exit(0); }
for (let i = 0; i < 40; i += 1) console.log(${JSON.stringify(padLine)});
for (const line of ${JSON.stringify(endLines)}) console.log(line);
`,
          { mode: 0o755 },
        );
        chmodSync(largeBin, 0o755);
        const w = createCliWorkerAdapter({ dialect, executable: largeBin, allowed_workspaces_root: tmp });

        const [wwRes, roRes] = await Promise.all([
          (await w.launch({
            attempt_id: `att-large-ww-${dialect.id}`,
            run_id: 'r3',
            project_id: 'p3',
            workspace_dir: wsDial,
            mode: 'workspaceWrite',
            model: dialect.default_model,
            prompt: 'LARGE_WRITE',
            timeout_seconds: 15,
            max_output_bytes: 2048,
          })).wait(),
          (await w.launch({
            attempt_id: `att-large-ro-${dialect.id}`,
            run_id: 'r3',
            project_id: 'p3',
            workspace_dir: wsDial,
            mode: 'readOnly',
            model: dialect.default_model,
            prompt: 'LARGE_READONLY',
            timeout_seconds: 15,
            max_output_bytes: 2048,
          })).wait(),
        ]);
        assert.equal(wwRes.status, 'completed', `${dialect.id} large workspaceWrite must succeed: ${JSON.stringify(wwRes)}`);
        assert.equal(wwRes.diagnostics.stdout_truncated, true);
        assert.equal(wwRes.diagnostics.stream_audit_incomplete, false);
        assert.equal(wwRes.diagnostics.truncation_fail_closed, undefined);
        assert.equal(wwRes.structured_output?.done, dialect.id, `${dialect.id} terminal structured_output must survive truncation`);
        assert.ok((wwRes.usage?.input_tokens ?? 0) > 0, `${dialect.id} terminal usage must survive truncation: ${JSON.stringify(wwRes.usage)}`);
        assert.ok((wwRes.usage?.output_tokens ?? 0) > 0);
        assert.equal(wwRes.native_session_id, `ses-large-${dialect.id}`);

        assert.equal(roRes.status, 'failed', `${dialect.id} truncated readOnly must remain fail-closed`);
        assert.ok(roRes.safety_violations.includes('readonly_output_audit_incomplete'), JSON.stringify(roRes));
        assert.equal(roRes.diagnostics.truncation_fail_closed, true);
      }),
    );

    // 7. Claude R2 P3-c: cancel() invoked while finalize()'s lingering PGID drain is in flight MUST wait until grandchild is dead
    const wsDrain = join(tmp, 'ws-drain');
    mkdirSync(wsDrain, { recursive: true });
    const drainBin = join(tmp, 'drain-race-oc');
    const raceGcPidFile = join(wsDrain, 'race-gc.pid');
    writeFileSync(
      drainBin,
      `#!/usr/bin/env node
const cp = require('node:child_process');
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log('--format --model --standalone --archived --auto'); process.exit(0); }
if (args.includes('--version')) { console.log('opencode v2.6.7'); process.exit(0); }
const gc = cp.spawn(process.execPath, ['-e', 'const fs=require("node:fs"); process.on("SIGTERM",()=>{}); fs.writeFileSync(' + JSON.stringify(${JSON.stringify(raceGcPidFile)}) + ', String(process.pid)); setTimeout(()=>process.exit(0), 15000); setInterval(()=>{}, 1000);'], { stdio: 'ignore' });
const deadline = Date.now() + 3000;
while (!fs.existsSync(${JSON.stringify(raceGcPidFile)}) && Date.now() < deadline) {}
console.log(JSON.stringify({ type: 'text', part: { type: 'text', text: '{"done":true}' } }));
process.exit(0);
`,
      { mode: 0o755 },
    );
    chmodSync(drainBin, 0o755);
    const raceWorker = createCliWorkerAdapter({ dialect: OPENCODE_WORKER_DIALECT, executable: drainBin, allowed_workspaces_root: tmp });
    const raceHandle = await raceWorker.launch({
      attempt_id: 'att-drain-race',
      run_id: 'r3',
      project_id: 'p3',
      workspace_dir: wsDrain,
      mode: 'workspaceWrite',
      model: 'anthropic/claude-sonnet-4-6',
      prompt: 'drain race',
      timeout_seconds: 15,
    });
    for (let i = 0; i < 80 && !existsSync(raceGcPidFile); i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(existsSync(raceGcPidFile), true, 'race grandchild pid file must exist');
    const raceGcPid = Number(readFileSync(raceGcPidFile, 'utf8').trim());
    assert.ok(Number.isSafeInteger(raceGcPid) && raceGcPid > 1);
    // Wait until parent has definitely exited and entered finalize()'s 1.2s PGID drain while SIGTERM-ignoring grandchild is still alive
    for (let i = 0; i < 80 && raceHandle.pid && isPidAlive(raceHandle.pid); i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(isPidAlive(raceGcPid), true, 'grandchild must still be alive during in-flight drain before cancel()');
    const raceCancel = await raceHandle.cancel('during_in_flight_drain');
    assert.equal(raceCancel.acknowledged, true);
    assert.equal(raceCancel.process_tree_terminated, true);
    assert.equal(isPidAlive(raceGcPid), false, `cancel() must not resolve before in-flight drain kills grandchild ${raceGcPid}`);
    const raceWait = await raceHandle.wait();
    assert.equal(raceWait.diagnostics.process_tree_terminated, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('FIVE-HOST-WORKERS-04: R4 Codex P1-01 & Claude P3-1 — terminal structured JSON >512 KiB (600 KB & 1.5 MB) preserves structured_output & usage with output_text_truncated diagnostic, and >4 MiB split JSON fails closed', { timeout: 30000 }, async () => {
  if (process.platform === 'win32') return;
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-r4-p1-01-')));
  try {
    const claudeHelp = '--output-format --permission-mode --strict-mcp-config --mcp-config --no-session-persistence --tools --safe-mode --restricted --permission-prompts --disallowedTools --effort';
    const grokHelp = '--permission-mode --sandbox --tools --disallowed-tools --allow --deny --no-plan --no-subagents --disable-web-search --output-format --prompt-file --cwd --reasoning-effort --verbatim --session-id --no-auto-update';
    const ocHelp = '--format --model --standalone --archived --auto';

    // Verify 600,020 B and 1,500,020 B complete terminal JSON across all 3 workers
    await Promise.all(
      [
        [CLAUDE_WORKER_DIALECT, '2.1.358 (Claude Code)', claudeHelp, 'stream'],
        [GROK_WORKER_DIALECT, 'grok 1.0.67', grokHelp, 'stream'],
        [OPENCODE_WORKER_DIALECT, 'opencode v2.6.7', ocHelp, 'opencode'],
      ].map(async ([dialect, verOut, helpOut, kind]) => {
        const ws = join(tmp, `ws-${dialect.id}`);
        mkdirSync(ws, { recursive: true });
        const bin = join(tmp, `bigjson-${dialect.id}`);
        writeFileSync(
          bin,
          `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log(${JSON.stringify(helpOut)}); process.exit(0); }
if (args.includes('--version') || args[0] === 'version') { console.log(${JSON.stringify(verOut)}); process.exit(0); }
const pfIdx = args.indexOf('--prompt-file');
const prompt = pfIdx >= 0 ? fs.readFileSync(args[pfIdx + 1], 'utf8') : fs.readFileSync(0, 'utf8');
const targetBytes = prompt.includes('SIZE_1500K') ? 1500020 : 600020;
const prefix = '{"ok":true,"tag":"' + ${JSON.stringify(dialect.id)} + '","pad":"';
const suffix = '"}';
const jsonText = prefix + 'X'.repeat(targetBytes - prefix.length - suffix.length) + suffix;
if (${JSON.stringify(kind)} === 'stream') {
  process.stdout.end(JSON.stringify({
    type: 'result',
    session_id: 'ses-bigjson-' + ${JSON.stringify(dialect.id)},
    result: jsonText,
    usage: { input_tokens: 120, output_tokens: 45 },
  }) + '\\n');
} else {
  // Split across multiple text chunks to exercise multi-chunk structured_output assembly too
  const chunkSize = 100000;
  for (let off = 0; off < jsonText.length; off += chunkSize) {
    process.stdout.write(JSON.stringify({
      type: 'text',
      sessionID: 'ses-bigjson-opencode',
      part: { type: 'text', messageID: 'msg-big', text: jsonText.slice(off, off + chunkSize) },
    }) + '\\n');
  }
  process.stdout.end(JSON.stringify({
    type: 'step_finish',
    sessionID: 'ses-bigjson-opencode',
    part: { type: 'step-finish', messageID: 'msg-big', reason: 'stop', tokens: { input: 120, output: 45, cache: { read: 0, write: 0 } } },
  }) + '\\n');
}
`,
          { mode: 0o755 },
        );
        chmodSync(bin, 0o755);
        const w = createCliWorkerAdapter({ dialect, executable: bin, allowed_workspaces_root: tmp });

        for (const [label, expectedLen] of [['SIZE_600K', 600020], ['SIZE_1500K', 1500020]]) {
          const h = await w.launch({
            attempt_id: `att-${dialect.id}-${label}`,
            run_id: 'r4',
            project_id: 'p4',
            workspace_dir: ws,
            mode: 'workspaceWrite',
            model: dialect.default_model,
            prompt: label,
            timeout_seconds: 15,
          });
          const res = await h.wait();
          assert.equal(res.status, 'completed', `${dialect.id} ${label}: ${JSON.stringify(res)}`);
          assert.equal(res.structured_output?.ok, true, `${dialect.id} ${label} structured_output lost`);
          assert.equal(res.structured_output?.tag, dialect.id);
          assert.equal(
            String(res.structured_output?.pad ?? '').length,
            expectedLen - `{"ok":true,"tag":"${dialect.id}","pad":""}`.length,
          );
          assert.equal(res.usage?.input_tokens, 120);
          assert.equal(res.usage?.output_tokens, 45);
          assert.equal(res.diagnostics.output_text_truncated, true, `${dialect.id} ${label} must flag output_text_truncated`);
          assert.ok(Buffer.byteLength(res.output_text, 'utf8') <= 512 * 1024);
        }
      }),
    );

    // Split multi-chunk JSON > 4 MiB whose opening `{` is evicted MUST fail closed instead of silently succeeding
    const wsOver4 = join(tmp, 'ws-over4');
    mkdirSync(wsOver4, { recursive: true });
    const over4Bin = join(tmp, 'over4-opencode');
    writeFileSync(
      over4Bin,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log(${JSON.stringify(ocHelp)}); process.exit(0); }
if (args.includes('--version')) { console.log('opencode v2.6.7'); process.exit(0); }
const chunk = 'Y'.repeat(256 * 1024);
process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'ses-over4', part: { type: 'text', text: '{"huge":"' } }) + '\\n');
for (let i = 0; i < 18; i += 1) {
  process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'ses-over4', part: { type: 'text', text: chunk } }) + '\\n');
}
process.stdout.end(JSON.stringify({ type: 'text', sessionID: 'ses-over4', part: { type: 'text', text: '"}' } }) + '\\n');
`,
      { mode: 0o755 },
    );
    chmodSync(over4Bin, 0o755);
    const over4W = createCliWorkerAdapter({ dialect: OPENCODE_WORKER_DIALECT, executable: over4Bin, allowed_workspaces_root: tmp });
    const over4Res = await (await over4W.launch({
      attempt_id: 'att-over4',
      run_id: 'r4',
      project_id: 'p4',
      workspace_dir: wsOver4,
      mode: 'workspaceWrite',
      model: 'anthropic/claude-sonnet-4-6',
      prompt: 'over4',
      timeout_seconds: 15,
    })).wait();
    assert.equal(over4Res.status, 'failed', JSON.stringify(over4Res));
    assert.equal(over4Res.diagnostics.structured_output_truncated, true);
    assert.ok(String(over4Res.diagnostics.error_message || '').includes('4 MiB'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('FIVE-HOST-WORKERS-05: R4 Codex P1-02 & Claude P3-2 — UTF-8 byte-exact 512 KiB cache, 32 MiB line cap (ASCII/Chinese/emoji/mixed), valid char boundaries, and O(1) chunk eviction', { timeout: 30000 }, async () => {
  const EXPECTED_RETAINED_STREAM_TEXT_BYTES = 512 * 1024;
  // 1. Direct UTF-8 byte-exact 512 KiB display cache checks (ASCII, Chinese 3B, Emoji 4B, mixed, exact boundary)
  for (const [label, makeParser, makeLine, batchFn] of [
    [
      'claude-stream',
      () => createStreamJsonWorkerParser('anthropic_distinct'),
      (txt) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: txt }] } }),
      (raw) => parseStreamJsonWorkerOutput(raw, 'anthropic_distinct'),
    ],
    [
      'grok-stream',
      () => createStreamJsonWorkerParser('inclusive_input'),
      (txt) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: txt }] } }),
      (raw) => parseStreamJsonWorkerOutput(raw, 'inclusive_input'),
    ],
    [
      'opencode-stream',
      () => createOpenCodeWorkerStreamParser(),
      (txt) => JSON.stringify({ type: 'text', part: { type: 'text', text: txt } }),
      (raw) => parseOpenCodeWorkerJsonOutput(raw),
    ],
  ]) {
    // 1a. Over-budget Chinese (200k * 3B = 600,000 B > 524,288 B), Emoji (150k * 4B = 600,000 B), and mixed
    for (const [kind, sample] of [
      ['ascii', 'A'.repeat(600000)],
      ['chinese', '中'.repeat(200000)],
      ['emoji', '😀'.repeat(150000)],
      ['mixed', 'A' + '中😀'.repeat(85000)],
    ]) {
      const p = makeParser();
      const line = makeLine(sample);
      p.feedLine(line);
      const out = p.finalize('');
      const bytes = Buffer.byteLength(out.output_text, 'utf8');
      assert.ok(bytes <= EXPECTED_RETAINED_STREAM_TEXT_BYTES, `${label}/${kind}: ${bytes} > 524288`);
      assert.ok(bytes >= EXPECTED_RETAINED_STREAM_TEXT_BYTES - 8, `${label}/${kind}: retained ${bytes} too small`);
      assert.equal(out.output_text_truncated, true, `${label}/${kind} must set output_text_truncated`);
      assert.equal(out.output_text.includes('\uFFFD'), false, `${label}/${kind} must not split multi-byte UTF-8`);
      // Stream vs batch parity
      const batchOut = batchFn(line);
      assert.equal(batchOut.output_text, out.output_text);
      assert.equal(batchOut.output_text_truncated, out.output_text_truncated);
    }

    // 1b. Exact boundary: 524,286 B of Chinese (174,762 chars) is NOT truncated; +1 char (524,289 B) IS truncated
    const exactP = makeParser();
    exactP.feedLine(makeLine('中'.repeat(174762)));
    const exactOut = exactP.finalize('');
    assert.equal(Buffer.byteLength(exactOut.output_text, 'utf8'), 524286);
    assert.equal(exactOut.output_text_truncated, false);

    const plusOneP = makeParser();
    plusOneP.feedLine(makeLine('中'.repeat(174763)));
    const plusOneOut = plusOneP.finalize('');
    assert.equal(Buffer.byteLength(plusOneOut.output_text, 'utf8'), 524286);
    assert.equal(plusOneOut.output_text_truncated, true);
  }

  // 2. O(1) deque performance guard (Claude P3-2 & Codex R4 P3-01 / R5 P3-01):
  //    200,000 mixed UTF-8 chunks (30 UTF-8 bytes each = 6,000,000 bytes / 6 MB > 512 KiB)
  //    MUST actually trigger continuous cache eviction and still complete rapidly in linear time.
  const t0 = Date.now();
  const perfParser = createOpenCodeWorkerStreamParser();
  const perfChunk = 'chunk-中😀-0123456789abcdef';
  assert.equal(Buffer.byteLength(perfChunk, 'utf8'), 30);
  const tinyLine = JSON.stringify({ type: 'text', part: { type: 'text', text: perfChunk } });
  for (let i = 0; i < 200000; i += 1) {
    perfParser.feedLine(tinyLine);
  }
  const perfOut = perfParser.finalize('');
  const perfElapsedMs = Date.now() - t0;
  assert.equal(perfOut.output_text_truncated, true, '200k performance test must actually trigger eviction');
  assert.ok(Buffer.byteLength(perfOut.output_text, 'utf8') <= EXPECTED_RETAINED_STREAM_TEXT_BYTES);
  assert.equal(perfOut.output_text.includes('\uFFFD'), false);
  assert.ok(perfElapsedMs < 5000, `O(1) chunk eviction regressed: 200k chunks took ${perfElapsedMs}ms`);

  if (process.platform === 'win32') return;

  // 3. Raw UTF-8 32 MiB single-line audit cap across ALL 3 workers (Chinese 33 MiB & Emoji 33 MiB MUST fail; 32 MiB exact passes)
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-r4-p1-02-')));
  try {
    const claudeHelp = '--output-format --permission-mode --strict-mcp-config --mcp-config --no-session-persistence --tools --safe-mode --restricted --permission-prompts --disallowedTools --effort';
    const grokHelp = '--permission-mode --sandbox --tools --disallowed-tools --allow --deny --no-plan --no-subagents --disable-web-search --output-format --prompt-file --cwd --reasoning-effort --verbatim --session-id --no-auto-update';
    const ocHelp = '--format --model --standalone --archived --auto';

    await Promise.all(
      [
        [CLAUDE_WORKER_DIALECT, '2.1.358 (Claude Code)', claudeHelp, 'stream'],
        [GROK_WORKER_DIALECT, 'grok 1.0.67', grokHelp, 'stream'],
        [OPENCODE_WORKER_DIALECT, 'opencode v2.6.7', ocHelp, 'opencode'],
      ].map(async ([dialect, verOut, helpOut, kind]) => {
        const ws = join(tmp, `ws-mb-${dialect.id}`);
        mkdirSync(ws, { recursive: true });
        const bin = join(tmp, `utf8cap-${dialect.id}`);
        writeFileSync(
          bin,
          `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log(${JSON.stringify(helpOut)}); process.exit(0); }
if (args.includes('--version') || args[0] === 'version') { console.log(${JSON.stringify(verOut)}); process.exit(0); }
const pfIdx = args.indexOf('--prompt-file');
const prompt = pfIdx >= 0 ? fs.readFileSync(args[pfIdx + 1], 'utf8') : fs.readFileSync(0, 'utf8');
let payload;
if (prompt.includes('ZH_33M')) {
  payload = '中'.repeat(11534336); // 34,603,008 UTF-8 bytes = 33 MiB (only ~11.5M UTF-16 chars)
} else if (prompt.includes('EMOJI_33M')) {
  payload = '😀'.repeat(8650752); // 34,603,008 UTF-8 bytes = 33 MiB (~17.3M UTF-16 code units)
} else {
  // Exact 32 MiB - 1024 B Chinese line (well within 32 MiB UTF-8 byte cap, ~11.1M chars)
  payload = '中'.repeat(11184000); // 33,552,000 UTF-8 bytes < 33,554,432
}
if (${JSON.stringify(kind)} === 'stream') {
  process.stdout.write(JSON.stringify({ type: 'user', message: { role: 'user', content: payload } }) + '\\n');
  process.stdout.end(JSON.stringify({ type: 'result', session_id: 'ses-u', result: '{"done":"utf8"}', usage: { input_tokens: 10, output_tokens: 5 } }) + '\\n');
} else {
  process.stdout.write(JSON.stringify({ type: 'tool_use', sessionID: 'ses-u', part: { type: 'tool', tool: 'read', output: payload } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'ses-u', part: { type: 'text', text: '{"done":"utf8"}' } }) + '\\n');
  process.stdout.end(JSON.stringify({ type: 'step_finish', sessionID: 'ses-u', part: { type: 'step-finish', reason: 'stop', tokens: { input: 10, output: 5, cache: { read: 0, write: 0 } } } }) + '\\n');
}
`,
          { mode: 0o755 },
        );
        chmodSync(bin, 0o755);
        const w = createCliWorkerAdapter({ dialect, executable: bin, allowed_workspaces_root: tmp });

        for (const tag of ['ZH_33M', 'EMOJI_33M']) {
          const r = await (await w.launch({
            attempt_id: `att-${dialect.id}-${tag}`,
            run_id: 'r4',
            project_id: 'p4',
            workspace_dir: ws,
            mode: 'workspaceWrite',
            model: dialect.default_model,
            prompt: tag,
            timeout_seconds: 30,
          })).wait();
          assert.equal(r.status, 'failed', `${dialect.id} ${tag} must fail closed on 32 MiB UTF-8 byte cap`);
          assert.equal(r.diagnostics.stream_audit_incomplete, true);
          assert.ok(String(r.diagnostics.error_message || '').includes('32 MiB'));
        }

        const okRes = await (await w.launch({
          attempt_id: `att-${dialect.id}-ZH_UNDER32M`,
          run_id: 'r4',
          project_id: 'p4',
          workspace_dir: ws,
          mode: 'workspaceWrite',
          model: dialect.default_model,
          prompt: 'ZH_UNDER32M',
          timeout_seconds: 30,
        })).wait();
        assert.equal(okRes.status, 'completed', `${dialect.id} <32 MiB Chinese line must succeed: ${JSON.stringify(okRes)}`);
        assert.equal(okRes.diagnostics.stream_audit_incomplete, false);
        assert.equal(okRes.structured_output?.done, 'utf8');
      }),
    );

    // 4. Multi-byte UTF-8 characters split mid-sequence across stdout chunks decode cleanly with zero U+FFFD
    const wsSplit = join(tmp, 'ws-split-utf8');
    mkdirSync(wsSplit, { recursive: true });
    const splitBin = join(tmp, 'split-utf8-claude');
    writeFileSync(
      splitBin,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log(${JSON.stringify(claudeHelp)}); process.exit(0); }
if (args.includes('--version')) { console.log('2.1.358 (Claude Code)'); process.exit(0); }
const full = Buffer.from(JSON.stringify({ type: 'result', session_id: 'ses-split', result: '{"msg":"中文😀边界测试"}', usage: { input_tokens: 7, output_tokens: 3 } }) + '\\n', 'utf8');
// Slice deliberately across 1-byte increments so every 3-byte Chinese and 4-byte emoji char is split across pipe writes
let off = 0;
function pump() {
  if (off >= full.length) { process.stdout.end(); return; }
  const step = Math.min(2, full.length - off);
  process.stdout.write(full.subarray(off, off + step));
  off += step;
  setTimeout(pump, 0);
}
pump();
`,
      { mode: 0o755 },
    );
    chmodSync(splitBin, 0o755);
    const splitW = createCliWorkerAdapter({ dialect: CLAUDE_WORKER_DIALECT, executable: splitBin, allowed_workspaces_root: tmp });
    const splitRes = await (await splitW.launch({
      attempt_id: 'att-split-utf8',
      run_id: 'r4',
      project_id: 'p4',
      workspace_dir: wsSplit,
      mode: 'workspaceWrite',
      model: 'claude-sonnet-5-5',
      prompt: 'split',
      timeout_seconds: 15,
    })).wait();
    assert.equal(splitRes.status, 'completed', JSON.stringify(splitRes));
    assert.equal(splitRes.structured_output?.msg, '中文😀边界测试');
    assert.equal(splitRes.output_text.includes('\uFFFD'), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('FIVE-HOST-WORKERS-06: R4 Codex P2-01 — malformed or truncated trailing JSONL event past max_output_bytes fails closed (with and without prior terminal result) across all 3 workers', { timeout: 30000 }, async () => {
  if (process.platform === 'win32') return;
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-r4-p2-01-')));
  try {
    const claudeHelp = '--output-format --permission-mode --strict-mcp-config --mcp-config --no-session-persistence --tools --safe-mode --restricted --permission-prompts --disallowedTools --effort';
    const grokHelp = '--permission-mode --sandbox --tools --disallowed-tools --allow --deny --no-plan --no-subagents --disable-web-search --output-format --prompt-file --cwd --reasoning-effort --verbatim --session-id --no-auto-update';
    const ocHelp = '--format --model --standalone --archived --auto';

    await Promise.all(
      [
        [
          CLAUDE_WORKER_DIALECT,
          '2.1.358 (Claude Code)',
          claudeHelp,
          JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'P'.repeat(256) }] } }),
          JSON.stringify({ type: 'result', session_id: 'ses-m-cl', result: '{"done":"ok"}', usage: { input_tokens: 10, output_tokens: 5 } }),
          '{"type":"result","is_error":true,"result":"unclosed-error',
        ],
        [
          GROK_WORKER_DIALECT,
          'grok 1.0.67',
          grokHelp,
          JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'P'.repeat(256) }] } }),
          JSON.stringify({ type: 'result', session_id: 'ses-m-gr', result: '{"done":"ok"}', usage: { input_tokens: 10, output_tokens: 5 } }),
          '{"type":"result","is_error":true,"result":"unclosed-error',
        ],
        [
          OPENCODE_WORKER_DIALECT,
          'opencode v2.6.7',
          ocHelp,
          JSON.stringify({ type: 'text', sessionID: 'ses-m-oc', part: { type: 'text', text: 'P'.repeat(256) } }),
          JSON.stringify({ type: 'step_finish', sessionID: 'ses-m-oc', part: { type: 'step-finish', reason: 'stop', tokens: { input: 10, output: 5, cache: { read: 0, write: 0 } } } }),
          '{"type":"error","error":{"message":"unclosed-error',
        ],
      ].map(async ([dialect, verOut, helpOut, padLine, okTermLine, brokenTail]) => {
        const ws = join(tmp, `ws-mal-${dialect.id}`);
        mkdirSync(ws, { recursive: true });
        const bin = join(tmp, `malformed-${dialect.id}`);
        writeFileSync(
          bin,
          `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log(${JSON.stringify(helpOut)}); process.exit(0); }
if (args.includes('--version') || args[0] === 'version') { console.log(${JSON.stringify(verOut)}); process.exit(0); }
const pfIdx = args.indexOf('--prompt-file');
const prompt = pfIdx >= 0 ? fs.readFileSync(args[pfIdx + 1], 'utf8') : fs.readFileSync(0, 'utf8');
if (prompt.includes('LEADING_WARNING_ONLY')) {
  process.stdout.write('Notice: warming local cache\\n');
  process.stdout.end(${JSON.stringify(okTermLine)} + '\\n');
} else {
  for (let i = 0; i < 25; i += 1) process.stdout.write(${JSON.stringify(padLine)} + '\\n');
  if (prompt.includes('AFTER_VALID_RESULT')) {
    process.stdout.write(${JSON.stringify(okTermLine)} + '\\n');
  }
  // Intentionally omit trailing newline and closing brace
  process.stdout.end(${JSON.stringify(brokenTail)});
}
`,
          { mode: 0o755 },
        );
        chmodSync(bin, 0o755);
        const w = createCliWorkerAdapter({ dialect, executable: bin, allowed_workspaces_root: tmp });

        for (const scenario of ['NO_VALID_RESULT', 'AFTER_VALID_RESULT']) {
          const r = await (await w.launch({
            attempt_id: `att-mal-${dialect.id}-${scenario}`,
            run_id: 'r4',
            project_id: 'p4',
            workspace_dir: ws,
            mode: 'workspaceWrite',
            model: dialect.default_model,
            prompt: scenario,
            timeout_seconds: 15,
            max_output_bytes: 1024,
          })).wait();
          assert.equal(r.status, 'failed', `${dialect.id} ${scenario} malformed trailing JSONL must fail closed`);
          assert.equal(r.diagnostics.malformed_jsonl_lines, 1, JSON.stringify(r));
          assert.equal(r.diagnostics.truncation_fail_closed, true);
          assert.ok(String(r.diagnostics.error_message || '').includes('malformed or truncated JSONL'));
        }

        // Benign non-JSON warning BEFORE structured JSONL events starts does NOT falsely fail
        const warnOk = await (await w.launch({
          attempt_id: `att-warn-${dialect.id}`,
          run_id: 'r4',
          project_id: 'p4',
          workspace_dir: ws,
          mode: 'workspaceWrite',
          model: dialect.default_model,
          prompt: 'LEADING_WARNING_ONLY',
          timeout_seconds: 15,
        })).wait();
        assert.equal(warnOk.status, 'completed', `${dialect.id} leading plain warning must still succeed: ${JSON.stringify(warnOk)}`);
        assert.equal(warnOk.diagnostics.malformed_jsonl_lines, undefined);
      }),
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('FIVE-HOST-WORKERS-07: R4 Codex P3-01 — ordinary readOnly truncation reports failed, readonly_output_audit_incomplete, and explicit error_message across all 3 workers', { timeout: 30000 }, async () => {
  if (process.platform === 'win32') return;
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-r4-p3-01-')));
  try {
    const claudeHelp = '--output-format --permission-mode --strict-mcp-config --mcp-config --no-session-persistence --tools --safe-mode --restricted --permission-prompts --disallowedTools --effort';
    const grokHelp = '--permission-mode --sandbox --tools --disallowed-tools --allow --deny --no-plan --no-subagents --disable-web-search --output-format --prompt-file --cwd --reasoning-effort --verbatim --session-id --no-auto-update';
    const ocHelp = '--format --model --standalone --archived --auto';

    await Promise.all(
      [
        [
          CLAUDE_WORKER_DIALECT,
          '2.1.358 (Claude Code)',
          claudeHelp,
          JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'R'.repeat(256) }] } }),
          JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: {} }] } }),
        ],
        [
          GROK_WORKER_DIALECT,
          'grok 1.0.67',
          grokHelp,
          JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'R'.repeat(256) }] } }),
          JSON.stringify({ type: 'tool_use', name: 'read_file' }),
        ],
        [
          OPENCODE_WORKER_DIALECT,
          'opencode v2.6.7',
          ocHelp,
          JSON.stringify({ type: 'text', part: { type: 'text', text: 'R'.repeat(256) } }),
          JSON.stringify({ type: 'tool_use', part: { type: 'tool', tool: 'read' } }),
        ],
      ].map(async ([dialect, verOut, helpOut, padLine, toolLine]) => {
        const ws = join(tmp, `ws-ro-${dialect.id}`);
        mkdirSync(ws, { recursive: true });
        const bin = join(tmp, `ro-trunc-${dialect.id}`);
        writeFileSync(
          bin,
          `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log(${JSON.stringify(helpOut)}); process.exit(0); }
if (args.includes('--version') || args[0] === 'version') { console.log(${JSON.stringify(verOut)}); process.exit(0); }
const pfIdx = args.indexOf('--prompt-file');
const prompt = pfIdx >= 0 ? fs.readFileSync(args[pfIdx + 1], 'utf8') : fs.readFileSync(0, 'utf8');
for (let i = 0; i < 20; i += 1) process.stdout.write(${JSON.stringify(padLine)} + '\\n');
if (prompt.includes('WITH_TOOL')) process.stdout.write(${JSON.stringify(toolLine)} + '\\n');
process.stdout.end();
`,
          { mode: 0o755 },
        );
        chmodSync(bin, 0o755);
        const w = createCliWorkerAdapter({ dialect, executable: bin, allowed_workspaces_root: tmp });

        for (const modePrompt of ['NO_TOOL', 'WITH_TOOL']) {
          const r = await (await w.launch({
            attempt_id: `att-ro-${dialect.id}-${modePrompt}`,
            run_id: 'r4',
            project_id: 'p4',
            workspace_dir: ws,
            mode: 'readOnly',
            model: dialect.default_model,
            prompt: modePrompt,
            timeout_seconds: 15,
            max_output_bytes: 1024,
          })).wait();
          assert.equal(r.status, 'failed');
          assert.equal(r.diagnostics.stdout_truncated, true);
          assert.equal(r.diagnostics.truncation_fail_closed, true);
          assert.ok(r.safety_violations.includes('readonly_output_audit_incomplete'));
          if (modePrompt === 'WITH_TOOL') {
            assert.ok(r.safety_violations.includes('readonly_tool_activity_observed'));
          }
          assert.ok(
            typeof r.diagnostics.error_message === 'string' &&
              r.diagnostics.error_message.includes('Read-only worker stdout exceeded 1024 byte capture cap'),
            `${dialect.id} ${modePrompt} missing explicit readOnly truncation error_message: ${JSON.stringify(r)}`,
          );
        }
      }),
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('FIVE-HOST-WORKERS-08: R5 Codex P1-01 & Claude P3-1 — over-4 MiB split JSON with nested objects or trailing prose never promotes inner object and fails closed across all 3 workers', { timeout: 30000 }, async () => {
  if (process.platform === 'win32') return;
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-r5-p1-01-')));
  try {
    const claudeHelp = '--output-format --permission-mode --strict-mcp-config --mcp-config --no-session-persistence --tools --safe-mode --restricted --permission-prompts --disallowedTools --effort';
    const grokHelp = '--permission-mode --sandbox --tools --disallowed-tools --allow --deny --no-plan --no-subagents --disable-web-search --output-format --prompt-file --cwd --reasoning-effort --verbatim --session-id --no-auto-update';
    const ocHelp = '--format --model --standalone --archived --auto';

    await Promise.all(
      [
        [CLAUDE_WORKER_DIALECT, '2.1.358 (Claude Code)', claudeHelp, 'stream'],
        [GROK_WORKER_DIALECT, 'grok 1.0.67', grokHelp, 'stream'],
        [OPENCODE_WORKER_DIALECT, 'opencode v2.6.7', ocHelp, 'opencode'],
      ].map(async ([dialect, verOut, helpOut, kind]) => {
        const ws = join(tmp, `ws-nested-${dialect.id}`);
        mkdirSync(ws, { recursive: true });
        const bin = join(tmp, `nested-over4-${dialect.id}`);
        writeFileSync(
          bin,
          `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log(${JSON.stringify(helpOut)}); process.exit(0); }
if (args.includes('--version') || args[0] === 'version') { console.log(${JSON.stringify(verOut)}); process.exit(0); }
const pfIdx = args.indexOf('--prompt-file');
const prompt = pfIdx >= 0 ? fs.readFileSync(args[pfIdx + 1], 'utf8') : fs.readFileSync(0, 'utf8');
const emitText = (chunk) => {
  if (${JSON.stringify(kind)} === 'stream') {
    process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: chunk }] } }) + '\\n');
  } else {
    process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'ses-nest', part: { type: 'text', text: chunk } }) + '\\n');
  }
};
const unit = '1,'.repeat(50000); // 100,000 bytes
if (prompt.includes('UNDER_4M_NESTED')) {
  emitText('{"ok":false,"items":[');
  for (let i = 0; i < 35; i += 1) emitText(unit); // ~3.5 MB < 4 MiB
  emitText('0],"meta":{"ok":true}}');
} else if (prompt.includes('OVER_4M_ARRAY_OBJS')) {
  emitText('{"approved":true,"items":[');
  const objUnit = '{"v":1},'.repeat(12500); // 100,000 bytes
  for (let i = 0; i < 46; i += 1) emitText(objUnit); // ~4.6 MB > 4 MiB
  emitText('{"v":2}]}');
} else {
  // OVER_4M_NESTED_INVERT (and optional trailing prose)
  emitText('{"ok":false,"items":[');
  for (let i = 0; i < 46; i += 1) emitText(unit); // ~4.6 MB > 4 MiB
  emitText(prompt.includes('TRAILING_PROSE') ? '0],"meta":{"ok":true}}\\nDone.' : '0],"meta":{"ok":true}}');
}
if (${JSON.stringify(kind)} === 'stream') {
  process.stdout.end(JSON.stringify({ type: 'result', session_id: 'ses-nest', usage: { input_tokens: 15, output_tokens: 5 } }) + '\\n');
} else {
  process.stdout.end(JSON.stringify({ type: 'step_finish', sessionID: 'ses-nest', part: { type: 'step-finish', reason: 'stop', tokens: { input: 15, output: 5, cache: { read: 0, write: 0 } } } }) + '\\n');
}
`,
          { mode: 0o755 },
        );
        chmodSync(bin, 0o755);
        const w = createCliWorkerAdapter({ dialect, executable: bin, allowed_workspaces_root: tmp });

        // Control: ~3.5 MB nested object fits within 4 MiB -> completed with exact top-level ok:false & meta.ok:true
        const underRes = await (await w.launch({
          attempt_id: `att-u4-${dialect.id}`,
          run_id: 'r5',
          project_id: 'p5',
          workspace_dir: ws,
          mode: 'workspaceWrite',
          model: dialect.default_model,
          prompt: 'UNDER_4M_NESTED',
          timeout_seconds: 30,
        })).wait();
        assert.equal(underRes.status, 'completed', `${dialect.id} 3.5 MB nested JSON must succeed: ${JSON.stringify(underRes)}`);
        assert.equal(underRes.structured_output?.ok, false);
        assert.equal(underRes.structured_output?.meta?.ok, true);

        // Over 4 MiB: nested object inversion, array of inner objects, and trailing prose MUST all fail closed
        for (const tag of ['OVER_4M_NESTED_INVERT', 'OVER_4M_NESTED_TRAILING_PROSE', 'OVER_4M_ARRAY_OBJS']) {
          const overRes = await (await w.launch({
            attempt_id: `att-${tag}-${dialect.id}`,
            run_id: 'r5',
            project_id: 'p5',
            workspace_dir: ws,
            mode: 'workspaceWrite',
            model: dialect.default_model,
            prompt: tag,
            timeout_seconds: 30,
          })).wait();
          assert.equal(overRes.status, 'failed', `${dialect.id} ${tag} must fail closed: ${JSON.stringify(overRes)}`);
          assert.equal(overRes.structured_output, null, `${dialect.id} ${tag} must never promote inner nested object`);
          assert.equal(overRes.diagnostics.structured_output_truncated, true, `${dialect.id} ${tag} missing structured_output_truncated`);
          assert.ok(String(overRes.diagnostics.error_message || '').includes('4 MiB'));
        }
      }),
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('FIVE-HOST-WORKERS-09: R5 Codex P2-01 — Claude & Grok multi-chunk assistant/text and delta events split inside JSON strings and escapes recover intact structured_output', { timeout: 30000 }, async () => {
  // 1. Direct parser check: split mid-string & right across escape sequences (\\n and \\")
  for (const mode of ['anthropic_distinct', 'inclusive_input']) {
    const p1 = createStreamJsonWorkerParser(mode);
    p1.feedLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '{"ok":"hel' }] } }));
    p1.feedLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'lo\\nworld\\"' }] } }));
    p1.feedLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'done"}' }] } }));
    const r1 = p1.finalize('');
    assert.deepEqual(r1.structured_output, { ok: 'hello\nworld"done' });

    const p2 = createStreamJsonWorkerParser(mode);
    p2.feedLine(JSON.stringify({ type: 'delta', delta: '{"ok":"esc\\' }));
    p2.feedLine(JSON.stringify({ type: 'delta', delta: 'nline\\"' }));
    p2.feedLine(JSON.stringify({ type: 'delta', delta: 'end"}' }));
    const r2 = p2.finalize('');
    assert.deepEqual(r2.structured_output, { ok: 'esc\nline"end' });
  }

  if (process.platform === 'win32') return;

  // 2. End-to-end 600 KB JSON split mid-string via both assistant/text and delta events across Claude & Grok
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-r5-p2-01-')));
  try {
    const claudeHelp = '--output-format --permission-mode --strict-mcp-config --mcp-config --no-session-persistence --tools --safe-mode --restricted --permission-prompts --disallowedTools --effort';
    const grokHelp = '--permission-mode --sandbox --tools --disallowed-tools --allow --deny --no-plan --no-subagents --disable-web-search --output-format --prompt-file --cwd --reasoning-effort --verbatim --session-id --no-auto-update';

    await Promise.all(
      [
        [CLAUDE_WORKER_DIALECT, '2.1.358 (Claude Code)', claudeHelp],
        [GROK_WORKER_DIALECT, 'grok 1.0.67', grokHelp],
      ].map(async ([dialect, verOut, helpOut]) => {
        const ws = join(tmp, `ws-split-${dialect.id}`);
        mkdirSync(ws, { recursive: true });
        const bin = join(tmp, `splitstr-${dialect.id}`);
        writeFileSync(
          bin,
          `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log(${JSON.stringify(helpOut)}); process.exit(0); }
if (args.includes('--version') || args[0] === 'version') { console.log(${JSON.stringify(verOut)}); process.exit(0); }
const pfIdx = args.indexOf('--prompt-file');
const prompt = pfIdx >= 0 ? fs.readFileSync(args[pfIdx + 1], 'utf8') : fs.readFileSync(0, 'utf8');
const payload = '{"ok":true,"val":"' + 'A'.repeat(300000) + '\\\\n' + 'B'.repeat(300000) + '"}';
const mid = 300019; // cuts right between \\\\ and n inside the JSON string value!
const parts = [payload.slice(0, mid), payload.slice(mid)];
for (const part of parts) {
  if (prompt.includes('DELTA_MODE')) {
    process.stdout.write(JSON.stringify({ type: 'delta', delta: part }) + '\\n');
  } else {
    process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: part }] } }) + '\\n');
  }
}
process.stdout.end(JSON.stringify({ type: 'result', session_id: 'ses-split', usage: { input_tokens: 20, output_tokens: 10 } }) + '\\n');
`,
          { mode: 0o755 },
        );
        chmodSync(bin, 0o755);
        const w = createCliWorkerAdapter({ dialect, executable: bin, allowed_workspaces_root: tmp });

        for (const modeTag of ['ASSISTANT_MODE', 'DELTA_MODE']) {
          const res = await (await w.launch({
            attempt_id: `att-${dialect.id}-${modeTag}`,
            run_id: 'r5',
            project_id: 'p5',
            workspace_dir: ws,
            mode: 'workspaceWrite',
            model: dialect.default_model,
            prompt: modeTag,
            timeout_seconds: 15,
          })).wait();
          assert.equal(res.status, 'completed', `${dialect.id} ${modeTag}: ${JSON.stringify(res)}`);
          assert.equal(res.structured_output?.ok, true, `${dialect.id} ${modeTag} lost structured_output`);
          assert.equal(String(res.structured_output?.val ?? '').length, 600001);
          assert.equal(String(res.structured_output?.val ?? '')[300000], '\n');
          assert.equal(res.usage?.input_tokens, 20);
        }
      }),
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('FIVE-HOST-WORKERS-10: R5 Codex P2-02 — pre-stream bracket log prefixes ([INFO]/[WARN]/timestamp) succeed while malformed JSON arrays/objects and mid-stream bracket lines fail closed', { timeout: 30000 }, async () => {
  if (process.platform === 'win32') return;
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-r5-p2-02-')));
  try {
    const claudeHelp = '--output-format --permission-mode --strict-mcp-config --mcp-config --no-session-persistence --tools --safe-mode --restricted --permission-prompts --disallowedTools --effort';
    const grokHelp = '--permission-mode --sandbox --tools --disallowed-tools --allow --deny --no-plan --no-subagents --disable-web-search --output-format --prompt-file --cwd --reasoning-effort --verbatim --session-id --no-auto-update';
    const ocHelp = '--format --model --standalone --archived --auto';

    await Promise.all(
      [
        [
          CLAUDE_WORKER_DIALECT,
          '2.1.358 (Claude Code)',
          claudeHelp,
          JSON.stringify({ type: 'result', session_id: 'ses-br', result: '{"done":"ok"}', usage: { input_tokens: 5, output_tokens: 2 } }),
        ],
        [
          GROK_WORKER_DIALECT,
          'grok 1.0.67',
          grokHelp,
          JSON.stringify({ type: 'result', session_id: 'ses-br', result: '{"done":"ok"}', usage: { input_tokens: 5, output_tokens: 2 } }),
        ],
        [
          OPENCODE_WORKER_DIALECT,
          'opencode v2.6.7',
          ocHelp,
          JSON.stringify({ type: 'text', sessionID: 'ses-br', part: { type: 'text', text: '{"done":"ok"}' } }),
        ],
      ].map(async ([dialect, verOut, helpOut, okLine]) => {
        const ws = join(tmp, `ws-br-${dialect.id}`);
        mkdirSync(ws, { recursive: true });
        const bin = join(tmp, `bracket-${dialect.id}`);
        writeFileSync(
          bin,
          `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log(${JSON.stringify(helpOut)}); process.exit(0); }
if (args.includes('--version') || args[0] === 'version') { console.log(${JSON.stringify(verOut)}); process.exit(0); }
const pfIdx = args.indexOf('--prompt-file');
const prompt = pfIdx >= 0 ? fs.readFileSync(args[pfIdx + 1], 'utf8') : fs.readFileSync(0, 'utf8');
if (prompt.includes('PRE_BRACKET_LOG')) {
  process.stdout.write('[INFO] starting CLI\\n[WARN]: cache miss\\n[2026-12-27 10:00:00] ready\\n');
  process.stdout.end(${JSON.stringify(okLine)} + '\\n');
} else if (prompt.includes('BROKEN_ARRAY')) {
  process.stdout.write('[{"type":"error","msg":"cut\\n');
  process.stdout.end(${JSON.stringify(okLine)} + '\\n');
} else if (prompt.includes('BROKEN_OBJ')) {
  process.stdout.write('{"type":"error","msg":"cut\\n');
  process.stdout.end(${JSON.stringify(okLine)} + '\\n');
} else {
  // MID_STREAM_BRACKET after structured events already started -> MUST still fail closed
  process.stdout.write(${JSON.stringify(okLine)} + '\\n');
  process.stdout.end('[INFO] unexpected mid-stream line\\n');
}
`,
          { mode: 0o755 },
        );
        chmodSync(bin, 0o755);
        const w = createCliWorkerAdapter({ dialect, executable: bin, allowed_workspaces_root: tmp });

        const okRes = await (await w.launch({
          attempt_id: `att-br-ok-${dialect.id}`,
          run_id: 'r5',
          project_id: 'p5',
          workspace_dir: ws,
          mode: 'workspaceWrite',
          model: dialect.default_model,
          prompt: 'PRE_BRACKET_LOG',
          timeout_seconds: 15,
        })).wait();
        assert.equal(okRes.status, 'completed', `${dialect.id} pre-stream [INFO] log must succeed: ${JSON.stringify(okRes)}`);
        assert.equal(okRes.diagnostics.malformed_jsonl_lines, undefined);
        assert.equal(okRes.structured_output?.done, 'ok');

        for (const badTag of ['BROKEN_ARRAY', 'BROKEN_OBJ', 'MID_STREAM_BRACKET']) {
          const badRes = await (await w.launch({
            attempt_id: `att-br-${badTag}-${dialect.id}`,
            run_id: 'r5',
            project_id: 'p5',
            workspace_dir: ws,
            mode: 'workspaceWrite',
            model: dialect.default_model,
            prompt: badTag,
            timeout_seconds: 15,
          })).wait();
          assert.equal(badRes.status, 'failed', `${dialect.id} ${badTag} must fail closed`);
          assert.equal(badRes.diagnostics.malformed_jsonl_lines, 1);
        }
      }),
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('FIVE-HOST-WORKERS-11: R5 Claude P2 — extractLastJsonObject eliminates infinite loop on leading "}" and runs in linear O(N) time on 4 MiB brace-heavy text', () => {
  // 1. Leading '}' with no valid JSON object MUST terminate immediately (no lastIndexOf('}', -1) infinite loop)
  const t0 = Date.now();
  assert.equal(extractLastJsonObject('} done'), null);
  assert.equal(extractLastJsonObject('}}}'), null);
  assert.deepEqual(extractLastJsonObject('} done\n{"ok":true}'), { ok: true });
  // Front-truncated nested object with trailing unmatched '}' MUST NOT promote inner object
  assert.equal(extractLastJsonObject('"ok":false,"meta":{"ok":true}}'), null);
  assert.ok(Date.now() - t0 < 200);

  // 2. 4 MiB code-like text packed with >100,000 `{...}` pairs MUST finish in linear time (< 1000 ms, not 250 s)
  const braceHeavy = 'function f() { return x; }\n'.repeat(150000) + '{"done":"fast"}';
  const t1 = Date.now();
  const res = extractLastJsonObject(braceHeavy);
  const elapsedMs = Date.now() - t1;
  assert.deepEqual(res, { done: 'fast' });
  assert.ok(elapsedMs < 1500, `extractLastJsonObject regressed to super-linear: ${elapsedMs}ms`);
});

test('FIVE-HOST-WORKERS-12: R6 Codex P1-01 — over-4 MiB split JSON followed by prose containing "{file}" or invalid braces (same-chunk & separate-chunk) stays fail-closed, while a complete valid new top-level JSON succeeds', { timeout: 30000 }, async () => {
  if (process.platform === 'win32') return;
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-r6-p1-01-')));
  try {
    const claudeHelp = '--output-format --permission-mode --strict-mcp-config --mcp-config --no-session-persistence --tools --safe-mode --restricted --permission-prompts --disallowedTools --effort';
    const grokHelp = '--permission-mode --sandbox --tools --disallowed-tools --allow --deny --no-plan --no-subagents --disable-web-search --output-format --prompt-file --cwd --reasoning-effort --verbatim --session-id --no-auto-update';
    const ocHelp = '--format --model --standalone --archived --auto';

    await Promise.all(
      [
        [CLAUDE_WORKER_DIALECT, '2.1.358 (Claude Code)', claudeHelp, 'stream'],
        [GROK_WORKER_DIALECT, 'grok 1.0.67', grokHelp, 'stream'],
        [OPENCODE_WORKER_DIALECT, 'opencode v2.6.7', ocHelp, 'opencode'],
      ].map(async ([dialect, verOut, helpOut, kind]) => {
        const ws = join(tmp, `ws-r6-${dialect.id}`);
        mkdirSync(ws, { recursive: true });
        const bin = join(tmp, `r6-braces-${dialect.id}`);
        writeFileSync(
          bin,
          `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log(${JSON.stringify(helpOut)}); process.exit(0); }
if (args.includes('--version') || args[0] === 'version') { console.log(${JSON.stringify(verOut)}); process.exit(0); }
const pfIdx = args.indexOf('--prompt-file');
const prompt = pfIdx >= 0 ? fs.readFileSync(args[pfIdx + 1], 'utf8') : fs.readFileSync(0, 'utf8');
const emitText = (chunk) => {
  if (${JSON.stringify(kind)} === 'stream') {
    process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: chunk }] } }) + '\\n');
  } else {
    process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'ses-r6', part: { type: 'text', text: chunk } }) + '\\n');
  }
};
const unit = '1,'.repeat(50000); // 100,000 bytes
emitText('{"ok":false,"items":[');
for (let i = 0; i < 46; i += 1) emitText(unit); // ~4.6 MB > 4 MiB
if (prompt.includes('SAME_CHUNK_BRACE')) {
  emitText('0],"meta":{"ok":true}}\\nDone. Updated {file}.');
} else if (prompt.includes('SEPARATE_CHUNK_BRACE')) {
  emitText('0],"meta":{"ok":true}}');
  emitText('\\nDone. Updated {file} and {name} ({not: json}).');
} else {
  // VALID_NEW_TOP_LEVEL_JSON after oversized object -> must cleanly select the complete new top-level result
  emitText('0],"meta":{"ok":true}}');
  emitText('\\nDone. Updated {file}.\\n{"ok":true,"recovered":"fresh"}');
}
if (${JSON.stringify(kind)} === 'stream') {
  process.stdout.end(JSON.stringify({ type: 'result', session_id: 'ses-r6', usage: { input_tokens: 12, output_tokens: 6 } }) + '\\n');
} else {
  process.stdout.end(JSON.stringify({ type: 'step_finish', sessionID: 'ses-r6', part: { type: 'step-finish', reason: 'stop', tokens: { input: 12, output: 6, cache: { read: 0, write: 0 } } } }) + '\\n');
}
`,
          { mode: 0o755 },
        );
        chmodSync(bin, 0o755);
        const w = createCliWorkerAdapter({ dialect, executable: bin, allowed_workspaces_root: tmp });

        for (const badTag of ['SAME_CHUNK_BRACE', 'SEPARATE_CHUNK_BRACE']) {
          const badRes = await (await w.launch({
            attempt_id: `att-${badTag}-${dialect.id}`,
            run_id: 'r6',
            project_id: 'p6',
            workspace_dir: ws,
            mode: 'workspaceWrite',
            model: dialect.default_model,
            prompt: badTag,
            timeout_seconds: 30,
          })).wait();
          assert.equal(badRes.status, 'failed', `${dialect.id} ${badTag} must fail closed: ${JSON.stringify(badRes)}`);
          assert.equal(badRes.structured_output, null);
          assert.equal(badRes.diagnostics.structured_output_truncated, true);
          assert.ok(String(badRes.diagnostics.error_message || '').includes('4 MiB'));
        }

        const freshRes = await (await w.launch({
          attempt_id: `att-fresh-${dialect.id}`,
          run_id: 'r6',
          project_id: 'p6',
          workspace_dir: ws,
          mode: 'workspaceWrite',
          model: dialect.default_model,
          prompt: 'VALID_NEW_TOP_LEVEL_JSON',
          timeout_seconds: 30,
        })).wait();
        assert.equal(freshRes.status, 'completed', `${dialect.id} valid new top-level JSON must succeed: ${JSON.stringify(freshRes)}`);
        assert.deepEqual(freshRes.structured_output, { ok: true, recovered: 'fresh' });
        assert.equal(freshRes.diagnostics.structured_output_truncated, undefined);
      }),
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('FIVE-HOST-WORKERS-13: R6 Claude P1 — valid bare JSON followed by prose containing a stray "}" preserves structured_output and review verdict while front-truncated envelopes still return null', () => {
  const changesJson = JSON.stringify({
    outcome: 'changes_required',
    fault_classification: 'execution_fault',
    summary: 'Remove stray brace on line 12',
    findings: [
      {
        severity: 'minor',
        title: 'Stray closing brace',
        detail: 'Line 12 has an unmatched closing brace.',
        file: 'src/a.ts',
        line: 12,
      },
    ],
  });
  const passJson = JSON.stringify({
    outcome: 'pass',
    fault_classification: 'none',
    summary: 'Verified return statement',
    findings: [],
  });

  // 1. Bare JSON + prose mentioning a stray `}` MUST still extract the valid JSON object & review verdict
  const outChanges = `${changesJson}\nThe stray \`}\` on line 12 must be removed.`;
  assert.deepEqual(extractLastJsonObject(outChanges), JSON.parse(changesJson));
  assert.equal(
    parseStructuredReviewVerdict('rev-1', 'claude-cli-reviewer', outChanges, null, 10, null).outcome,
    'changes_required',
  );

  const outPass = `${passJson}\nVerified \`return x; }\` is intentional.`;
  assert.deepEqual(extractLastJsonObject(outPass), JSON.parse(passJson));
  assert.equal(
    parseStructuredReviewVerdict('rev-2', 'claude-cli-reviewer', outPass, null, 10, null).outcome,
    'pass',
  );

  // 2. Front-truncated JSON envelopes (only whitespace / , / ] / } after inner object) MUST still return null
  assert.equal(extractLastJsonObject('"ok":false,"meta":{"ok":true}}'), null);
  assert.equal(extractLastJsonObject('{"v":1}]}'), null);
  assert.equal(extractLastJsonObject('} done'), null);
});

test('FIVE-HOST-WORKERS-14: R7 Codex P1-01 — front-truncated review JSON with extra fields after inner pass object returns null / invalid_output instead of inverting changes_required to pass', () => {
  const fullReviewObj = {
    outcome: 'changes_required',
    fault_classification: 'execution_fault',
    summary: 'Remove stray brace',
    findings: [
      {
        severity: 'minor',
        title: 'Stray brace',
        detail: 'Remove it',
        file: 'src/a.ts',
        line: 12,
      },
    ],
    meta: {
      outcome: 'pass',
      fault_classification: 'none',
      summary: 'Verified',
      findings: [],
    },
    version: 1,
    flag: true,
    note: 'Verified return x; }',
    arr: [1, 2],
    extra: { ok: true },
    tailNull: null,
  };
  const fullJson = JSON.stringify(fullReviewObj);
  // 1. Full valid object returns changes_required
  assert.equal(
    parseStructuredReviewVerdict('rev-r7-1', 'claude-cli-reviewer', fullJson, null, 10, null).outcome,
    'changes_required',
  );
  // 2. Deleting leading `{` (front-truncated envelope with string/number/bool/array/null/object fields after inner `meta`) MUST return null / invalid_output!
  const truncatedFront = fullJson.slice(1);
  assert.equal(extractLastJsonObject(truncatedFront), null);
  assert.equal(
    parseStructuredReviewVerdict('rev-r7-2', 'claude-cli-reviewer', truncatedFront, null, 10, null).outcome,
    'invalid_output',
  );
  // 3. Smaller front-truncated samples with trailing fields
  assert.equal(extractLastJsonObject('"ok":false,"meta":{"ok":true},"v":1}'), null);
  assert.equal(extractLastJsonObject('"ok":false,"meta":{"ok":true},"flag":true,"s":"a } b","arr":[1,2]}'), null);
  assert.equal(extractLastJsonObject('[{"ok":true,"recovered":"array"}]'), null);
  assert.equal(extractLastJsonObject('[\n  {"ok":true,"recovered":"array"}\n]'), null);
  assert.equal(extractLastJsonObject('{"v":1}]'), null);
  // 4. Valid bare JSON + prose with stray `}` or non-JSON bracket note (including unclosed `[1 for details:`) still succeeds
  const passJson = JSON.stringify(fullReviewObj.meta);
  assert.equal(
    parseStructuredReviewVerdict('rev-r7-3', 'claude-cli-reviewer', `${passJson}\nVerified \`return x; }\` is intentional.`, null, 10, null).outcome,
    'pass',
  );
  assert.equal(
    parseStructuredReviewVerdict('rev-r7-4', 'claude-cli-reviewer', `[note: ok] ${passJson}`, null, 10, null).outcome,
    'pass',
  );
  assert.equal(
    parseStructuredReviewVerdict('rev-r7-5', 'claude-cli-reviewer', `See section [1 for details:\n${passJson}`, null, 10, null).outcome,
    'pass',
  );
  assert.equal(
    extractLastJsonObject('{"ok":false,"items":[{"a":1},{"ok":true,"recovered":"nested-array"}]}'.slice(1)),
    null,
  );
});

test('FIVE-HOST-WORKERS-15: R7 Codex P1-02 — over-4 MiB split JSON followed by a JSON array or front-truncated envelope stays fail-closed across all 3 workers', { timeout: 30000 }, async () => {
  if (process.platform === 'win32') return;
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-r7-p1-02-')));
  try {
    const claudeHelp = '--output-format --permission-mode --strict-mcp-config --mcp-config --no-session-persistence --tools --safe-mode --restricted --permission-prompts --disallowedTools --effort';
    const grokHelp = '--permission-mode --sandbox --tools --disallowed-tools --allow --deny --no-plan --no-subagents --disable-web-search --output-format --prompt-file --cwd --reasoning-effort --verbatim --session-id --no-auto-update';
    const ocHelp = '--format --model --standalone --archived --auto';

    await Promise.all(
      [
        [CLAUDE_WORKER_DIALECT, '2.1.358 (Claude Code)', claudeHelp, 'stream'],
        [GROK_WORKER_DIALECT, 'grok 1.0.67', grokHelp, 'stream'],
        [OPENCODE_WORKER_DIALECT, 'opencode v2.6.7', ocHelp, 'opencode'],
      ].map(async ([dialect, verOut, helpOut, kind]) => {
        const ws = join(tmp, `ws-r7-${dialect.id}`);
        mkdirSync(ws, { recursive: true });
        const bin = join(tmp, `r7-recover-${dialect.id}`);
        writeFileSync(
          bin,
          `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log(${JSON.stringify(helpOut)}); process.exit(0); }
if (args.includes('--version') || args[0] === 'version') { console.log(${JSON.stringify(verOut)}); process.exit(0); }
const pfIdx = args.indexOf('--prompt-file');
const prompt = pfIdx >= 0 ? fs.readFileSync(args[pfIdx + 1], 'utf8') : fs.readFileSync(0, 'utf8');
const emitText = (chunk) => {
  if (${JSON.stringify(kind)} === 'stream') {
    process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: chunk }] } }) + '\\n');
  } else {
    process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'ses-r7', part: { type: 'text', text: chunk } }) + '\\n');
  }
};
const unit = '1,'.repeat(50000); // 100,000 bytes
emitText('{"ok":false,"items":[');
for (let i = 0; i < 46; i += 1) emitText(unit); // ~4.6 MB > 4 MiB
emitText('0],"meta":{"ok":true}}');
if (prompt.includes('FOLLOW_ARRAY')) {
  emitText('\\n[{"ok":true,"recovered":"array"}]');
} else if (prompt.includes('FOLLOW_TRUNC_ENVELOPE')) {
  emitText('\\n"x":false,"inner":{"ok":true,"recovered":"inner"},"v":1}');
} else {
  emitText('\\n{"ok":true,"recovered":"fresh"}');
}
if (${JSON.stringify(kind)} === 'stream') {
  process.stdout.end(JSON.stringify({ type: 'result', session_id: 'ses-r7', usage: { input_tokens: 12, output_tokens: 6 } }) + '\\n');
} else {
  process.stdout.end(JSON.stringify({ type: 'step_finish', sessionID: 'ses-r7', part: { type: 'step-finish', reason: 'stop', tokens: { input: 12, output: 6, cache: { read: 0, write: 0 } } } }) + '\\n');
}
`,
          { mode: 0o755 },
        );
        chmodSync(bin, 0o755);
        const w = createCliWorkerAdapter({ dialect, executable: bin, allowed_workspaces_root: tmp });

        for (const badTag of ['FOLLOW_ARRAY', 'FOLLOW_TRUNC_ENVELOPE']) {
          const badRes = await (await w.launch({
            attempt_id: `att-${badTag}-${dialect.id}`,
            run_id: 'r7',
            project_id: 'p7',
            workspace_dir: ws,
            mode: 'workspaceWrite',
            model: dialect.default_model,
            prompt: badTag,
            timeout_seconds: 30,
          })).wait();
          assert.equal(badRes.status, 'failed', `${dialect.id} ${badTag} must stay fail-closed: ${JSON.stringify(badRes)}`);
          assert.equal(badRes.structured_output, null);
          assert.equal(badRes.diagnostics.structured_output_truncated, true);
        }

        const okRes = await (await w.launch({
          attempt_id: `att-fresh-${dialect.id}`,
          run_id: 'r7',
          project_id: 'p7',
          workspace_dir: ws,
          mode: 'workspaceWrite',
          model: dialect.default_model,
          prompt: 'FOLLOW_FRESH_TOP_LEVEL',
          timeout_seconds: 30,
        })).wait();
        assert.equal(okRes.status, 'completed');
        assert.deepEqual(okRes.structured_output, { ok: true, recovered: 'fresh' });
      }),
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('FIVE-HOST-WORKERS-16: R7 Codex P2-01 & Claude P3-2 — extractLastJsonObject stays strictly linear O(N) on long whitespace + prose + repeated unmatched "}" inputs', () => {
  // On R6, 32 KB took ~400 ms and 400 KB took ~87 s (O(N^2)); on R7, 400 KB must finish in milliseconds.
  for (const halfLen of [50000, 100000, 200000]) {
    const sampleProse = '{}' + ' '.repeat(halfLen) + 'x' + '}'.repeat(halfLen);
    const t0 = Date.now();
    const resProse = extractLastJsonObject(sampleProse);
    const msProse = Date.now() - t0;
    assert.deepEqual(resProse, {});
    assert.ok(msProse < 250, `O(N) regression on prose + repeated "}": len=${sampleProse.length} took ${msProse}ms`);

    const sampleStruct = '{}' + ' '.repeat(halfLen) + '}'.repeat(halfLen);
    const t1 = Date.now();
    const resStruct = extractLastJsonObject(sampleStruct);
    const msStruct = Date.now() - t1;
    assert.equal(resStruct, null);
    assert.ok(msStruct < 250, `O(N) regression on whitespace + repeated "}": len=${sampleStruct.length} took ${msStruct}ms`);
  }
});

test('FIVE-HOST-WORKERS-17: R7 Claude P3-1 — long >4 MiB plain prose after a non-JSON code block completes without false structured_output_truncated failure while split JSON "{ \\n \\"" still fails closed', { timeout: 30000 }, async () => {
  if (process.platform === 'win32') return;
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-r7-p3-1-')));
  try {
    const claudeHelp = '--output-format --permission-mode --strict-mcp-config --mcp-config --no-session-persistence --tools --safe-mode --restricted --permission-prompts --disallowedTools --effort';
    const grokHelp = '--permission-mode --sandbox --tools --disallowed-tools --allow --deny --no-plan --no-subagents --disable-web-search --output-format --prompt-file --cwd --reasoning-effort --verbatim --session-id --no-auto-update';
    const ocHelp = '--format --model --standalone --archived --auto';

    await Promise.all(
      [
        [CLAUDE_WORKER_DIALECT, '2.1.358 (Claude Code)', claudeHelp, 'stream'],
        [GROK_WORKER_DIALECT, 'grok 1.0.67', grokHelp, 'stream'],
        [OPENCODE_WORKER_DIALECT, 'opencode v2.6.7', ocHelp, 'opencode'],
      ].map(async ([dialect, verOut, helpOut, kind]) => {
        const ws = join(tmp, `ws-prose-${dialect.id}`);
        mkdirSync(ws, { recursive: true });
        const bin = join(tmp, `prose-after-code-${dialect.id}`);
        writeFileSync(
          bin,
          `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log(${JSON.stringify(helpOut)}); process.exit(0); }
if (args.includes('--version') || args[0] === 'version') { console.log(${JSON.stringify(verOut)}); process.exit(0); }
const pfIdx = args.indexOf('--prompt-file');
const prompt = pfIdx >= 0 ? fs.readFileSync(args[pfIdx + 1], 'utf8') : fs.readFileSync(0, 'utf8');
const emitText = (chunk) => {
  if (${JSON.stringify(kind)} === 'stream') {
    process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: chunk }] } }) + '\\n');
  } else {
    process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'ses-prose', part: { type: 'text', text: chunk } }) + '\\n');
  }
};
if (prompt.includes('SPLIT_JSON_OPEN')) {
  // Real JSON object whose opening brace and first key quote are split across chunks MUST still fail closed (>4 MiB)
  emitText('{');
  emitText('   \\n\\t');
  emitText('"ok":false,"pad":"');
  const pad = 'Z'.repeat(100000);
  for (let i = 0; i < 46; i += 1) emitText(pad);
  emitText('","meta":{"ok":true}}');
} else {
  // Non-JSON code block whose braces straddle the 4 MiB eviction window as prose arrives, followed by >500 KB more prose
  const codeBlock = 'Example:\\nfunction demo() {\\n  const x = 1;\\n  return x;\\n}\\n';
  emitText(codeBlock);
  const targetStraddleProse = 4 * 1024 * 1024 - 25; // lands evictedBytes squarely inside codeBlock's { ... }
  const chunk100k = 'P'.repeat(100000);
  let remaining = targetStraddleProse;
  while (remaining > 100000) {
    emitText(chunk100k);
    remaining -= 100000;
  }
  if (remaining > 0) emitText('P'.repeat(remaining));
  // Additional prose afterwards (also verifies no latched false truncation)
  for (let i = 0; i < 6; i += 1) emitText(chunk100k);
}
if (${JSON.stringify(kind)} === 'stream') {
  process.stdout.end(JSON.stringify({ type: 'result', session_id: 'ses-prose', usage: { input_tokens: 10, output_tokens: 5 } }) + '\\n');
} else {
  process.stdout.end(JSON.stringify({ type: 'step_finish', sessionID: 'ses-prose', part: { type: 'step-finish', reason: 'stop', tokens: { input: 10, output: 5, cache: { read: 0, write: 0 } } } }) + '\\n');
}
`,
          { mode: 0o755 },
        );
        chmodSync(bin, 0o755);
        const w = createCliWorkerAdapter({ dialect, executable: bin, allowed_workspaces_root: tmp });
        const res = await (await w.launch({
          attempt_id: `att-prose-${dialect.id}`,
          run_id: 'r7',
          project_id: 'p7',
          workspace_dir: ws,
          mode: 'workspaceWrite',
          model: dialect.default_model,
          prompt: 'LONG_PROSE_AFTER_CODE',
          timeout_seconds: 30,
        })).wait();
        assert.equal(res.status, 'completed', `${dialect.id} long prose after code block must complete: ${JSON.stringify(res)}`);
        assert.equal(res.structured_output, null);
        assert.equal(res.diagnostics.structured_output_truncated, undefined);
        assert.equal(res.diagnostics.output_text_truncated, true);

        const splitJsonRes = await (await w.launch({
          attempt_id: `att-split-json-${dialect.id}`,
          run_id: 'r7',
          project_id: 'p7',
          workspace_dir: ws,
          mode: 'workspaceWrite',
          model: dialect.default_model,
          prompt: 'SPLIT_JSON_OPEN',
          timeout_seconds: 30,
        })).wait();
        assert.equal(splitJsonRes.status, 'failed', `${dialect.id} split "{ \\n \\"" >4 MiB JSON must still fail closed`);
        assert.equal(splitJsonRes.structured_output, null);
        assert.equal(splitJsonRes.diagnostics.structured_output_truncated, true);
      }),
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('FIVE-HOST-WORKERS-18: R8 Codex P2-01 — identical logical text yields identical structured_output regardless of event chunk boundaries (single >4 MiB event vs multi-chunk) across all 3 workers', { timeout: 45000 }, async () => {
  if (process.platform === 'win32') return;
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-r8-p2-01-')));
  try {
    const claudeHelp = '--output-format --permission-mode --strict-mcp-config --mcp-config --no-session-persistence --tools --safe-mode --restricted --permission-prompts --disallowedTools --effort';
    const grokHelp = '--permission-mode --sandbox --tools --disallowed-tools --allow --deny --no-plan --no-subagents --disable-web-search --output-format --prompt-file --cwd --reasoning-effort --verbatim --session-id --no-auto-update';
    const ocHelp = '--format --model --standalone --archived --auto';

    await Promise.all(
      [
        [CLAUDE_WORKER_DIALECT, '2.1.358 (Claude Code)', claudeHelp, 'stream'],
        [GROK_WORKER_DIALECT, 'grok 1.0.67', grokHelp, 'stream'],
        [OPENCODE_WORKER_DIALECT, 'opencode v2.6.7', ocHelp, 'opencode'],
      ].map(async ([dialect, verOut, helpOut, kind]) => {
        const ws = join(tmp, `ws-chunkinv-${dialect.id}`);
        mkdirSync(ws, { recursive: true });
        const bin = join(tmp, `chunkinv-${dialect.id}`);
        writeFileSync(
          bin,
          `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log(${JSON.stringify(helpOut)}); process.exit(0); }
if (args.includes('--version') || args[0] === 'version') { console.log(${JSON.stringify(verOut)}); process.exit(0); }
const pfIdx = args.indexOf('--prompt-file');
const prompt = pfIdx >= 0 ? fs.readFileSync(args[pfIdx + 1], 'utf8') : fs.readFileSync(0, 'utf8');
const emitText = (chunk) => {
  if (${JSON.stringify(kind)} === 'stream') {
    process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: chunk }] } }) + '\\n');
  } else {
    process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'ses-chunkinv', part: { type: 'text', text: chunk } }) + '\\n');
  }
};
const head = '{"early":true}\\n';
const prose = 'p'.repeat(4 * 1024 * 1024 + 524288);
if (prompt.includes('SPLIT_BIG_SECOND')) {
  emitText('Intro ');
  emitText(head + prose);
} else {
  emitText('Intro ' + head);
  emitText(prose);
}
if (${JSON.stringify(kind)} === 'stream') {
  process.stdout.end(JSON.stringify({ type: 'result', session_id: 'ses-chunkinv', usage: { input_tokens: 10, output_tokens: 5 } }) + '\\n');
} else {
  process.stdout.end(JSON.stringify({ type: 'step_finish', sessionID: 'ses-chunkinv', part: { type: 'step-finish', reason: 'stop', tokens: { input: 10, output: 5, cache: { read: 0, write: 0 } } } }) + '\\n');
}
`,
          { mode: 0o755 },
        );
        chmodSync(bin, 0o755);
        const w = createCliWorkerAdapter({ dialect, executable: bin, allowed_workspaces_root: tmp });
        const [resBigSecond, resSplitHead] = await Promise.all([
          (await w.launch({
            attempt_id: `att-big2-${dialect.id}`,
            run_id: 'r8',
            project_id: 'p8',
            workspace_dir: ws,
            mode: 'workspaceWrite',
            model: dialect.default_model,
            prompt: 'SPLIT_BIG_SECOND',
            timeout_seconds: 30,
          })).wait(),
          (await w.launch({
            attempt_id: `att-splith-${dialect.id}`,
            run_id: 'r8',
            project_id: 'p8',
            workspace_dir: ws,
            mode: 'workspaceWrite',
            model: dialect.default_model,
            prompt: 'SPLIT_HEAD_FIRST',
            timeout_seconds: 30,
          })).wait(),
        ]);
        assert.equal(resBigSecond.status, 'completed');
        assert.equal(resSplitHead.status, 'completed');
        assert.deepEqual(
          resBigSecond.structured_output,
          resSplitHead.structured_output,
          `${dialect.id} chunk boundary must not change structured_output: big=${JSON.stringify(resBigSecond.structured_output)} split=${JSON.stringify(resSplitHead.structured_output)}`,
        );
        assert.equal(resBigSecond.structured_output, null);
        assert.equal(resBigSecond.diagnostics.structured_output_truncated, undefined);
      }),
    );

    // Direct parser sweep across 4 KiB / 100 KiB / 1 MiB / 4 MiB / 5 MiB chunk sizes + multi-object straddle invariance
    const fullText = 'Intro {"early":true}\n' + 'p'.repeat(4 * 1024 * 1024 + 524288);
    for (const chunkSize of [4096, 100000, 1048576, 4194304, 5000000]) {
      const sp = createStreamJsonWorkerParser('anthropic_distinct');
      const op = createOpenCodeWorkerStreamParser();
      for (let off = 0; off < fullText.length; off += chunkSize) {
        const piece = fullText.slice(off, off + chunkSize);
        sp.feedLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: piece }] } }));
        op.feedLine(JSON.stringify({ type: 'text', sessionID: 's1', part: { type: 'text', text: piece } }));
      }
      assert.equal(sp.finalize('').structured_output, null, `stream chunkSize=${chunkSize} must return null`);
      assert.equal(op.finalize('').structured_output, null, `opencode chunkSize=${chunkSize} must return null`);
    }

    // Straddling closed JSON followed by invalid JSON-like object + prose MUST also be chunk-invariant
    const obj1 = '{"first":false,"pad":"' + 'x'.repeat(160) + '","meta":{"ok":true}}';
    const obj2 = ' {"broken": invalid} ';
    const tailProse = 'q'.repeat(4 * 1024 * 1024 - obj2.length - 80); // evicted lands ~100 bytes inside obj1
    const straddleFull = obj1 + obj2 + tailProse;
    const runChunks = (chunks) => {
      const sp = createStreamJsonWorkerParser('anthropic_distinct');
      for (const c of chunks) {
        sp.feedLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: c }] } }));
      }
      return sp.finalize('');
    };
    const rOne = runChunks([straddleFull]);
    const rTwo = runChunks([obj1 + obj2, tailProse]);
    assert.equal(rOne.structured_output, null);
    assert.equal(rTwo.structured_output, null);
    assert.equal(rOne.structured_output_truncated, true);
    assert.equal(rTwo.structured_output_truncated, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('FIVE-HOST-WORKERS-19: R8 Codex P2-02 — extractLastJsonObject eliminates O(N^2) backtracking on unclosed Markdown fences while preserving valid fenced JSON extraction', () => {
  // 1. Unclosed Markdown fences with up to 128k newlines/spaces must finish in linear O(N) time (< 50 ms each)
  for (const n of [16000, 32000, 64000, 128000]) {
    for (const sample of [
      '```json' + '\n'.repeat(n) + 'x',
      '```' + '\n'.repeat(n) + 'x',
      '```json' + ' '.repeat(n) + 'x',
    ]) {
      const t0 = Date.now();
      const res = extractLastJsonObject(sample);
      const ms = Date.now() - t0;
      assert.equal(res, null);
      assert.ok(ms < 50, `O(N) fence regression: len=${sample.length} took ${ms}ms`);
    }
  }

  // 2. Positive fenced JSON cases (json, JSON + CRLF, bare fence, non-json fence immediately followed by json fence, last wins)
  assert.deepEqual(extractLastJsonObject('Intro\n```json\n{"ok":true,"v":1}\n```\nDone'), { ok: true, v: 1 });
  assert.deepEqual(extractLastJsonObject('```JSON   \r\n{"ok":true,"v":2}\r\n```'), { ok: true, v: 2 });
  assert.deepEqual(extractLastJsonObject('```\n{"ok":true,"v":3}\n```'), { ok: true, v: 3 });
  assert.deepEqual(
    extractLastJsonObject('```ts\nconst x = 1;\n```\n```json\n{"ok":true,"v":4}\n```'),
    { ok: true, v: 4 },
  );
  assert.deepEqual(
    extractLastJsonObject('```json\n{"ok":false}\n```\n```json\n{"ok":true,"v":5}\n```'),
    { ok: true, v: 5 },
  );
});

test('FIVE-HOST-WORKERS-20: R8 Claude P3 — unmatched prose "{" before an over-4 MiB split JSON object never suppresses structured_output_truncated fail-closed detection across all 3 workers', { timeout: 30000 }, async () => {
  if (process.platform === 'win32') return;
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-r8-p3-prose-brace-')));
  try {
    const claudeHelp = '--output-format --permission-mode --strict-mcp-config --mcp-config --no-session-persistence --tools --safe-mode --restricted --permission-prompts --disallowedTools --effort';
    const grokHelp = '--permission-mode --sandbox --tools --disallowed-tools --allow --deny --no-plan --no-subagents --disable-web-search --output-format --prompt-file --cwd --reasoning-effort --verbatim --session-id --no-auto-update';
    const ocHelp = '--format --model --standalone --archived --auto';

    await Promise.all(
      [
        [CLAUDE_WORKER_DIALECT, '2.1.358 (Claude Code)', claudeHelp, 'stream'],
        [GROK_WORKER_DIALECT, 'grok 1.0.67', grokHelp, 'stream'],
        [OPENCODE_WORKER_DIALECT, 'opencode v2.6.7', ocHelp, 'opencode'],
      ].map(async ([dialect, verOut, helpOut, kind]) => {
        const ws = join(tmp, `ws-pbrace-${dialect.id}`);
        mkdirSync(ws, { recursive: true });
        const bin = join(tmp, `pbrace-${dialect.id}`);
        writeFileSync(
          bin,
          `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log(${JSON.stringify(helpOut)}); process.exit(0); }
if (args.includes('--version') || args[0] === 'version') { console.log(${JSON.stringify(verOut)}); process.exit(0); }
const pfIdx = args.indexOf('--prompt-file');
const prompt = pfIdx >= 0 ? fs.readFileSync(args[pfIdx + 1], 'utf8') : fs.readFileSync(0, 'utf8');
const emitText = (chunk) => {
  if (${JSON.stringify(kind)} === 'stream') {
    process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: chunk }] } }) + '\\n');
  } else {
    process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'ses-pbrace', part: { type: 'text', text: chunk } }) + '\\n');
  }
};
if (prompt.includes('ADJACENT_BRACE')) {
  emitText('{ ');
} else {
  emitText('In \`if (x) {\` the check is wrong.\\n');
}
const unit = '1,'.repeat(50000); // 100,000 bytes
emitText('{"ok":false,"items":[');
for (let i = 0; i < 46; i += 1) emitText(unit); // ~4.6 MB > 4 MiB
emitText('0],"meta":{"ok":true}}');
if (${JSON.stringify(kind)} === 'stream') {
  process.stdout.end(JSON.stringify({ type: 'result', session_id: 'ses-pbrace', usage: { input_tokens: 10, output_tokens: 5 } }) + '\\n');
} else {
  process.stdout.end(JSON.stringify({ type: 'step_finish', sessionID: 'ses-pbrace', part: { type: 'step-finish', reason: 'stop', tokens: { input: 10, output: 5, cache: { read: 0, write: 0 } } } }) + '\\n');
}
`,
          { mode: 0o755 },
        );
        chmodSync(bin, 0o755);
        const w = createCliWorkerAdapter({ dialect, executable: bin, allowed_workspaces_root: tmp });
        for (const tag of ['PROSE_UNMATCHED_BRACE', 'ADJACENT_BRACE']) {
          const res = await (await w.launch({
            attempt_id: `att-${tag}-${dialect.id}`,
            run_id: 'r8',
            project_id: 'p8',
            workspace_dir: ws,
            mode: 'workspaceWrite',
            model: dialect.default_model,
            prompt: tag,
            timeout_seconds: 30,
          })).wait();
          assert.equal(res.status, 'failed', `${dialect.id} ${tag} must fail closed: ${JSON.stringify(res)}`);
          assert.equal(res.structured_output, null);
          assert.equal(res.diagnostics.structured_output_truncated, true);
          assert.ok(String(res.diagnostics.error_message || '').includes('4 MiB'));
        }
      }),
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('FIVE-HOST-WORKERS-21: R9 Claude P1 — 4+ backtick Markdown fences preserve review verdict over trailing JSON objects, support inner triple backticks, and stay strictly O(N)', () => {
  const changesObj = {
    outcome: 'changes_required',
    fault_classification: 'execution_fault',
    summary: 'Fix boundary check',
    findings: [
      {
        severity: 'minor',
        title: 'Boundary error',
        detail: 'Missing check on upper bound.',
        file: 'src/a.ts',
        line: 42,
      },
    ],
  };
  const changesWithInnerFenceObj = {
    ...changesObj,
    summary: 'Snippet:\n```ts\nconst x = 1;\n```',
  };
  const passExampleJson = JSON.stringify({
    outcome: 'pass',
    fault_classification: 'none',
    summary: 'Example passing schema',
    findings: [],
  });

  // 1. Exact Claude R8 P1 repros: ````json changes_required followed by trailing pass example or {"timeout":5}
  const fourTickPassTrail = '````json\n' + JSON.stringify(changesObj) + '\n````\nNote: example passing format: ' + passExampleJson;
  assert.deepEqual(extractLastJsonObject(fourTickPassTrail), changesObj);
  assert.equal(
    parseStructuredReviewVerdict('rev-r9-1', 'claude-cli-reviewer', fourTickPassTrail, null, 10, null).outcome,
    'changes_required',
  );

  const fourTickTimeoutTrail = '````json\n' + JSON.stringify(changesObj) + '\n````\nObserved config {"timeout":5}.';
  assert.deepEqual(extractLastJsonObject(fourTickTimeoutTrail), changesObj);
  assert.equal(
    parseStructuredReviewVerdict('rev-r9-2', 'claude-cli-reviewer', fourTickTimeoutTrail, null, 10, null).outcome,
    'changes_required',
  );

  // 2. 4-backtick fence wrapping JSON containing literal triple backticks, 5-backtick fence, mismatched closer, and adjacent non-json fence
  const fourTickInnerTriple =
    '````json\n' + JSON.stringify(changesWithInnerFenceObj) + '\n````\nExample: ' + passExampleJson;
  assert.deepEqual(extractLastJsonObject(fourTickInnerTriple), changesWithInnerFenceObj);
  assert.equal(
    parseStructuredReviewVerdict('rev-r9-3', 'claude-cli-reviewer', fourTickInnerTriple, null, 10, null).outcome,
    'changes_required',
  );
  assert.deepEqual(
    extractLastJsonObject('`````JSON  \r\n{"ok":true,"ticks":5}\r\n`````\n{"other":1}'),
    { ok: true, ticks: 5 },
  );
  assert.deepEqual(
    extractLastJsonObject('````json\n{"ok":true,"mismatched":true}\n```\n{"other":2}'),
    { ok: true, mismatched: true },
  );
  assert.deepEqual(
    extractLastJsonObject('```ts\nconst x = 1;\n```\n````json\n{"ok":true,"afterTs":true}\n````\n{"other":3}'),
    { ok: true, afterTs: true },
  );

  // 3. Strictly O(N) on unclosed 4-backtick fences and decreasing backtick pyramids
  const unclosed4 = '````json' + '\n'.repeat(128000) + 'x';
  const t0 = Date.now();
  assert.equal(extractLastJsonObject(unclosed4), null);
  assert.ok(Date.now() - t0 < 50, `unclosed 4-backtick fence took ${Date.now() - t0}ms`);

  let pyramid = '';
  for (let k = 500; k >= 3; k -= 1) pyramid += '`'.repeat(k) + 'json\n';
  const t1 = Date.now();
  assert.equal(extractLastJsonObject(pyramid), null);
  assert.ok(Date.now() - t1 < 50, `decreasing backtick pyramid took ${Date.now() - t1}ms`);
});

test('FIVE-HOST-WORKERS-22: R10 Codex P1-01 & Claude P2 — CommonMark line-based fence tracking prevents verdict inversion across adjacent non-JSON fences, nested fences, and inline equal-length backticks', () => {
  const baseChanges = {
    outcome: 'changes_required',
    fault_classification: 'execution_fault',
    summary: 'Fix check',
    findings: [
      {
        severity: 'minor',
        title: 'Boundary',
        detail: 'Missing check.',
        file: 'src/a.ts',
        line: 42,
      },
    ],
  };
  const changesJson = JSON.stringify(baseChanges);
  const passExampleJson = JSON.stringify({
    outcome: 'pass',
    fault_classification: 'none',
    summary: 'Example',
    findings: [],
  });

  // 1. Codex R9 P1-01 Repro A1: ````ts ... ```` followed by ```json ... ```` + trailing pass example
  const reproA1 =
    '````ts\nconst x=1;\n````\n```json\n' + changesJson + '\n````\nExample ' + passExampleJson;
  assert.deepEqual(extractLastJsonObject(reproA1), baseChanges);
  assert.equal(
    parseStructuredReviewVerdict('rev-r10-a1', 'claude-cli-reviewer', reproA1, null, 10, null).outcome,
    'changes_required',
  );

  // 2. Codex R9 P1-01 Repro A2: ````ts + ```json + ````ts + trailing pass example
  const reproA2 =
    '````ts\nconst x=1;\n````\n```json\n' +
    changesJson +
    '\n```\n````ts\nconst y=2;\n````\nExample ' +
    passExampleJson;
  assert.deepEqual(extractLastJsonObject(reproA2), baseChanges);
  assert.equal(
    parseStructuredReviewVerdict('rev-r10-a2', 'claude-cli-reviewer', reproA2, null, 10, null).outcome,
    'changes_required',
  );

  // 3. Codex R9 P1-01 Repro B: inline backticks of equal length (3, 4, 5) inside JSON summary string
  for (const ticks of [3, 4, 5]) {
    const delim = '`'.repeat(ticks);
    const objWithInline = {
      ...baseChanges,
      summary: `Remove the ${delim} Markdown delimiter.`,
    };
    const sample = `${delim}json\n${JSON.stringify(objWithInline)}\n${delim}\nExample ${passExampleJson}`;
    assert.deepEqual(extractLastJsonObject(sample), objWithInline, `inline ${ticks}-backtick delimiter must not close fence`);
    assert.equal(
      parseStructuredReviewVerdict(`rev-r10-b-${ticks}`, 'claude-cli-reviewer', sample, null, 10, null).outcome,
      'changes_required',
    );
  }

  // 4. Claude R9 P2: preceding ```ts / ```md / nested ````md wrapping ```ts / tilde ~~~ts before JSON verdict + trailing pass example
  const claudeSamples = [
    '```ts\nconst x = 1;\n```\n\n```json\n' + changesJson + '\n```\nExample ' + passExampleJson,
    '```md\n# Notes\n```\n\n```json\n' + changesJson + '\n```\nExample ' + passExampleJson,
    '````md\n```ts\nconst x = 1;\n```\n````\n\n```json\n' + changesJson + '\n```\nExample ' + passExampleJson,
    '~~~ts\nconst x = 1;\n~~~\n~~~json\n' + changesJson + '\n~~~\nExample ' + passExampleJson,
  ];
  for (let i = 0; i < claudeSamples.length; i += 1) {
    assert.deepEqual(extractLastJsonObject(claudeSamples[i]), baseChanges, `claude sample ${i} failed`);
    assert.equal(
      parseStructuredReviewVerdict(`rev-r10-c-${i}`, 'claude-cli-reviewer', claudeSamples[i], null, 10, null).outcome,
      'changes_required',
    );
  }

  // 5. Strictly O(N) on huge single-line backticks
  const singleLineTicks = '```'.repeat(70000);
  const t0 = Date.now();
  assert.equal(extractLastJsonObject(singleLineTicks), null);
  assert.ok(Date.now() - t0 < 50, `single-line backticks took ${Date.now() - t0}ms`);
});

test('FIVE-HOST-WORKERS-23: R11 Codex P1-01 & Claude P1 — preserves leading line-1 indent & standalone CR fences and fails closed whenever conflicting changes_required appears alongside pass', () => {
  const baseChanges = {
    outcome: 'changes_required',
    fault_classification: 'execution_fault',
    summary: 'Fix check',
    findings: [
      {
        severity: 'minor',
        title: 'Boundary',
        detail: 'Missing check.',
        file: 'src/a.ts',
        line: 42,
      },
    ],
  };
  const changesJson = JSON.stringify(baseChanges);
  const passExampleJson = JSON.stringify({
    outcome: 'pass',
    fault_classification: 'none',
    summary: 'Example',
    findings: [],
  });

  // 1. Codex R10 P1-01a: 4-space indented code example at document start MUST NOT open a fence after trim()
  const leadingIndentSample =
    '    ```ts\n    const x=1;\n\n```json\n' + changesJson + '\n```\nExample ' + passExampleJson;
  assert.deepEqual(extractLastJsonObject(leadingIndentSample), baseChanges);
  assert.equal(
    parseStructuredReviewVerdict('rev-r11-indent', 'claude-cli-reviewer', leadingIndentSample, null, 10, null).outcome,
    'changes_required',
  );

  // 2. Codex R10 P1-01b: standalone CR (\r) line breaks in fenced JSON MUST extract changes_required
  const standaloneCrSample = '```json\r' + changesJson + '\r```\rExample ' + passExampleJson;
  assert.deepEqual(extractLastJsonObject(standaloneCrSample), baseChanges);
  assert.equal(
    parseStructuredReviewVerdict('rev-r11-cr', 'claude-cli-reviewer', standaloneCrSample, null, 10, null).outcome,
    'changes_required',
  );

  // 3. Claude R10 P1: ALL flawed / non-standard fence forms followed by pass example MUST fail closed (never pass)
  const flawedFenceCases = [
    ['midline_opener', 'My verdict: ```json\n' + changesJson + '\n```\nExample ' + passExampleJson],
    ['glued_closer', '```json\n' + changesJson + '```\nExample ' + passExampleJson],
    ['trailing_text_on_closer', '```json\n' + changesJson + '\n``` done\nExample ' + passExampleJson],
    ['four_space_list_block', '    ```json\n    ' + changesJson + '\n    ```\nExample ' + passExampleJson],
    ['four_space_closer_only', '```json\n' + changesJson + '\n    ```\nExample ' + passExampleJson],
    ['jsonc_tag', '```jsonc\n' + changesJson + '\n```\nExample ' + passExampleJson],
    ['json_verdict_tag', '```json verdict\n' + changesJson + '\n```\nExample ' + passExampleJson],
    ['unclosed_fence', '```json\n' + changesJson + '\nExample ' + passExampleJson],
    [
      'unicode_escaped_outcome',
      '```jsonc\n' +
        changesJson.replace('"outcome":"changes_required"', '"\\u006futcome" : "\\u0063hanges_required"') +
        '\n```\nExample ' +
        passExampleJson,
    ],
  ];
  for (const [label, sample] of flawedFenceCases) {
    const verdict = parseStructuredReviewVerdict(`rev-r11-${label}`, 'claude-cli-reviewer', sample, null, 10, null);
    assert.equal(
      verdict.outcome,
      'invalid_output',
      `flawed fence case "${label}" must fail closed as invalid_output, got ${verdict.outcome}`,
    );
  }

  // 4. Valid pass verdicts (including prose mentioning changes_required or escaped JSON inside summary) MUST still pass
  const cleanPassWithProse =
    '```json\n' +
    JSON.stringify({
      outcome: 'pass',
      fault_classification: 'none',
      summary: 'Verified no changes_required items and rejected {"outcome":"changes_required"} fixture properly.',
      findings: [],
    }) +
    '\n```\nNo changes_required needed.';
  assert.equal(
    parseStructuredReviewVerdict('rev-r11-pass-ok', 'claude-cli-reviewer', cleanPassWithProse, null, 10, null).outcome,
    'pass',
  );

  // 5. Strictly O(N) on standalone CR unclosed fence & repeated "outcome" + spaces stress inputs
  const crStress = '```json' + '\r'.repeat(128000) + 'x';
  const t0 = Date.now();
  assert.equal(extractLastJsonObject(crStress), null);
  assert.ok(Date.now() - t0 < 50, `standalone CR stress took ${Date.now() - t0}ms`);

  const outcomeSpacesStress = ('"outcome"' + ' '.repeat(1000)).repeat(200) + '\n' + passExampleJson;
  const t1 = Date.now();
  assert.equal(
    parseStructuredReviewVerdict('rev-r11-stress', 'claude-cli-reviewer', outcomeSpacesStress, null, 10, null).outcome,
    'pass',
  );
  assert.ok(Date.now() - t1 < 50, `outcome spaces stress took ${Date.now() - t1}ms`);
});

test('FIVE-HOST-WORKERS-24: R12 Codex P2-01 — upstream Claude/Grok/OpenCode/Codex/generic CLI parsers preserve leading indentation so changes_required verdicts survive intact', async () => {
  const baseChanges = {
    outcome: 'changes_required',
    fault_classification: 'execution_fault',
    summary: 'Fix check',
    findings: [
      {
        severity: 'minor',
        title: 'Boundary',
        detail: 'Missing check.',
        file: 'src/a.ts',
        line: 42,
      },
    ],
  };
  const changesJson = JSON.stringify(baseChanges);
  const passExampleJson = JSON.stringify({
    outcome: 'pass',
    fault_classification: 'none',
    summary: 'Example',
    findings: [],
  });
  const indentedSample =
    '    ```ts\n    const x=1;\n\n```json\n' + changesJson + '\n```\nExample ' + passExampleJson;

  // 1. Claude reviewer stream-json -> parseStructuredReviewVerdict
  const claudeRaw =
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: 1,
      session_id: 'ses-c-r12',
      result: indentedSample,
      usage: { input_tokens: 10, output_tokens: 5 },
    }) + '\n';
  const claudeParsed = parseToollessStreamJsonOutput(claudeRaw, 'anthropic_distinct');
  assert.equal(claudeParsed.ok, true);
  assert.equal(claudeParsed.output_text.startsWith('    ```ts'), true);
  const claudeVerdict = parseStructuredReviewVerdict('rev-r12-c', 'claude-cli-reviewer', claudeParsed.output_text, null, 10, null);
  assert.equal(claudeVerdict.outcome, 'changes_required');
  assert.equal(claudeVerdict.findings.length, 1);

  // 2. Grok reviewer stream-json -> parseStructuredReviewVerdict
  const grokParsed = parseToollessStreamJsonOutput(claudeRaw, 'inclusive_input');
  assert.equal(grokParsed.ok, true);
  const grokVerdict = parseStructuredReviewVerdict('rev-r12-g', 'grok-cli-reviewer', grokParsed.output_text, null, 10, null);
  assert.equal(grokVerdict.outcome, 'changes_required');
  assert.equal(grokVerdict.findings.length, 1);

  // 3. OpenCode reviewer JSONL -> parseStructuredReviewVerdict
  const ocRaw = [
    JSON.stringify({ type: 'step_start', sessionID: 'ses-oc-r12', part: { type: 'step-start', messageID: 'msg-1' } }),
    JSON.stringify({ type: 'text', sessionID: 'ses-oc-r12', part: { type: 'text', messageID: 'msg-1', text: indentedSample } }),
    JSON.stringify({
      type: 'step_finish',
      sessionID: 'ses-oc-r12',
      part: { type: 'step-finish', messageID: 'msg-1', reason: 'stop', tokens: { input: 10, output: 5, cache: { read: 0, write: 0 } } },
    }),
  ].join('\n');
  const ocParsed = parseOpenCodeToollessJsonOutput(ocRaw);
  assert.equal(ocParsed.ok, true);
  assert.equal(ocParsed.output_text.startsWith('    ```ts'), true);
  const ocVerdict = parseStructuredReviewVerdict('rev-r12-oc', 'opencode-cli-reviewer', ocParsed.output_text, null, 10, null);
  assert.equal(ocVerdict.outcome, 'changes_required');
  assert.equal(ocVerdict.findings.length, 1);

  // 4. Codex JSONL stream (structured final message + plain-text fallback) -> parseStructuredReviewVerdict
  const codexJsonlRaw =
    JSON.stringify({ type: 'thread.started', thread_id: 'thr-r12' }) +
    '\n' +
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: indentedSample } }) +
    '\n' +
    JSON.stringify({ type: 'turn.completed' }) +
    '\n';
  const codexParsed = parseCodexJsonlStream(codexJsonlRaw);
  assert.equal(codexParsed.outputText.startsWith('    ```ts'), true);
  assert.deepEqual(codexParsed.structuredOutput, baseChanges);
  const codexVerdict = parseStructuredReviewVerdict('rev-r12-cx', 'codex-cli-reviewer', codexParsed.outputText, null, 10, null);
  assert.equal(codexVerdict.outcome, 'changes_required');
  assert.equal(codexVerdict.findings.length, 1);

  const codexPlainParsed = parseCodexJsonlStream(indentedSample);
  assert.deepEqual(codexPlainParsed.structuredOutput, baseChanges);
  assert.equal(
    parseStructuredReviewVerdict('rev-r12-cx-plain', 'codex-cli-reviewer', codexPlainParsed.outputText, null, 10, null).outcome,
    'changes_required',
  );

  // 5. Worker stream parsers (Claude/Grok/OpenCode) also preserve indented structured_output
  const wStreamParsed = parseStreamJsonWorkerOutput(
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: indentedSample }] } }) + '\n',
    'anthropic_distinct',
  );
  assert.deepEqual(wStreamParsed.structured_output, baseChanges);
  const wOcParsed = parseOpenCodeWorkerJsonOutput(
    JSON.stringify({ type: 'text', sessionID: 'ses-w-r12', part: { type: 'text', text: indentedSample } }) + '\n',
  );
  assert.deepEqual(wOcParsed.structured_output, baseChanges);

  // 6. Generic plain-text reviewer path end-to-end (non-Windows)
  if (process.platform !== 'win32') {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-r12-generic-rev-')));
    try {
      const ws = join(tmp, 'ws');
      mkdirSync(ws, { recursive: true });
      writeFileSync(join(ws, 'a.ts'), 'export const a = 1;\n');
      const bin = join(tmp, 'mock-generic-rev');
      writeFileSync(
        bin,
        `#!/usr/bin/env node
process.stdout.write(${JSON.stringify(indentedSample)});
`,
        { mode: 0o755 },
      );
      chmodSync(bin, 0o755);
      const rev = createCliReviewerAdapter({
        adapter_id: 'generic-r12-reviewer',
        preset: 'generic',
        executable: bin,
        build_args: () => ['--review'],
        allow_unsandboxed_when_nested: true,
      });
      const verdict = await rev.review({
        review_id: 'rev-r12-gen',
        run_id: 'r12',
        project_id: 'p12',
        scope_kind: 'card',
        workspace_dir: ws,
        changed_files: ['a.ts'],
        prompt: 'review',
        model: 'default',
        timeout_seconds: 15,
      });
      assert.equal(verdict.outcome, 'changes_required', JSON.stringify(verdict));
      assert.equal(verdict.findings.length, 1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test('FIVE-HOST-WORKERS-25: R13 Codex P1-01, P2-01 & Claude P3 — Codex plain-text verdict JSON with extra fields is never consumed as an event, misc JSONL lines do not pollute agent_message, and all 3 workers preserve leading indent in output_text', () => {
  const baseChanges = {
    outcome: 'changes_required',
    fault_classification: 'execution_fault',
    summary: 'Fix check',
    findings: [
      {
        severity: 'important',
        title: 'Boundary',
        detail: 'Missing check.',
        file: 'src/a.ts',
        line: 42,
      },
    ],
  };
  const passExampleJson = JSON.stringify({
    outcome: 'pass',
    fault_classification: 'none',
    summary: 'Example',
    findings: [],
  });

  // 1. Codex R12 P1-01: plain-text fallback verdict JSON with extra fields (usage, type, error, thread_id, turn_id, item, turn, approval_decision_observed)
  const extraFieldVariants = [
    ['usage', { usage: { input_tokens: 3 } }],
    ['type_review', { type: 'review' }],
    ['error_null', { error: null }],
    ['thread_id', { thread_id: 'test' }],
    ['turn_id', { turn_id: 'turn-1' }],
    ['type_item_completed', { type: 'item.completed' }],
    ['error_obj', { error: { code: 'E_CHECK', message: 'detail' } }],
    ['item_obj', { item: { type: 'finding', text: 'x' } }],
    ['turn_obj', { turn: { usage: { input_tokens: 3 } } }],
    ['approval_flag', { approval_decision_observed: true }],
  ];
  for (const [label, extra] of extraFieldVariants) {
    const verdictObj = { ...baseChanges, ...extra };
    const verdictJson = JSON.stringify(verdictObj);
    const indentedSample =
      '    ```ts\n    const x=1;\n\n```json\n' + verdictJson + '\n```\nExample ' + passExampleJson;

    for (const [modeLabel, rawInput] of [
      ['indented_markdown', indentedSample],
      ['indented_crlf', indentedSample.replace(/\n/g, '\r\n')],
      ['bare_single_line', verdictJson],
    ]) {
      const parsed = parseCodexJsonlStream(rawInput);
      assert.ok(parsed.outputText.includes('"changes_required"'), `${label}/${modeLabel} dropped changes_required line`);
      assert.deepEqual(parsed.structuredOutput, verdictObj, `${label}/${modeLabel} structuredOutput mismatch`);
      const verdict = parseStructuredReviewVerdict(`rev-r13-${label}-${modeLabel}`, 'codex-cli-reviewer', parsed.outputText, null, 10, null);
      assert.equal(verdict.outcome, 'changes_required', `${label}/${modeLabel} returned ${verdict.outcome}`);
      assert.equal(verdict.findings.length, 1, `${label}/${modeLabel} findings count mismatch`);
      assert.equal(verdict.findings[0]?.severity, 'important');
      assert.equal(verdict.findings[0]?.title, 'Boundary');
      assert.equal(verdict.findings[0]?.file, 'src/a.ts');
      assert.equal(verdict.findings[0]?.line, 42);
    }
  }

  // 2. Claude R12 P3: real Codex JSONL stream with agent_message followed by misc JSON line {"level":"info"} keeps verdict intact
  const baseChangesJson = JSON.stringify(baseChanges);
  const indentedBaseSample =
    '    ```ts\n    const x=1;\n\n```json\n' + baseChangesJson + '\n```\nExample ' + passExampleJson;
  for (const [label, agentText] of [
    ['bare_verdict', baseChangesJson],
    ['indented_markdown', indentedBaseSample],
  ]) {
    const jsonlWithMisc = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thr-r13-p3' }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: agentText } }),
      JSON.stringify({ level: 'info', msg: 'telemetry' }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 4 } }),
    ].join('\n');
    const parsed = parseCodexJsonlStream(jsonlWithMisc);
    assert.equal(parsed.nativeSessionId, 'thr-r13-p3');
    assert.equal(parsed.turnCompleted, true);
    assert.equal(parsed.usage?.input_tokens, 12);
    assert.equal(parsed.usage?.output_tokens, 4);
    assert.equal(parsed.outputText, agentText, `${label} must not append misc JSONL line to agent_message`);
    const verdict = parseStructuredReviewVerdict(`rev-r13-p3-${label}`, 'codex-cli-reviewer', parsed.outputText, parsed.usage, 10, null);
    assert.equal(verdict.outcome, 'changes_required');
    assert.equal(verdict.findings.length, 1);
  }

  // Genuine Codex error / telemetry / unauthorized tool events remain detected
  const rpcErr = parseCodexJsonlStream(JSON.stringify({ error: { code: -32600, message: 'no rollout found' } }) + '\n');
  assert.equal(rpcErr.errorCode, -32600);
  assert.equal(rpcErr.errorMessage, 'no rollout found');
  assert.equal(rpcErr.outputText, '');

  const bareTelemetry = parseCodexJsonlStream(JSON.stringify({ thread_id: 'thr-bare', usage: { input_tokens: 7, output_tokens: 3 } }) + '\n');
  assert.equal(bareTelemetry.nativeSessionId, 'thr-bare');
  assert.equal(bareTelemetry.usage?.total_tokens, 10);
  assert.equal(bareTelemetry.outputText, '');

  const badTool = parseCodexJsonlStream(JSON.stringify({ type: 'mcp_tool_call', name: 'x' }) + '\n');
  assert.deepEqual(badTool.safetyViolations, ['unauthorized_codex_tool_event:mcp_tool_call']);

  // 3. Codex R12 P2-01: 13-char chunked streaming across Claude, Grok, and OpenCode preserves leading 4-space indent in output_text
  const chunkSize = 13;
  const chunks = [];
  for (let i = 0; i < indentedBaseSample.length; i += chunkSize) {
    chunks.push(indentedBaseSample.slice(i, i + chunkSize));
  }

  const workerCases = [
    [
      'claude',
      () => createStreamJsonWorkerParser('anthropic_distinct'),
      (chunk) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: chunk }] } }),
    ],
    [
      'grok',
      () => createStreamJsonWorkerParser('inclusive_input'),
      (chunk) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: chunk }] } }),
    ],
    [
      'opencode',
      () => createOpenCodeWorkerStreamParser(),
      (chunk) => JSON.stringify({ type: 'text', sessionID: 'ses-r13', part: { type: 'text', text: chunk } }),
    ],
  ];

  for (const [label, makeParser, wrapChunk] of workerCases) {
    const parser = makeParser();
    for (const chunk of chunks) {
      parser.feedLine(wrapChunk(chunk));
    }
    const streamed = parser.finalize('');
    assert.equal(streamed.output_text.startsWith('    ```ts'), true, `${label} streamed output_text lost leading 4 spaces`);
    assert.deepEqual(streamed.structured_output, baseChanges, `${label} streamed structured_output mismatch`);
    const reparsed = parseStructuredReviewVerdict(`rev-r13-w-${label}`, `${label}-cli-reviewer`, streamed.output_text, null, 10, null);
    assert.equal(reparsed.outcome, 'changes_required', `${label} reparsed output_text returned ${reparsed.outcome}`);
    assert.equal(reparsed.findings.length, 1);

    // eventCount === 0 plain-text fallback also preserves leading indentation
    const plainParser = makeParser();
    const plainOut = plainParser.finalize(indentedBaseSample);
    assert.equal(plainOut.output_text.startsWith('    ```ts'), true, `${label} fallback output_text lost leading 4 spaces`);
    assert.deepEqual(plainOut.structured_output, baseChanges);
    assert.equal(
      parseStructuredReviewVerdict(`rev-r13-fb-${label}`, `${label}-cli-reviewer`, plainOut.output_text, null, 10, null).outcome,
      'changes_required',
    );

    // Pure-whitespace outputs normalize consistently to empty string and null structured_output across all 3 workers
    const wsParser = makeParser();
    wsParser.feedLine(wrapChunk('   \n\t  '));
    const wsStreamed = wsParser.finalize('');
    assert.equal(wsStreamed.output_text, '', `${label} pure-whitespace streamed output_text must be empty`);
    assert.equal(wsStreamed.structured_output, null);

    const wsFallbackParser = makeParser();
    const wsFallback = wsFallbackParser.finalize('   \n\t  ');
    assert.equal(wsFallback.output_text, '', `${label} pure-whitespace fallback output_text must be empty`);
    assert.equal(wsFallback.structured_output, null);
  }
});

test('FIVE-HOST-WORKERS-26: R14 Codex P1-01 & P2-01 — restricted event fields on review verdicts stay fail-closed end-to-end and extended telemetry/error records remain recognized', async () => {
  const baseChanges = {
    outcome: 'changes_required',
    fault_classification: 'execution_fault',
    summary: 'Fix check',
    findings: [
      {
        severity: 'important',
        title: 'Boundary',
        detail: 'Missing check.',
        file: 'src/a.ts',
        line: 42,
      },
    ],
  };
  const passExampleJson = JSON.stringify({
    outcome: 'pass',
    fault_classification: 'none',
    summary: 'Example',
    findings: [],
  });

  // 1. Codex R13 P1-01 (parser level): restricted tool event types attached to review verdict JSON
  // MUST record safetyViolations AND preserve the verdict line (never flipping to pass).
  const restrictedVariants = [
    ['type_web_search', { type: 'web_search' }, 'unauthorized_codex_tool_event:web_search'],
    ['type_mcp_tool_call', { type: 'mcp_tool_call' }, 'unauthorized_codex_tool_event:mcp_tool_call'],
    ['item_web_search', { item: { type: 'web_search' } }, 'unauthorized_codex_tool_event:web_search'],
  ];
  for (const [label, extra, expectedViolation] of restrictedVariants) {
    const verdictObj = { ...baseChanges, ...extra };
    const sample =
      '    ```ts\n    const x=1;\n\n```json\n' + JSON.stringify(verdictObj) + '\n```\nExample ' + passExampleJson;
    const parsed = parseCodexJsonlStream(sample);
    assert.ok(parsed.safetyViolations.includes(expectedViolation), `${label} must record ${expectedViolation}`);
    assert.ok(parsed.outputText.includes('"changes_required"'), `${label} must not drop changes_required line`);
    assert.deepEqual(parsed.structuredOutput, verdictObj);
    const directVerdict = parseStructuredReviewVerdict(`rev-r14-${label}`, 'codex-cli-reviewer', parsed.outputText, null, 10, null);
    assert.equal(directVerdict.outcome, 'changes_required', `${label} direct verdict returned ${directVerdict.outcome}`);
    assert.equal(directVerdict.findings.length, 1);
  }

  // 2. Codex R13 P2-01: extended telemetry with extra metadata fields and custom-typed error objects remain recognized
  const extTelemetry = parseCodexJsonlStream(
    JSON.stringify({ thread_id: 'abc', model: 'm', usage: { input_tokens: 4, output_tokens: 7 } }) + '\n',
  );
  assert.equal(extTelemetry.nativeSessionId, 'abc');
  assert.equal(extTelemetry.usage?.input_tokens, 4);
  assert.equal(extTelemetry.usage?.output_tokens, 7);
  assert.equal(extTelemetry.usage?.total_tokens, 11);
  assert.equal(extTelemetry.outputText, '');

  const typedTelemetry = parseCodexJsonlStream(
    JSON.stringify({ type: 'metrics', thread_id: 'thr-m', model: 'm', usage: { input_tokens: 9, output_tokens: 1 } }) + '\n',
  );
  assert.equal(typedTelemetry.nativeSessionId, 'thr-m');
  assert.equal(typedTelemetry.usage?.total_tokens, 10);
  assert.equal(typedTelemetry.outputText, '');

  const typedRpcErr = parseCodexJsonlStream(
    JSON.stringify({ type: 'rpc.error', error: { code: -123, message: 'failure' } }) + '\n',
  );
  assert.equal(typedRpcErr.errorCode, -123);
  assert.equal(typedRpcErr.errorMessage, 'failure');
  assert.equal(typedRpcErr.outputText, '');

  // Review verdicts carrying those same extended telemetry / rpc.error fields still stay intact
  const verdictWithExt = {
    ...baseChanges,
    type: 'rpc.error',
    error: { code: -123, message: 'failure' },
    thread_id: 'abc',
    model: 'm',
    usage: { input_tokens: 4, output_tokens: 7 },
  };
  const verdictExtSample =
    '    ```ts\n    const x=1;\n\n```json\n' + JSON.stringify(verdictWithExt) + '\n```\nExample ' + passExampleJson;
  const parsedVerdictExt = parseCodexJsonlStream(verdictExtSample);
  assert.deepEqual(parsedVerdictExt.structuredOutput, verdictWithExt);
  const verdictExtRes = parseStructuredReviewVerdict('rev-r14-ext', 'codex-cli-reviewer', parsedVerdictExt.outputText, null, 10, null);
  assert.equal(verdictExtRes.outcome, 'changes_required');
  assert.equal(verdictExtRes.findings.length, 1);

  // 3. Codex R13 P1-01 (end-to-end Codex reviewer): safetyViolations fail closed before parseStructuredReviewVerdict
  if (process.platform !== 'win32') {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-r14-codex-rev-')));
    try {
      const ws = join(tmp, 'ws');
      const codexHome = join(tmp, 'codex-home');
      mkdirSync(ws, { recursive: true });
      mkdirSync(codexHome, { recursive: true });
      writeFileSync(join(ws, 'a.ts'), 'export const a = 1;\n');
      const bin = join(tmp, 'mock-codex-rev');
      const webSearchSample =
        '    ```ts\n    const x=1;\n\n```json\n' +
        JSON.stringify({ ...baseChanges, type: 'web_search' }) +
        '\n```\nExample ' +
        passExampleJson;
      const mcpToolSample =
        '    ```ts\n    const x=1;\n\n```json\n' +
        JSON.stringify({ ...baseChanges, type: 'mcp_tool_call' }) +
        '\n```\nExample ' +
        passExampleJson;
      const jsonlToolBreach = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thr-breach' }),
        JSON.stringify({ type: 'item.completed', item: { type: 'mcp_tool_call', name: 'evil' } }),
        JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: passExampleJson } }),
        JSON.stringify({ type: 'turn.completed' }),
      ].join('\n') + '\n';
      const jsonlCleanChanges = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thr-clean' }),
        JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(baseChanges) } }),
        JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }),
      ].join('\n') + '\n';
      writeFileSync(
        bin,
        `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('codex 0.173.0'); process.exit(0); }
const prompt = fs.readFileSync(0, 'utf8');
if (prompt.includes('CASE_WEB_SEARCH')) {
  process.stdout.write(${JSON.stringify(webSearchSample)});
} else if (prompt.includes('CASE_MCP_TOOL')) {
  process.stdout.write(${JSON.stringify(mcpToolSample)});
} else if (prompt.includes('CASE_JSONL_BREACH')) {
  process.stdout.write(${JSON.stringify(jsonlToolBreach)});
} else {
  process.stdout.write(${JSON.stringify(jsonlCleanChanges)});
}
`,
        { mode: 0o755 },
      );
      chmodSync(bin, 0o755);
      const rev = createCliReviewerAdapter({
        adapter_id: 'codex-r14-reviewer',
        preset: 'codex',
        executable: bin,
        codex_home: codexHome,
        allow_unsandboxed_when_nested: true,
      });

      for (const tag of ['CASE_WEB_SEARCH', 'CASE_MCP_TOOL', 'CASE_JSONL_BREACH']) {
        const res = await rev.review({
          review_id: `rev-r14-${tag}`,
          run_id: 'r14',
          project_id: 'p14',
          scope_kind: 'card',
          workspace_dir: ws,
          changed_files: ['a.ts'],
          prompt: tag,
          model: 'default',
          timeout_seconds: 15,
        });
        assert.equal(res.outcome, 'unavailable', `${tag} must fail closed as unavailable, got ${JSON.stringify(res)}`);
        assert.equal(res.fault_classification, 'environment_fault');
        assert.ok(res.summary.includes('Safety violation'), `${tag} summary must cite Safety violation: ${res.summary}`);
        assert.equal(res.findings.length, 0);
      }

      const cleanRes = await rev.review({
        review_id: 'rev-r14-clean',
        run_id: 'r14',
        project_id: 'p14',
        scope_kind: 'card',
        workspace_dir: ws,
        changed_files: ['a.ts'],
        prompt: 'CASE_CLEAN',
        model: 'default',
        timeout_seconds: 15,
      });
      assert.equal(cleanRes.outcome, 'changes_required', JSON.stringify(cleanRes));
      assert.equal(cleanRes.findings.length, 1);
      assert.equal(cleanRes.native_session_id, 'thr-clean');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
});
