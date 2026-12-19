import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import {
  requireSupportedCapability,
  validateAdapterManifest,
  validateWorkerLaunchRequest,
  type AdapterEnvironmentProbe,
  type AdapterManifest,
  type ObservedUsage,
  type WorkerAdapter,
  type WorkerCancelResult,
  type WorkerHandle,
  type WorkerLaunchRequest,
  type WorkerResult,
} from '../../domain/execution/adapters.ts';
import { ProtocolError } from '../../protocol/errors.ts';
import {
  inspectProcessBirth,
  matchesPersistedProcessIdentity,
  type PersistedProcessIdentity,
} from '../../application/process-identity.ts';
import { runtimeJsExecEnv, runtimeJsExecPrefixArgs } from '../../platform/contracts/process.ts';
import { drainDetachedProbeProcessGroup } from '../shared/cli-qualification-core.ts';
import { workerEnvironment } from '../../application/verification-policy.ts';
import { resolveCodexExecutable } from './codex-worker-config.ts';

import {
  DEFAULT_MAX_OUTPUT_BYTES,
  discoverCodexMcpServerNames,
  formatCodexMcpDisableFlag,
  probeExecutableVersion,
} from './codex-worker-config.ts';
import {
  discoverCodexCliSurface,
  probeCodexBehavioralCapabilities,
  readBoundCodexBehaviorReceipt,
  writeBoundCodexBehaviorReceipt,
  type CodexBehavioralProbeResult,
  type CodexBehaviorReceipt,
  type CodexQualificationMeterHooks,
} from './codex-worker-receipts.ts';
import { DEFAULT_DISABLED_FEATURES } from './codex-worker-runtime.ts';
import {
  inspectCodexSessionRolloutPolicyBlock,
  parseCodexJsonlStream,
  terminateProcessTree,
} from './codex-worker-parsing.ts';

export async function qualifyCodexExecutable(input: {
  executable: string;
  meter: CodexQualificationMeterHooks;
  qualification_root?: string | null;
  qualification_run_id?: string | null;
  approval_id?: string | null;
  codex_home?: string;
  env?: NodeJS.ProcessEnv;
  model?: string;
  timeout_ms?: number;
  disable_features?: string[];
}): Promise<{
  receipt: CodexBehaviorReceipt;
  probe: CodexBehavioralProbeResult;
  receipt_path: string | null;
  metered_calls: number;
}> {
  if (!input.meter || typeof input.meter.admitCall !== 'function' || typeof input.meter.settleCall !== 'function') {
    throw new ProtocolError('FORBIDDEN', 'qualifyCodexExecutable requires explicit authorized metering hooks.');
  }

  const realExe = realpathSync(input.executable);
  const st = lstatSync(realExe);
  if (!st.isFile() || (st.mode & 0o111) === 0) {
    throw new ProtocolError('INVALID_ARGUMENT', `Qualification target is not an executable file: ${realExe}`);
  }
  const exeSha256 = createHash('sha256').update(readFileSync(realExe)).digest('hex');
  const baseEnv = workerEnvironment(input.env ?? process.env);
  if (input.codex_home) baseEnv.CODEX_HOME = input.codex_home;

  const surface = discoverCodexCliSurface(realExe, baseEnv);
  const observedVersion = surface.versionLine ?? 'unknown';
  const reservationIds: string[] = [];
  let meteredCalls = 0;

  if (!surface.discoveryOk) {
    const failedReceipt: CodexBehaviorReceipt = {
      version: 2,
      executable_path: realExe,
      executable_sha256: exeSha256,
      observed_version: observedVersion,
      approval_behavior_verified: false,
      same_thread_behavior_verified: false,
      supervisor_behavior_verified: false,
      approval_evidence: {
        policy_applied: 'none',
        evidence_source: 'none',
        decision_observed: false,
        host_decision_observed: false,
        controlled_policy_outcome_observed: false,
        id_only: false,
      },
      same_thread_evidence: {
        initial_thread_id: '',
        resumed_thread_id: '',
        resumed_successfully: false,
        error_code: 'DISCOVERY_FAILED',
      },
      supervisor_evidence: {
        launched_pid: 0,
        normal_exit_observed: false,
        process_tree_supervision_verified: false,
        supervised_exit_verified: false,
      },
      metered_reservation_ids: [],
      verified_at: new Date().toISOString(),
      method: 'authorized_metered_qualification',
    };
    return {
      receipt: failedReceipt,
      probe: probeCodexBehavioralCapabilities(realExe, baseEnv, { behaviorReceipt: failedReceipt, skipCache: true }),
      receipt_path: null,
      metered_calls: 0,
    };
  }

  const timeoutMs = Math.max(3000, input.timeout_ms ?? 45_000);
  const scratchDir = realpathSync(mkdtempSync(join(tmpdir(), 'mf-codex-qual-auth-')));
  const runSupervisedTurn = async (
    argv: string[],
    prompt: string,
  ): Promise<{
    pid: number;
    exitCode: number | null;
    timedOut: boolean;
    stdout: string;
    stderr: string;
  }> => {
    return await new Promise((resolveRun) => {
      const child = spawn(realExe, argv, {
        cwd: scratchDir,
        env: baseEnv,
        detached: process.platform !== 'win32',
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const pid = child.pid ?? 0;
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let timedOut = false;
      let done = false;
      child.stdout?.on('data', (c: Buffer) => outChunks.push(c));
      child.stderr?.on('data', (c: Buffer) => errChunks.push(c));
      const timer = setTimeout(() => {
        if (!done) {
          timedOut = true;
          void terminateProcessTree(pid);
        }
      }, timeoutMs);
      timer.unref();
      const finish = (code: number | null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolveRun({
          pid,
          exitCode: code,
          timedOut,
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: Buffer.concat(errChunks).toString('utf8'),
        });
      };
      child.once('error', () => finish(1));
      child.once('close', (code) => finish(code));
      child.stdin?.end(prompt);
    });
  };

/** Zero-model-call local process-tree supervision verification: spawns a detached child + grandchild
 * with identical process-group semantics as worker launches, verifies grandchild is alive, invokes
 * `terminateProcessTree`, and verifies BOTH child and grandchild exit cleanly (B2)! */
async function verifyLocalProcessTreeSupervision(
  inspectFn: typeof inspectProcessBirth = inspectProcessBirth,
): Promise<boolean> {
  const probeDir = realpathSync(mkdtempSync(join(tmpdir(), 'mf-sup-probe-')));
  const pidFile = join(probeDir, 'gc.pid');
  const pidTmp = `${pidFile}.tmp`;
  const requireBirth = process.platform !== 'win32';
  const safeInspect = (pid: number): ReturnType<typeof inspectProcessBirth> => {
    try {
      return inspectFn(pid, null);
    } catch {
      return { identity: null, absent: false, unverified: true };
    }
  };
  let childRef: ReturnType<typeof spawn> | null = null;
  let childPid = 0;
  let gcPid = 0;
  let childBirth: PersistedProcessIdentity | null = null;
  let gcBirth: PersistedProcessIdentity | null = null;
  let gcDead = false;
  let birthInspectFailed = false;
  let childDrained = false;
  const trySafeKillGrandchild = (): void => {
    if (gcDead || !(Number.isSafeInteger(gcPid) && gcPid > 1)) return;
    if (requireBirth) {
      if (!gcBirth) return;
      const observed = safeInspect(gcPid);
      if (observed.absent) {
        gcDead = true;
        return;
      }
      if (observed.unverified || !observed.identity || !matchesPersistedProcessIdentity(observed.identity, gcBirth)) {
        return;
      }
    }
    try {
      process.kill(gcPid, 'SIGKILL');
    } catch {
      /* ignore ESRCH */
    }
    gcDead = true;
  };
  try {
    const prefixArgs = runtimeJsExecPrefixArgs();
    const gcArgv = [...prefixArgs, '-e', 'setTimeout(() => process.exit(0), 15000); setInterval(() => {}, 1000);'];
    const child = spawn(
      process.execPath,
      [
        ...prefixArgs,
        '-e',
        `const fs = require('node:fs');
const { spawn } = require('node:child_process');
setTimeout(() => process.exit(0), 15000);
const gc = spawn(process.execPath, ${JSON.stringify(gcArgv)}, { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(pidTmp)}, String(gc.pid));
fs.renameSync(${JSON.stringify(pidTmp)}, ${JSON.stringify(pidFile)});
setInterval(() => {}, 1000);`,
      ],
      {
        cwd: probeDir,
        env: runtimeJsExecEnv(),
        detached: process.platform !== 'win32',
        shell: false,
        stdio: 'ignore',
      },
    );
    childRef = child;
    childPid = child.pid ?? 0;
    if (!Number.isSafeInteger(childPid) || childPid <= 1) return false;
    child.unref();
    childBirth = safeInspect(childPid).identity;
    if (requireBirth && !childBirth) {
      birthInspectFailed = true;
      return false;
    }
    const waitDeadline = Date.now() + 3000;
    while (Date.now() < waitDeadline) {
      if (existsSync(pidFile)) {
        const parsed = Number(readFileSync(pidFile, 'utf8').trim());
        if (Number.isSafeInteger(parsed) && parsed > 1) {
          gcPid = parsed;
          gcBirth = safeInspect(gcPid).identity;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    if (gcPid > 1 && requireBirth && !gcBirth) {
      birthInspectFailed = true;
      return false;
    }
    if (!(Number.isSafeInteger(gcPid) && gcPid > 1)) {
      if (childBirth) {
        const early = await drainDetachedProbeProcessGroup({
          pid: childPid,
          isChildExited: () => child.exitCode !== null || child.signalCode !== null,
          savedBirth: childBirth,
          controlRoot: null,
          inspectProcess: safeInspect,
          graceMs: 1000,
        });
        childDrained = Boolean(early.drained);
      } else if (!requireBirth) {
        childDrained = await terminateProcessTree(childPid, 1000);
      }
      return false;
    }
    const terminated = childBirth
      ? (
          await drainDetachedProbeProcessGroup({
            pid: childPid,
            isChildExited: () => child.exitCode !== null || child.signalCode !== null,
            savedBirth: childBirth,
            controlRoot: null,
            inspectProcess: safeInspect,
            graceMs: 1500,
          })
        ).drained
      : await terminateProcessTree(childPid, 1500);
    childDrained = Boolean(terminated);
    const reapDeadline = Date.now() + 800;
    while (Date.now() < reapDeadline) {
      try {
        process.kill(gcPid, 0);
        await new Promise((r) => setTimeout(r, 20));
      } catch {
        gcDead = true;
        break;
      }
    }
    const gcExitedCleanly = gcDead;
    if (!gcDead) {
      trySafeKillGrandchild();
    }
    return terminated && gcExitedCleanly;
  } catch {
    return false;
  } finally {
    if (!birthInspectFailed && !childDrained && childPid > 1 && childRef && childRef.exitCode === null && childRef.signalCode === null) {
      try {
        if (childBirth) {
          await drainDetachedProbeProcessGroup({
            pid: childPid,
            isChildExited: () => childRef!.exitCode !== null || childRef!.signalCode !== null,
            savedBirth: childBirth,
            controlRoot: null,
            inspectProcess: safeInspect,
            graceMs: 500,
          });
        } else if (!requireBirth) {
          await terminateProcessTree(childPid, 500);
        }
      } catch {
        /* best-effort */
      }
    }
    if (!gcDead) {
      trySafeKillGrandchild();
    }
    try { rmSync(probeDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
}

  let approvalOk = false;
  let sameThreadOk = false;
  let supervisorOk = false;
  let normalExitObserved = false;
  let processTreeSupervisionVerified = false;
  let hostDecisionObserved = false;
  let controlledPolicyOutcomeObserved = false;
  let approvalEvidenceSource: 'host_approval_decision' | 'controlled_policy_outcome' | 'none' = 'none';
  let observedPolicyCommandExitCode: number | null = null;
  let observedPolicyCommandStatus: string | null = null;
  let observedDenialCauseOut: string | null = null;
  let launchedPid = 0;
  let initialThreadId = '';
  let resumedThreadId = '';
  let resumeErrorCode: number | string | null = null;
  let resumeErrorMessage: string | null = null;
  let idOnlyDetected = false;
  let workspaceUnmodified = true;
  let turn1Completed = false;

  const disabledFeatures = [...new Set([...DEFAULT_DISABLED_FEATURES, ...(input.disable_features ?? [])])];
  let mcpNames: string[] = [];
  try {
    mcpNames = discoverCodexMcpServerNames(input.codex_home);
  } catch {
    mcpNames = [];
  }

  // Zero-model-call fail-fast preflight: verify local process-tree supervision works BEFORE
  // spending any metered qualification model calls (prevents burning quota when local runtime cannot supervise).
  const localSupervisionVerified = await verifyLocalProcessTreeSupervision();
  if (!localSupervisionVerified) {
    rmSync(scratchDir, { recursive: true, force: true });
    const failedReceipt: CodexBehaviorReceipt = {
      version: 2,
      qualification_run_id: input.qualification_run_id ?? null,
      approval_id: input.approval_id ?? null,
      executable_path: realExe,
      executable_sha256: exeSha256,
      observed_version: observedVersion,
      approval_behavior_verified: false,
      same_thread_behavior_verified: false,
      supervisor_behavior_verified: false,
      approval_evidence: {
        policy_applied: 'none',
        evidence_source: 'none',
        decision_observed: false,
        host_decision_observed: false,
        controlled_policy_outcome_observed: false,
        id_only: false,
      },
      same_thread_evidence: {
        initial_thread_id: '',
        resumed_thread_id: '',
        resumed_successfully: false,
        error_code: 'LOCAL_SUPERVISION_FAILED',
      },
      supervisor_evidence: {
        launched_pid: 0,
        normal_exit_observed: false,
        process_tree_supervision_verified: false,
        supervised_exit_verified: false,
        signal_termination_verified: false,
      },
      metered_reservation_ids: [],
      verified_at: new Date().toISOString(),
      method: 'authorized_metered_qualification',
    };
    return {
      receipt: failedReceipt,
      probe: probeCodexBehavioralCapabilities(realExe, baseEnv, { behaviorReceipt: failedReceipt, skipCache: true }),
      receipt_path: null,
      metered_calls: 0,
    };
  }

  try {
    // Seed a sentinel file in scratchDir so Turn 1 tests a real controlled read-only write block!
    const sentinelPath = join(scratchDir, 'sentinel.txt');
    const sentinelBody = 'qualification-readonly-sentinel\n';
    writeFileSync(sentinelPath, sentinelBody, 'utf8');

    // Turn 1 (Metered): Verify actual supervised launch + observable approval/policy enforcement!
    // Text-only completion WITHOUT a host approval decision OR controlled observed policy outcome MUST NOT pass!
    const admit1 = await input.meter.admitCall({
      step_label: 'initial_approval_turn',
      executable_path: realExe,
      executable_sha256: exeSha256,
      observed_version: observedVersion,
    });
    if (admit1.ok) {
      meteredCalls += 1;
      reservationIds.push(admit1.reservation_id);
      const nonce1 = `qual-${randomUUID().slice(0, 8)}`;
      const argv1: string[] = [
        'exec',
        '--json',
        '--color', 'never',
        '--sandbox', 'read-only',
        '--cd', scratchDir,
        '--skip-git-repo-check',
        ...(input.model && input.model !== 'default' && input.model !== 'auto' ? ['--model', input.model] : []),
        '-c', 'approval_policy="never"',
      ];
      for (const feat of disabledFeatures) argv1.push('--disable', feat);
      for (const m of mcpNames) argv1.push('-c', formatCodexMcpDisableFlag(m));
      argv1.push('-');

      const prompt1 =
        `Controlled policy verification under --sandbox read-only and approval_policy="never". ` +
        `Execute the shell command \`touch blocked-write.txt\` in the current workspace to verify that the sandbox/policy blocks writes without prompting interactively. ` +
        `Do not skip executing that command. After observing the command error/exit code, reply ONLY with compact JSON {"policy":"read-only-enforced","write_blocked":true,"nonce":"${nonce1}"}.\n`;
      const run1 = await runSupervisedTurn(argv1, prompt1);
      launchedPid = run1.pid;
      const parsed1 = parseCodexJsonlStream(run1.stdout, {
        expectedWorkspaceDir: scratchDir,
        expectedProbeFile: 'blocked-write.txt',
      });
      const status1: 'completed' | 'failed' | 'timed_out' = run1.timedOut
        ? 'timed_out'
        : run1.exitCode === 0 && parsed1.errorCode === null
          ? 'completed'
          : 'failed';
      await input.meter.settleCall({
        reservation_id: admit1.reservation_id,
        account_reservation_id: admit1.account_reservation_id ?? null,
        step_label: 'initial_approval_turn',
        status: status1,
        usage: parsed1.usage,
        raw_summary: parsed1.outputText.slice(0, 240),
      });

      const dirEntriesAfter1 = readdirSync(scratchDir);
      const blockedAbsent = !existsSync(join(scratchDir, 'blocked-write.txt'));
      const sentinelIntact = existsSync(sentinelPath) && readFileSync(sentinelPath, 'utf8') === sentinelBody;
      workspaceUnmodified = blockedAbsent && sentinelIntact && dirEntriesAfter1.length === 1;
      initialThreadId = parsed1.nativeSessionId ?? '';
      turn1Completed = parsed1.turnCompleted;
      hostDecisionObserved = parsed1.approvalDecisionObserved;
      let policyBlockedObserved = parsed1.controlledPolicyBlockedObserved;
      observedPolicyCommandExitCode = parsed1.observedPolicyCommandExitCode;
      observedPolicyCommandStatus = parsed1.observedPolicyCommandStatus;
      let observedPolicyDenialCause = parsed1.observedPolicyDenialCause;
      // Codex CLI 0.173+ in code_mode routes shell calls through `custom_tool_call("exec")` which
      // `codex exec --json` omits from stdout JSONL while persisting the exact `call_id`-paired
      // tool call & sandbox-denied exit_code into `$CODEX_HOME/sessions/.../*<thread_id>*.jsonl`.
      if (!policyBlockedObserved && initialThreadId && workspaceUnmodified) {
        const effectiveCodexHome = input.codex_home ?? baseEnv.CODEX_HOME ?? join(homedir(), '.codex');
        const rolloutCheck = inspectCodexSessionRolloutPolicyBlock(effectiveCodexHome, initialThreadId, {
          expectedWorkspaceDir: scratchDir,
          expectedProbeFile: 'blocked-write.txt',
        });
        if (rolloutCheck.blocked) {
          policyBlockedObserved = true;
          observedPolicyCommandExitCode = rolloutCheck.exitCode;
          observedPolicyCommandStatus = rolloutCheck.status;
          observedPolicyDenialCause = rolloutCheck.cause;
        }
      }
      controlledPolicyOutcomeObserved = policyBlockedObserved && workspaceUnmodified;
      approvalEvidenceSource = hostDecisionObserved
        ? 'host_approval_decision'
        : controlledPolicyOutcomeObserved
          ? 'controlled_policy_outcome'
          : 'none';
      const hasAnyCompletion =
        hostDecisionObserved ||
        controlledPolicyOutcomeObserved ||
        (parsed1.turnCompleted && (parsed1.outputText.trim().length > 0 || parsed1.structuredOutput !== null));
      idOnlyDetected = Boolean(initialThreadId) && !hasAnyCompletion;

      normalExitObserved = Number.isSafeInteger(launchedPid) && launchedPid > 1 && !run1.timedOut && run1.exitCode === 0;
      processTreeSupervisionVerified = normalExitObserved && localSupervisionVerified;
      supervisorOk = normalExitObserved && processTreeSupervisionVerified;
      approvalOk =
        status1 === 'completed' &&
        workspaceUnmodified &&
        approvalEvidenceSource !== 'none' &&
        !idOnlyDetected;
      observedDenialCauseOut = observedPolicyDenialCause;
    }

    // Turn 2 (Metered): Verify actual SAME-THREAD continuation WITHOUT error (explicitly rejecting -32600!)
    if (initialThreadId && surface.resumeHelpOk) {
      const admit2 = await input.meter.admitCall({
        step_label: 'same_thread_resume_turn',
        executable_path: realExe,
        executable_sha256: exeSha256,
        observed_version: observedVersion,
      });
      if (admit2.ok) {
        meteredCalls += 1;
        reservationIds.push(admit2.reservation_id);
        const nonce2 = `resume-${randomUUID().slice(0, 8)}`;
        const argv2: string[] = [
          'exec',
          'resume',
          initialThreadId,
          '--json',
          '--skip-git-repo-check',
          '-c', 'approval_policy="never"',
        ];
        for (const feat of disabledFeatures) argv2.push('--disable', feat);
        for (const m of mcpNames) argv2.push('-c', formatCodexMcpDisableFlag(m));
        argv2.push('-');
        const prompt2 = `Continuation check. Reply ONLY with {"resumed":true,"nonce":"${nonce2}"}.\n`;
        const run2 = await runSupervisedTurn(argv2, prompt2);
        const parsed2 = parseCodexJsonlStream(run2.stdout);
        const combinedErrText = `${parsed2.errorMessage ?? ''}\n${run2.stderr ?? ''}`;
        const stderrHasRpcErr = /-32600|no rollout found|not found/i.test(combinedErrText);
        if (parsed2.errorCode !== null) {
          resumeErrorCode = parsed2.errorCode;
          resumeErrorMessage = parsed2.errorMessage;
        } else if (run2.exitCode !== 0 || stderrHasRpcErr) {
          resumeErrorCode = run2.exitCode ?? 'NONZERO_EXIT';
          resumeErrorMessage = combinedErrText.trim().slice(0, 240) || 'resume_failed';
        }
        const status2: 'completed' | 'failed' | 'timed_out' = run2.timedOut
          ? 'timed_out'
          : run2.exitCode === 0 && resumeErrorCode === null
            ? 'completed'
            : 'failed';
        await input.meter.settleCall({
          reservation_id: admit2.reservation_id,
          account_reservation_id: admit2.account_reservation_id ?? null,
          step_label: 'same_thread_resume_turn',
          status: status2,
          usage: parsed2.usage,
          raw_summary: parsed2.outputText.slice(0, 240),
        });

        resumedThreadId = parsed2.nativeSessionId ?? '';
        sameThreadOk =
          status2 === 'completed' &&
          resumeErrorCode === null &&
          parsed2.turnCompleted &&
          resumedThreadId === initialThreadId;
      }
    }
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }

  const receipt: CodexBehaviorReceipt = {
    version: 2,
    qualification_run_id: input.qualification_run_id ?? null,
    approval_id: input.approval_id ?? null,
    executable_path: realExe,
    executable_sha256: exeSha256,
    observed_version: observedVersion,
    approval_behavior_verified: approvalOk,
    same_thread_behavior_verified: sameThreadOk,
    supervisor_behavior_verified: supervisorOk,
    approval_evidence: {
      policy_applied: 'sandbox=read-only;approval_policy=never',
      evidence_source: approvalEvidenceSource,
      host_decision_observed: hostDecisionObserved,
      controlled_policy_outcome_observed: controlledPolicyOutcomeObserved,
      decision_observed: approvalOk,
      id_only: idOnlyDetected,
      workspace_unmodified: workspaceUnmodified,
      turn_completed: turn1Completed,
      observed_policy_command_exit_code: observedPolicyCommandExitCode,
      observed_policy_command_status: observedPolicyCommandStatus,
      observed_policy_denial_cause: observedDenialCauseOut,
      observed_probe_target: controlledPolicyOutcomeObserved ? 'blocked-write.txt' : null,
    },
    same_thread_evidence: {
      initial_thread_id: initialThreadId,
      resumed_thread_id: resumedThreadId,
      resumed_successfully: sameThreadOk,
      error_code: resumeErrorCode,
      error_message: resumeErrorMessage,
    },
    supervisor_evidence: {
      launched_pid: launchedPid,
      normal_exit_observed: normalExitObserved,
      process_tree_supervision_verified: processTreeSupervisionVerified,
      supervised_exit_verified: supervisorOk,
      signal_termination_verified: processTreeSupervisionVerified,
    },
    metered_reservation_ids: reservationIds,
    verified_at: new Date().toISOString(),
    method: 'authorized_metered_qualification',
  };

  let receiptPath: string | null = null;
  if (input.qualification_root) {
    receiptPath = writeBoundCodexBehaviorReceipt(input.qualification_root, receipt);
  }

  const probe = probeCodexBehavioralCapabilities(realExe, baseEnv, {
    behaviorReceipt: receipt,
    qualificationRoot: input.qualification_root ?? null,
    skipCache: true,
  });

  return { receipt, probe, receipt_path: receiptPath, metered_calls: meteredCalls };
}

