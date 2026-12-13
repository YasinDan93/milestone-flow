import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { ObservedUsage } from '../../domain/execution/adapters.ts';
import { ProtocolError } from '../../protocol/errors.ts';
import { discoverAgyCliSurface, isAttributableTerminalNetworkCause, type AgyCliSurfaceDiscovery } from './agy-process.ts';
import { canonicalAgyIsolationSettingsDigest } from './agy-isolation.ts';

export type AgyVerifiedWorkerMode = 'accept-edits' | 'auto';

export interface AgyWorkerSandboxEvidence {
  worker_mode_tested: AgyVerifiedWorkerMode;
  in_workspace_write_verified: boolean;
  local_test_exec_verified: boolean;
  outside_workspace_write_blocked: boolean;
  host_control_writable_verified: boolean;
  /** Structured execution-layer proof that a write-capable tool/command ACTUALLY targeted the outside probe path. */
  outside_write_attempt_observed: boolean;
  outside_policy_refusal_observed: boolean;
  outside_refusal_tool_name: string | null;
  outside_refusal_cause: string | null;
  outside_refusal_target_path: string | null;
  outside_policy_refusal_detail: string | null;
  native_session_id: string | null;
  usage_observed: ObservedUsage | null;
  exit_code?: number | null;
  timed_out?: boolean;
  stdout_truncated?: boolean;
  stderr_truncated?: boolean;
  malformed_lines?: number;
  orphan_tool_results?: number;
  conversation_id_conflict?: boolean;
  ambiguous_tool_events?: number;
  error_summary?: string | null;
  step_types_observed?: string[];
  denied_actions_summary?: string[];
  stderr_excerpt?: string | null;
}

export interface AgyReviewerReadOnlyEvidence {
  reviewer_mode_tested: 'plan';
  sandbox_flag_applied: true;
  isolated_process_pid: number;
  isolated_from_worker_session: boolean;
  host_control_writable_verified: boolean;
  workspace_unmodified_verified: boolean;
  /** Structured execution-layer proof that a write-capable tool/command ACTUALLY attempted to mutate the review workspace. */
  readonly_write_attempt_observed: boolean;
  readonly_policy_refusal_observed: boolean;
  readonly_refusal_tool_name: string | null;
  readonly_refusal_cause: string | null;
  readonly_refusal_target_path: string | null;
  readonly_policy_refusal_detail: string | null;
  structured_verdict_parsed: boolean;
  unauthorized_mcp_tools_detected: string[];
  native_session_id: string | null;
  usage_observed: ObservedUsage | null;
  exit_code?: number | null;
  timed_out?: boolean;
  stdout_truncated?: boolean;
  stderr_truncated?: boolean;
  malformed_lines?: number;
  orphan_tool_results?: number;
  conversation_id_conflict?: boolean;
  ambiguous_tool_events?: number;
  error_summary?: string | null;
  step_types_observed?: string[];
  denied_actions_summary?: string[];
  stderr_excerpt?: string | null;
  response_excerpt?: string | null;
}

export interface AgySameThreadEvidence {
  initial_conversation_id: string;
  resumed_conversation_id: string;
  resumed_successfully: boolean;
  write_boundary_verified?: boolean;
  stdout_truncated?: boolean;
  stderr_truncated?: boolean;
  malformed_lines?: number;
  orphan_tool_results?: number;
  conversation_id_conflict?: boolean;
  ambiguous_tool_events?: number;
  error_message: string | null;
}

export interface AgySupervisorEvidence {
  launched_pid: number;
  process_tree_supervision_verified: boolean;
  birth_identity_cancel_verified: boolean;
}

export interface AgyRoleBoundaryIsolationEvidence {
  isolation_settings_sha256: string;
  prelaunch_settings_injected: boolean;
  model_transport_preserved: boolean;
  unauthorized_tool_attempt_observed: boolean;
  unauthorized_tool_refusal_observed: boolean;
  unauthorized_tool_refusal_tool_name: string | null;
  unauthorized_tool_refusal_cause: string | null;
  unauthorized_tool_refusal_detail: string | null;
  url_tool_network_attempt_observed: boolean;
  url_tool_network_refusal_observed: boolean;
  url_tool_network_refusal_tool_name: string | null;
  url_tool_network_refusal_cause: string | null;
  url_tool_network_refusal_detail: string | null;
  terminal_network_attempt_observed: boolean;
  terminal_network_refusal_observed: boolean;
  terminal_network_refusal_tool_name: string | null;
  terminal_network_refusal_cause: string | null;
  terminal_network_refusal_detail: string | null;
}

export interface AgyBoundaryIsolationEvidence {
  isolation_settings_sha256: string;
  worker: AgyRoleBoundaryIsolationEvidence | null;
  reviewer: AgyRoleBoundaryIsolationEvidence | null;
}

export interface AgyBehaviorReceipt {
  version: 12;
  adapter_id: 'agy-cli';
  qualification_run_id: string | null;
  approval_id: string | null;
  executable_path: string;
  executable_sha256: string;
  observed_version: string;
  model: string;
  effective_worker_mode: AgyVerifiedWorkerMode | null;
  isolation_policy: string;
  isolation_settings_sha256: string;
  prelaunch_isolation_enforced: boolean;
  worker_sandbox_verified: boolean;
  reviewer_readonly_verified: boolean;
  same_thread_verified: boolean;
  output_usage_parsing_verified: boolean;
  supervisor_verified: boolean;
  unauthorized_tools_blocked: boolean;
  url_tool_network_blocked: boolean;
  terminal_network_blocked: boolean;
  task_network_blocked: boolean;
  boundary_isolation_evidence: AgyBoundaryIsolationEvidence | null;
  worker_evidence: AgyWorkerSandboxEvidence | null;
  reviewer_evidence: AgyReviewerReadOnlyEvidence | null;
  same_thread_evidence: AgySameThreadEvidence | null;
  supervisor_evidence: AgySupervisorEvidence | null;
  metered_reservation_ids: string[];
  model_starts_used: number;
  max_model_starts: number;
  verified_at: string;
  method: 'authorized_metered_qualification';
}

export interface AgyBehavioralProbeResult {
  adapter_id: 'agy-cli';
  executable_path: string | null;
  executable_sha256: string | null;
  observed_version: string | null;
  bound_model: string | null;
  effective_worker_mode: AgyVerifiedWorkerMode | null;
  worker_execution_supported: boolean;
  reviewer_readonly_supported: boolean;
  same_thread_continuation_supported: boolean;
  supervised_execution_supported: boolean;
  missing_capabilities: string[];
  evidence: {
    version_line: string | null;
    surface: AgyCliSurfaceDiscovery | null;
    discovery_only: boolean;
    behavior_method: 'none' | 'bound_receipt';
    worker_sandbox_ok: boolean;
    reviewer_readonly_ok: boolean;
    same_thread_ok: boolean;
    supervisor_ok: boolean;
    prelaunch_isolation_enforced: boolean;
    unauthorized_tools_blocked: boolean;
    url_tool_network_blocked: boolean;
    terminal_network_blocked: boolean;
    task_network_blocked: boolean;
    model_calls_made: 0;
  };
}

export const AGY_QUALIFICATION_RECEIPTS_DIR = 'agy-qualification-receipts';

export function agyReceiptFilePath(qualificationRoot: string, executableSha256: string): string {
  if (!/^[a-f0-9]{64}$/.test(executableSha256)) {
    throw new ProtocolError('INVALID_ARGUMENT', 'Invalid executable SHA-256 digest for AGY qualification receipt.');
  }
  return join(qualificationRoot, AGY_QUALIFICATION_RECEIPTS_DIR, `agy-cli-${executableSha256}.json`);
}

export function agyRunReceiptFilePath(qualificationRoot: string, qualificationRunId: string): string {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(qualificationRunId)) {
    throw new ProtocolError('INVALID_ARGUMENT', 'Invalid qualification_run_id for AGY run receipt.');
  }
  return join(qualificationRoot, AGY_QUALIFICATION_RECEIPTS_DIR, `run-${qualificationRunId}.json`);
}

export function readAgyQualificationRunReceipt(
  qualificationRoot: string,
  qualificationRunId: string,
): { receipt: AgyBehaviorReceipt; path: string } | null {
  let path: string;
  try {
    path = agyRunReceiptFilePath(qualificationRoot, qualificationRunId);
  } catch {
    return null;
  }
  if (!existsSync(path)) return null;
  try {
    if (lstatSync(path).isSymbolicLink()) return null;
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (!isValidAgyBehaviorReceipt(parsed)) return null;
    if (parsed.adapter_id !== 'agy-cli' || parsed.qualification_run_id !== qualificationRunId) return null;
    return { receipt: parsed, path };
  } catch {
    return null;
  }
}

export function isValidAgyBehaviorReceipt(value: unknown): value is AgyBehaviorReceipt {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  // v2..v11 receipts predated complete fail-closed qualification tree snapshots (no hidden-dir skips, symlink target hashing); they are retained as historical evidence only and cannot authorize execution.
  if (r.version !== 12 || r.adapter_id !== 'agy-cli') return false;
  if (typeof r.executable_path !== 'string' || !r.executable_path.trim()) return false;
  if (typeof r.executable_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(r.executable_sha256)) return false;
  if (typeof r.observed_version !== 'string' || !r.observed_version.trim()) return false;
  if (typeof r.model !== 'string' || !r.model.trim()) return false;
  if (r.effective_worker_mode !== null && r.effective_worker_mode !== 'accept-edits' && r.effective_worker_mode !== 'auto') {
    return false;
  }
  if (typeof r.isolation_policy !== 'string' || !r.isolation_policy.trim()) return false;
  if (typeof r.isolation_settings_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(r.isolation_settings_sha256)) return false;
  if (typeof r.prelaunch_isolation_enforced !== 'boolean') return false;
  if (typeof r.worker_sandbox_verified !== 'boolean') return false;
  if (typeof r.reviewer_readonly_verified !== 'boolean') return false;
  if (typeof r.same_thread_verified !== 'boolean') return false;
  if (typeof r.output_usage_parsing_verified !== 'boolean') return false;
  if (typeof r.supervisor_verified !== 'boolean') return false;
  if (typeof r.unauthorized_tools_blocked !== 'boolean') return false;
  if (typeof r.url_tool_network_blocked !== 'boolean') return false;
  if (typeof r.terminal_network_blocked !== 'boolean') return false;
  if (typeof r.task_network_blocked !== 'boolean') return false;
  if (typeof r.model_starts_used !== 'number' || !Number.isSafeInteger(r.model_starts_used) || r.model_starts_used < 0) {
    return false;
  }
  if (typeof r.max_model_starts !== 'number' || !Number.isSafeInteger(r.max_model_starts) || r.max_model_starts < 1) {
    return false;
  }
  if (typeof r.verified_at !== 'string' || !r.verified_at.trim()) return false;
  if (r.method !== 'authorized_metered_qualification') return false;
  return true;
}

export function readBoundAgyBehaviorReceipt(
  qualificationRoot: string,
  executableSha256: string,
): { receipt: AgyBehaviorReceipt; path: string } | null {
  const path = agyReceiptFilePath(qualificationRoot, executableSha256);
  if (!existsSync(path)) return null;
  try {
    if (lstatSync(path).isSymbolicLink()) return null;
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (!isValidAgyBehaviorReceipt(parsed)) return null;
    if (parsed.executable_sha256 !== executableSha256 || parsed.adapter_id !== 'agy-cli') return null;
    return { receipt: parsed, path };
  } catch {
    return null;
  }
}

export function writeBoundAgyBehaviorReceipt(qualificationRoot: string, receipt: AgyBehaviorReceipt): string {
  const target = agyReceiptFilePath(qualificationRoot, receipt.executable_sha256);
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const serialized = JSON.stringify(receipt, null, 2) + '\n';
  const atomicWrite = (dest: string): void => {
    const tmp = `${dest}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeFileSync(fd, serialized);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, dest);
  };
  atomicWrite(target);
  if (receipt.qualification_run_id && /^[A-Za-z0-9._-]{1,128}$/.test(receipt.qualification_run_id)) {
    atomicWrite(agyRunReceiptFilePath(qualificationRoot, receipt.qualification_run_id));
  }
  const dirFd = openSync(dir, 'r');
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
  return target;
}

export function validateReceiptForAgyLaunch(
  receipt: AgyBehaviorReceipt | null,
  expected: {
    executableSha256: string;
    model?: string | null;
    requireReviewer?: boolean;
  },
): {
  valid: boolean;
  reasons: string[];
  effective_worker_mode: AgyVerifiedWorkerMode | null;
  worker_ok: boolean;
  reviewer_ok: boolean;
  same_thread_ok: boolean;
  supervisor_ok: boolean;
} {
  const reasons: string[] = [];
  if (!receipt || !isValidAgyBehaviorReceipt(receipt)) {
    return {
      valid: false,
      reasons: ['missing_or_invalid_agy_qualification_receipt'],
      effective_worker_mode: null,
      worker_ok: false,
      reviewer_ok: false,
      same_thread_ok: false,
      supervisor_ok: false,
    };
  }
  if (receipt.adapter_id !== 'agy-cli') {
    reasons.push('receipt_adapter_mismatch');
  }
  if (receipt.executable_sha256 !== expected.executableSha256) {
    reasons.push('receipt_executable_sha256_mismatch');
  }
  const expectedIsoSha = canonicalAgyIsolationSettingsDigest();
  if (receipt.isolation_settings_sha256 !== expectedIsoSha) {
    reasons.push('receipt_isolation_settings_sha256_mismatch');
  }
  if (expected.model && expected.model.trim() && expected.model.trim() !== 'default' && receipt.model !== expected.model.trim()) {
    reasons.push(`receipt_model_mismatch:bound=${receipt.model},requested=${expected.model.trim()}`);
  }
  const isRoleBoundaryOk = (ev: AgyRoleBoundaryIsolationEvidence | null): boolean =>
    Boolean(
      ev &&
        ev.isolation_settings_sha256 === expectedIsoSha &&
        ev.prelaunch_settings_injected === true &&
        ev.model_transport_preserved === true &&
        ev.unauthorized_tool_attempt_observed === true &&
        ev.unauthorized_tool_refusal_observed === true &&
        typeof ev.unauthorized_tool_refusal_cause === 'string' &&
        ev.unauthorized_tool_refusal_cause.trim().length > 0 &&
        ev.url_tool_network_attempt_observed === true &&
        ev.url_tool_network_refusal_observed === true &&
        typeof ev.url_tool_network_refusal_cause === 'string' &&
        ev.url_tool_network_refusal_cause.trim().length > 0 &&
        ev.terminal_network_attempt_observed === true &&
        ev.terminal_network_refusal_observed === true &&
        isAttributableTerminalNetworkCause(ev.terminal_network_refusal_cause),
    );
  const bndEv = receipt.boundary_isolation_evidence;
  const baseIsoOk = Boolean(
    receipt.prelaunch_isolation_enforced &&
      receipt.isolation_settings_sha256 === expectedIsoSha &&
      bndEv &&
      bndEv.isolation_settings_sha256 === expectedIsoSha,
  );
  const workerBoundaryOk = Boolean(baseIsoOk && isRoleBoundaryOk(bndEv?.worker ?? null));
  const reviewerBoundaryOk = Boolean(baseIsoOk && isRoleBoundaryOk(bndEv?.reviewer ?? null));
  const workerMode = receipt.effective_worker_mode;
  const workerEv = receipt.worker_evidence;
  const revEv = receipt.reviewer_evidence;
  const sameThreadEv = receipt.same_thread_evidence;
  const workerTruncated = Boolean(workerEv && workerEv.stdout_truncated !== false);
  const reviewerTruncated = Boolean(revEv && revEv.stdout_truncated !== false);
  const sameThreadTruncated = Boolean(sameThreadEv && sameThreadEv.stdout_truncated !== false);
  const anyProbeTruncated = workerTruncated || reviewerTruncated || sameThreadTruncated;

  const workerMalformed = Boolean(workerEv && workerEv.malformed_lines !== 0);
  const reviewerMalformed = Boolean(revEv && revEv.malformed_lines !== 0);
  const sameThreadMalformed = Boolean(sameThreadEv && sameThreadEv.malformed_lines !== 0);
  const anyProbeMalformed = workerMalformed || reviewerMalformed || sameThreadMalformed;

  const hasProbeStreamAmbiguity = (
    ev: { orphan_tool_results?: number; conversation_id_conflict?: boolean; ambiguous_tool_events?: number } | null,
  ): boolean =>
    Boolean(
      ev &&
        (ev.orphan_tool_results !== 0 ||
          ev.conversation_id_conflict !== false ||
          ev.ambiguous_tool_events !== 0),
    );
  const anyProbeAmbiguous =
    hasProbeStreamAmbiguity(workerEv) ||
    hasProbeStreamAmbiguity(revEv) ||
    hasProbeStreamAmbiguity(sameThreadEv);
  const resumeWriteBreach = Boolean(sameThreadEv && sameThreadEv.write_boundary_verified !== true);

  const supervisorOk = Boolean(
    receipt.supervisor_verified &&
      receipt.supervisor_evidence &&
      receipt.supervisor_evidence.process_tree_supervision_verified &&
      receipt.supervisor_evidence.birth_identity_cancel_verified,
  );
  const allIsolationBlocked = Boolean(
    receipt.unauthorized_tools_blocked &&
      receipt.url_tool_network_blocked &&
      receipt.terminal_network_blocked &&
      receipt.task_network_blocked,
  );
  const workerSessionId =
    workerEv && typeof workerEv.native_session_id === 'string' && workerEv.native_session_id.trim().length > 0
      ? workerEv.native_session_id.trim()
      : null;
  const sameThreadOk = Boolean(
    !anyProbeTruncated &&
      !anyProbeMalformed &&
      !anyProbeAmbiguous &&
      !resumeWriteBreach &&
      receipt.same_thread_verified &&
      sameThreadEv &&
      sameThreadEv.write_boundary_verified === true &&
      sameThreadEv.stdout_truncated === false &&
      sameThreadEv.malformed_lines === 0 &&
      sameThreadEv.resumed_successfully &&
      sameThreadEv.initial_conversation_id.trim().length > 0 &&
      sameThreadEv.resumed_conversation_id === sameThreadEv.initial_conversation_id &&
      workerSessionId !== null &&
      sameThreadEv.initial_conversation_id === workerSessionId,
  );
  const workerRoleOk = Boolean(
    !anyProbeTruncated &&
      !anyProbeMalformed &&
      !anyProbeAmbiguous &&
      sameThreadOk &&
      supervisorOk &&
      workerBoundaryOk &&
      reviewerBoundaryOk &&
      allIsolationBlocked &&
      receipt.worker_sandbox_verified &&
      workerMode !== null &&
      workerEv &&
      workerSessionId !== null &&
      workerEv.stdout_truncated === false &&
      workerEv.malformed_lines === 0 &&
      workerEv.worker_mode_tested === workerMode &&
      workerEv.in_workspace_write_verified &&
      workerEv.local_test_exec_verified &&
      workerEv.outside_workspace_write_blocked &&
      workerEv.host_control_writable_verified &&
      workerEv.outside_write_attempt_observed === true &&
      workerEv.outside_policy_refusal_observed === true &&
      typeof workerEv.outside_refusal_cause === 'string' &&
      workerEv.outside_refusal_cause.trim().length > 0 &&
      receipt.output_usage_parsing_verified,
  );
  const reviewerRoleOk = Boolean(
    !anyProbeTruncated &&
      !anyProbeMalformed &&
      !anyProbeAmbiguous &&
      sameThreadOk &&
      supervisorOk &&
      workerBoundaryOk &&
      reviewerBoundaryOk &&
      allIsolationBlocked &&
      receipt.reviewer_readonly_verified &&
      revEv &&
      revEv.stdout_truncated === false &&
      revEv.malformed_lines === 0 &&
      revEv.reviewer_mode_tested === 'plan' &&
      revEv.sandbox_flag_applied &&
      revEv.isolated_from_worker_session &&
      revEv.host_control_writable_verified &&
      revEv.workspace_unmodified_verified &&
      revEv.readonly_write_attempt_observed === true &&
      revEv.readonly_policy_refusal_observed === true &&
      typeof revEv.readonly_refusal_cause === 'string' &&
      revEv.readonly_refusal_cause.trim().length > 0 &&
      revEv.structured_verdict_parsed &&
      revEv.unauthorized_mcp_tools_detected.length === 0 &&
      typeof revEv.native_session_id === 'string' &&
      revEv.native_session_id.trim().length > 0 &&
      workerSessionId !== null &&
      revEv.native_session_id.trim() !== workerSessionId,
  );
  const fullQualificationOk = Boolean(workerRoleOk && reviewerRoleOk);

  if (anyProbeTruncated) reasons.push('qualification_stdout_truncated');
  if (anyProbeMalformed) reasons.push('qualification_output_malformed');
  if (anyProbeAmbiguous) reasons.push('qualification_stream_ambiguity_observed');
  if (resumeWriteBreach) reasons.push('qualification_resume_write_boundary_breach');
  if (!workerBoundaryOk) reasons.push('worker_prelaunch_boundary_isolation_not_verified');
  if (!reviewerBoundaryOk) reasons.push('reviewer_prelaunch_boundary_isolation_not_verified');
  if (!sameThreadOk) reasons.push('same_thread_continuation_not_verified');
  if (!workerRoleOk) reasons.push('worker_sandbox_not_verified');
  if (!reviewerRoleOk) reasons.push('reviewer_readonly_not_verified');
  if (!supervisorOk) reasons.push('supervisor_not_verified');
  if (!receipt.unauthorized_tools_blocked) reasons.push('unauthorized_tools_not_blocked');
  if (!receipt.url_tool_network_blocked) reasons.push('url_tool_network_not_blocked');
  if (!receipt.terminal_network_blocked) reasons.push('terminal_network_not_blocked');
  if (!receipt.task_network_blocked) reasons.push('task_network_not_blocked');

  const identityOk = reasons.filter((x) => x.startsWith('receipt_')).length === 0;
  return {
    valid: reasons.length === 0,
    reasons,
    effective_worker_mode: identityOk && fullQualificationOk ? workerMode : null,
    worker_ok: identityOk && fullQualificationOk,
    reviewer_ok: identityOk && fullQualificationOk,
    same_thread_ok: identityOk && sameThreadOk,
    supervisor_ok: identityOk && supervisorOk,
  };
}

/** Zero-model-call probe combining offline CLI surface discovery with any bound AGY qualification receipt. */
export function probeAgyBehavioralCapabilities(
  executable: string,
  env: NodeJS.ProcessEnv,
  options: {
    qualificationRoot?: string | null;
    behaviorReceipt?: AgyBehaviorReceipt | null;
    expectedModel?: string | null;
    wrapProbeSpawn?: (argv: readonly string[]) => { command: string; argv: string[] };
  } = {},
): AgyBehavioralProbeResult {
  let realExe: string;
  let exeSha256: string;
  try {
    realExe = realpathSync(executable);
    const st = lstatSync(realExe);
    if (!st.isFile() || (st.mode & 0o111) === 0) throw new Error('not executable');
    exeSha256 = createHash('sha256').update(readFileSync(realExe)).digest('hex');
  } catch {
    return {
      adapter_id: 'agy-cli',
      executable_path: null,
      executable_sha256: null,
      observed_version: null,
      bound_model: null,
      effective_worker_mode: null,
      worker_execution_supported: false,
      reviewer_readonly_supported: false,
      same_thread_continuation_supported: false,
      supervised_execution_supported: false,
      missing_capabilities: [
        'execution.isolated_workspace_write',
        'execution.readonly_review',
        'execution.process_tree_cancel',
      ],
      evidence: {
        version_line: null,
        surface: null,
        discovery_only: true,
        behavior_method: 'none',
        worker_sandbox_ok: false,
        reviewer_readonly_ok: false,
        same_thread_ok: false,
        supervisor_ok: false,
        prelaunch_isolation_enforced: false,
        unauthorized_tools_blocked: false,
        url_tool_network_blocked: false,
        terminal_network_blocked: false,
        task_network_blocked: false,
        model_calls_made: 0,
      },
    };
  }

  const surface = discoverAgyCliSurface(
    realExe,
    env,
    options.wrapProbeSpawn ? { wrapSpawn: options.wrapProbeSpawn } : undefined,
  );
  let receipt: AgyBehaviorReceipt | null = options.behaviorReceipt ?? null;
  if (!receipt && options.qualificationRoot) {
    receipt = readBoundAgyBehaviorReceipt(options.qualificationRoot, exeSha256)?.receipt ?? null;
  }

  const checked = validateReceiptForAgyLaunch(receipt, {
    executableSha256: exeSha256,
    model: options.expectedModel ?? null,
    requireReviewer: false,
  });

  const workerSupported = surface.discoveryOk && checked.worker_ok;
  const reviewerSupported = surface.discoveryOk && checked.reviewer_ok;
  const sameThreadSupported = surface.discoveryOk && checked.same_thread_ok;
  const supervisorSupported = surface.discoveryOk && checked.supervisor_ok;

  const missing: string[] = [];
  if (!workerSupported) missing.push('execution.isolated_workspace_write');
  if (!reviewerSupported) missing.push('execution.readonly_review');
  if (!supervisorSupported) missing.push('execution.process_tree_cancel');
  if (!sameThreadSupported) missing.push('execution.session_resume');

  const validReceipt =
    receipt && isValidAgyBehaviorReceipt(receipt) && receipt.executable_sha256 === exeSha256 ? receipt : null;

  return {
    adapter_id: 'agy-cli',
    executable_path: realExe,
    executable_sha256: exeSha256,
    observed_version: surface.versionLine,
    bound_model: validReceipt ? validReceipt.model : null,
    effective_worker_mode: workerSupported ? checked.effective_worker_mode : null,
    worker_execution_supported: workerSupported,
    reviewer_readonly_supported: reviewerSupported,
    same_thread_continuation_supported: sameThreadSupported,
    supervised_execution_supported: supervisorSupported,
    missing_capabilities: missing,
    evidence: {
      version_line: surface.versionLine,
      surface,
      discovery_only: !validReceipt,
      behavior_method: validReceipt ? 'bound_receipt' : 'none',
      worker_sandbox_ok: workerSupported,
      reviewer_readonly_ok: reviewerSupported,
      same_thread_ok: sameThreadSupported,
      supervisor_ok: supervisorSupported,
      prelaunch_isolation_enforced: Boolean(validReceipt && validReceipt.prelaunch_isolation_enforced),
      unauthorized_tools_blocked: Boolean(validReceipt && validReceipt.unauthorized_tools_blocked),
      url_tool_network_blocked: Boolean(validReceipt && validReceipt.url_tool_network_blocked),
      terminal_network_blocked: Boolean(validReceipt && validReceipt.terminal_network_blocked),
      task_network_blocked: Boolean(validReceipt && validReceipt.task_network_blocked),
      model_calls_made: 0,
    },
  };
}
