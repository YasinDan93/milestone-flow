import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
