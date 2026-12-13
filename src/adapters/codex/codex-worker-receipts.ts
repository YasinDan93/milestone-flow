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
import { workerEnvironment } from '../../application/verification-policy.ts';

import { probeExecutableVersion, resolveCodexExecutable } from './codex-worker-config.ts';
import { realpathOrSelf } from './codex-worker-parsing.ts';

export interface CodexApprovalBehaviorEvidence {
  policy_applied: string;
  /** Distinguishes explicit host approval decision vs controlled observed sandbox/policy block vs none (plain text completion is NEVER sufficient!). */
  evidence_source: 'host_approval_decision' | 'controlled_policy_outcome' | 'none';
  host_decision_observed: boolean;
  controlled_policy_outcome_observed: boolean;
  decision_observed: boolean;
  id_only?: boolean;
  workspace_unmodified?: boolean;
  turn_completed?: boolean;
  observed_policy_command_exit_code?: number | null;
  observed_policy_command_status?: string | null;
  observed_policy_denial_cause?: string | null;
  observed_probe_target?: string | null;
}

export interface CodexSameThreadBehaviorEvidence {
  initial_thread_id: string;
  resumed_thread_id: string;
  resumed_successfully: boolean;
  error_code?: number | string | null;
  error_message?: string | null;
}

export interface CodexSupervisorBehaviorEvidence {
  launched_pid: number;
  /** Separates normal child exit (exit_code === 0) from actual process-tree supervision verification. */
  normal_exit_observed: boolean;
  process_tree_supervision_verified: boolean;
  supervised_exit_verified: boolean;
  signal_termination_verified?: boolean;
}

export interface CodexBehaviorReceipt {
  version?: 2;
  qualification_run_id?: string | null;
  approval_id?: string | null;
  executable_path: string;
  executable_sha256: string;
  observed_version: string;
  approval_behavior_verified: boolean;
  same_thread_behavior_verified: boolean;
  supervisor_behavior_verified: boolean;
  approval_evidence?: CodexApprovalBehaviorEvidence;
  same_thread_evidence?: CodexSameThreadBehaviorEvidence;
  supervisor_evidence?: CodexSupervisorBehaviorEvidence;
  metered_reservation_ids?: string[];
  verified_at: string;
  method: 'authorized_metered_qualification' | 'app_server_verified' | 'external_receipt';
}

export interface CodexBehavioralProbeResult {
  executable_path: string | null;
  executable_sha256: string | null;
  observed_version: string | null;
  approval_control_supported: boolean;
  same_thread_continuation_supported: boolean;
  supervised_execution_supported: boolean;
  missing_capabilities: string[];
  evidence: {
    version_line: string | null;
    exec_help_ok: boolean;
    resume_help_ok: boolean;
    top_help_ok: boolean;
    discovery_only: boolean;
    behavior_method: 'none' | 'bound_receipt';
    approval_behavior_ok: boolean;
    same_thread_behavior_ok: boolean;
    supervisor_behavior_ok: boolean;
    model_calls_made: 0;
  };
}

export interface CodexQualificationMeterHooks {
  admitCall: (req: {
    step_label: 'initial_approval_turn' | 'same_thread_resume_turn';
    executable_path: string;
    executable_sha256: string;
    observed_version: string;
  }) => Promise<
    | { ok: true; reservation_id: string; account_reservation_id?: string | null }
    | { ok: false; reason: string }
  >;
  settleCall: (res: {
    reservation_id: string;
    account_reservation_id?: string | null;
    step_label: 'initial_approval_turn' | 'same_thread_resume_turn';
    status: 'completed' | 'failed' | 'timed_out';
    usage: ObservedUsage | null;
    raw_summary?: string;
  }) => Promise<void>;
}

/** Strictly evaluate a JSON-RPC `app-server` transcript without false positives:
 * - Receiving a `thread.id` alone from `thread/start` does NOT prove approval decision control!
 * - Receiving a routing/not-found error (e.g. `-32600 no rollout found`) from `thread/resume` does NOT prove resume! */
export function evaluateAppServerProbeTranscript(
  messages: ReadonlyArray<Record<string, unknown>>,
): {
  init_ok: boolean;
  thread_id: string | null;
  approval_ok: boolean;
  same_thread_ok: boolean;
  resume_error_code: number | string | null;
} {
  let initOk = false;
  let threadId: string | null = null;
  let approvalOk = false;
  let sameThreadOk = false;
  let resumeErrorCode: number | string | null = null;

  for (const msg of messages) {
    if (msg.id === 1 && msg.result && !msg.error) {
      initOk = true;
    } else if (msg.id === 2 && msg.result && !msg.error) {
      const res = msg.result as Record<string, unknown>;
      const th = res.thread as Record<string, unknown> | undefined;
      const tid = (typeof th?.id === 'string' && th.id) || (typeof res.threadId === 'string' && res.threadId) || null;
      if (tid) threadId = tid;
      // Only an explicit observed approval decision/enforcement result counts — NEVER bare thread.id!
      const approvalObj = res.approval as Record<string, unknown> | undefined;
      if (
        res.approvalDecisionObserved === true ||
        res.approval_decision_observed === true ||
        (approvalObj && approvalObj.decision_observed === true)
      ) {
        approvalOk = true;
      }
    } else if (
      msg.method === 'approval/decided' ||
      msg.method === 'item/approval/resolved' ||
      msg.type === 'approval.decided'
    ) {
      const params = (msg.params ?? msg) as Record<string, unknown>;
      if (params.decision === 'allow' || params.decision === 'deny' || params.decision === 'enforced' || params.decision_observed === true) {
        approvalOk = true;
      }
    } else if (msg.id === 3) {
      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as Record<string, unknown>;
        resumeErrorCode = (typeof errObj.code === 'number' || typeof errObj.code === 'string') ? errObj.code : 'ERROR';
        sameThreadOk = false;
      } else if (msg.result && typeof msg.result === 'object') {
        const res = msg.result as Record<string, unknown>;
        const th = res.thread as Record<string, unknown> | undefined;
        const resumedId = (typeof th?.id === 'string' && th.id) || (typeof res.threadId === 'string' && res.threadId) || null;
        if (threadId && resumedId === threadId) {
          sameThreadOk = true;
        }
      }
    }
  }

  return {
    init_ok: initOk,
    thread_id: threadId,
    approval_ok: initOk && approvalOk,
    same_thread_ok: initOk && sameThreadOk && resumeErrorCode === null,
    resume_error_code: resumeErrorCode,
  };
}

export function codexQualificationReceiptPath(qualificationRoot: string, executableSha256: string): string {
  return join(realpathOrSelf(qualificationRoot), 'qualification-receipts', `${executableSha256}.json`);
}

export function codexQualificationRunReceiptPath(qualificationRoot: string, qualificationRunId: string): string {
  return join(realpathOrSelf(qualificationRoot), 'qualification-receipts', `run-${qualificationRunId}.json`);
}

export function readBoundCodexBehaviorReceipt(
  qualificationRoot: string,
  executableSha256: string,
): CodexBehaviorReceipt | null {
  try {
    const p = codexQualificationReceiptPath(qualificationRoot, executableSha256);
    if (!existsSync(p) || lstatSync(p).isSymbolicLink()) return null;
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as CodexBehaviorReceipt;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function readQualificationRunReceipt(
  qualificationRoot: string,
  qualificationRunId: string,
): { receipt: CodexBehaviorReceipt; receipt_path: string } | null {
  try {
    const p = codexQualificationRunReceiptPath(qualificationRoot, qualificationRunId);
    if (!existsSync(p) || lstatSync(p).isSymbolicLink()) return null;
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as CodexBehaviorReceipt;
    if (!parsed || typeof parsed !== 'object') return null;
    return { receipt: parsed, receipt_path: p };
  } catch {
    return null;
  }
}

export function writeJsonAtomicPrivate(target: string, value: unknown): void {
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${target}.tmp-${process.pid}-${randomUUID()}`;
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value, null, 2) + '\n');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, target);
}

export function writeBoundCodexBehaviorReceipt(
  qualificationRoot: string,
  receipt: CodexBehaviorReceipt,
): string {
  const target = codexQualificationReceiptPath(qualificationRoot, receipt.executable_sha256);
  writeJsonAtomicPrivate(target, receipt);
  if (receipt.qualification_run_id && /^[a-zA-Z0-9_-]{8,128}$/.test(receipt.qualification_run_id)) {
    const runTarget = codexQualificationRunReceiptPath(qualificationRoot, receipt.qualification_run_id);
    writeJsonAtomicPrivate(runTarget, receipt);
  }
  return target;
}

/** Strictly verify that a `CodexBehaviorReceipt` matches `(realExe, exeSha256, versionLine)` AND
 * carries genuine per-capability behavioral evidence (rejecting ID-only and routing-error claims!). */
export function validateCodexBehaviorReceipt(
  rec: CodexBehaviorReceipt | null | undefined,
  realExe: string,
  exeSha256: string,
  versionLine: string | null,
): {
  matched_identity: boolean;
  approval_ok: boolean;
  same_thread_ok: boolean;
  supervisor_ok: boolean;
} {
  if (
    !rec ||
    typeof rec !== 'object' ||
    !versionLine ||
    realpathOrSelf(rec.executable_path) !== realExe ||
    rec.executable_sha256 !== exeSha256 ||
    rec.observed_version !== versionLine
  ) {
    return { matched_identity: false, approval_ok: false, same_thread_ok: false, supervisor_ok: false };
  }

  const ae = rec.approval_evidence;
  const hasExplicitApprovalSource = Boolean(
    ae &&
      typeof ae === 'object' &&
      (ae.evidence_source === 'host_approval_decision' || ae.evidence_source === 'controlled_policy_outcome') &&
      (ae.host_decision_observed === true || ae.controlled_policy_outcome_observed === true),
  );
  const approvalOk = Boolean(
    rec.approval_behavior_verified === true &&
      ae &&
      typeof ae === 'object' &&
      hasExplicitApprovalSource &&
      ae.decision_observed === true &&
      ae.id_only !== true &&
      ae.workspace_unmodified !== false &&
      typeof ae.policy_applied === 'string' &&
      ae.policy_applied.trim().length > 0,
  );

  const se = rec.same_thread_evidence;
  const sameThreadOk = Boolean(
    rec.same_thread_behavior_verified === true &&
      se &&
      typeof se === 'object' &&
      se.resumed_successfully === true &&
      typeof se.initial_thread_id === 'string' &&
      se.initial_thread_id.trim().length > 0 &&
      se.resumed_thread_id === se.initial_thread_id &&
      (se.error_code === undefined || se.error_code === null),
  );

  const sup = rec.supervisor_evidence;
  const supervisorOk = Boolean(
    rec.supervisor_behavior_verified === true &&
      sup &&
      typeof sup === 'object' &&
      Number.isSafeInteger(sup.launched_pid) &&
      sup.launched_pid > 1 &&
      sup.normal_exit_observed === true &&
      sup.process_tree_supervision_verified === true &&
      sup.supervised_exit_verified === true,
  );

  return {
    matched_identity: true,
    approval_ok: approvalOk,
    same_thread_ok: sameThreadOk,
    supervisor_ok: supervisorOk,
  };
}

export function discoverCodexCliSurface(
  realExe: string,
  env: NodeJS.ProcessEnv,
): {
  versionLine: string | null;
  topHelpOk: boolean;
  execHelpOk: boolean;
  resumeHelpOk: boolean;
  approvalFlagsOk: boolean;
  discoveryOk: boolean;
} {
  const runHelp = (args: string[]): { ok: boolean; output: string } => {
    try {
      const r = spawnSync(realExe, args, { encoding: 'utf8', timeout: 5000, env, shell: false });
      const combined = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
      return { ok: !r.error && r.status === 0, output: combined };
    } catch {
      return { ok: false, output: '' };
    }
  };

  const versionLine = probeExecutableVersion(realExe, env);
  const topHelp = runHelp(['--help']);
  const execHelp = runHelp(['exec', '--help']);
  const resumeHelp = runHelp(['exec', 'resume', '--help']);

  const topText = topHelp.output;
  const execText = execHelp.output;
  const resumeText = resumeHelp.output;

  const topHelpOk =
    topHelp.ok &&
    /\bcodex\b/i.test(topText) &&
    /\bexec\b/i.test(topText) &&
    (/\bsandbox\b/i.test(topText) || /\bresume\b/i.test(topText) || /\bapp-server\b/i.test(topText));

  const execHelpOk =
    execHelp.ok &&
    /\bexec\b/i.test(execText) &&
    /--json\b/.test(execText) &&
    /(?:--cd\b|-C\b)/.test(execText) &&
    /(?:--sandbox\b|-s\b|sandbox_permissions|--config\b|-c\b)/.test(execText);

  const resumeHelpOk =
    resumeHelp.ok &&
    /\bresume\b/i.test(resumeText) &&
    /(?:SESSION_ID|--last\b|previous session|thread)/i.test(resumeText);

  const approvalFlagsOk = /(?:--sandbox\b|sandbox_permissions|--ask-for-approval|--config\b|app-server)/i.test(
    `${topText}\n${execText}`,
  );
  const discoveryOk = versionLine !== null && topHelpOk && execHelpOk;

  return { versionLine, topHelpOk, execHelpOk, resumeHelpOk, approvalFlagsOk, discoveryOk };
}

/** ZERO-MODEL-CALL behavioral readiness lookup bound to the exact target executable on disk (Track B / old 02).
 * - Makes ZERO model calls and NEVER spawns `codex exec`, `codex exec resume`, or model turns!
 * - Performs offline CLI surface discovery (`--version`, `--help`, `exec --help`, `exec resume --help`) and
 *   strictly checks a bound `CodexBehaviorReceipt` (explicit or stored in `qualificationRoot`) matching exact
 *   `(realExe, exeSha256, observedVersion)` with independent evidence for approval decision control,
 *   successful same-thread resume (no `-32600`/error), and supervised execution! */
export function probeCodexBehavioralCapabilities(
  executable: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: {
    behaviorReceipt?: CodexBehaviorReceipt | null;
    qualificationRoot?: string | null;
    skipCache?: boolean;
  },
): CodexBehavioralProbeResult {
  const emptyUnverified = (): CodexBehavioralProbeResult => ({
    executable_path: null,
    executable_sha256: null,
    observed_version: null,
    approval_control_supported: false,
    same_thread_continuation_supported: false,
    supervised_execution_supported: false,
    missing_capabilities: ['decision_component', 'same_thread_continuation', 'supervisor_behavior'],
    evidence: {
      version_line: null,
      exec_help_ok: false,
      resume_help_ok: false,
      top_help_ok: false,
      discovery_only: true,
      behavior_method: 'none',
      approval_behavior_ok: false,
      same_thread_behavior_ok: false,
      supervisor_behavior_ok: false,
      model_calls_made: 0,
    },
  });

  let realExe: string;
  let exeSha256: string;
  try {
    realExe = realpathSync(executable);
    const st = lstatSync(realExe);
    if (!st.isFile() || (st.mode & 0o111) === 0) return emptyUnverified();
    exeSha256 = createHash('sha256').update(readFileSync(realExe)).digest('hex');
  } catch {
    return emptyUnverified();
  }

  // Stage 1: Offline CLI surface discovery ONLY (0 model calls!)
  const surface = discoverCodexCliSurface(realExe, env);

  // Stage 2: Lookup & strictly validate bound qualification receipt (0 model calls!)
  const candidateReceipt =
    options?.behaviorReceipt ??
    (options?.qualificationRoot ? readBoundCodexBehaviorReceipt(options.qualificationRoot, exeSha256) : null);

  const validated = validateCodexBehaviorReceipt(candidateReceipt, realExe, exeSha256, surface.versionLine);
  const behaviorMethod: CodexBehavioralProbeResult['evidence']['behavior_method'] = validated.matched_identity
    ? 'bound_receipt'
    : 'none';

  const approvalControlOk = surface.discoveryOk && surface.approvalFlagsOk && validated.approval_ok;
  const sameThreadOk = surface.discoveryOk && surface.resumeHelpOk && validated.same_thread_ok;
  const supervisedOk = surface.discoveryOk && validated.supervisor_ok;

  const missing: string[] = [];
  if (!approvalControlOk) missing.push('decision_component');
  if (!sameThreadOk) missing.push('same_thread_continuation');
  if (!supervisedOk) missing.push('supervisor_behavior');

  return {
    executable_path: realExe,
    executable_sha256: exeSha256,
    observed_version: surface.versionLine,
    approval_control_supported: approvalControlOk,
    same_thread_continuation_supported: sameThreadOk,
    supervised_execution_supported: supervisedOk,
    missing_capabilities: missing,
    evidence: {
      version_line: surface.versionLine,
      exec_help_ok: surface.execHelpOk,
      resume_help_ok: surface.resumeHelpOk,
      top_help_ok: surface.topHelpOk,
      discovery_only: !validated.matched_identity,
      behavior_method: behaviorMethod,
      approval_behavior_ok: validated.approval_ok,
      same_thread_behavior_ok: validated.same_thread_ok,
      supervisor_behavior_ok: validated.supervisor_ok,
      model_calls_made: 0,
    },
  };
}

/** Explicit authorized, metered CLI behavioral qualification entry (Track B / old 02).
 * - REQUIRES `meter` (`admitCall` + `settleCall`) so EVERY real model turn is reserved & settled in the ledger!
 * - Independently verifies: (1) actual approval/policy decision execution (rejecting bare `thread.id` only!),
 *   (2) actual same-thread resume completion without error (rejecting `-32600` or any error!),
 *   and (3) actual supervised launch/termination.
 * - Persists the resulting bound `CodexBehaviorReceipt` under `qualification_root` when supplied. */
