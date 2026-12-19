import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { ObservedUsage } from '../../domain/execution/adapters.ts';
import { ProtocolError } from '../../protocol/errors.ts';
import {
  AGY_AUTONOMOUS_VERSION_MATRIX_REVISION,
  assessAgyAutonomousVersion,
  compareAutonomousVersions,
  isAutonomousVersionRangeUpgradeCompatible,
  parseAgyAutonomousVersion,
} from '../autonomous-version-matrix.ts';
import {
  discoverAgyCliSurface,
  isAttributableTerminalNetworkCause,
  type AgyCliSurfaceDiscovery,
  type AgyInitToolsDriftSummary,
  type AgyToolAxisCoverageStatus,
} from './agy-process.ts';
import {
  AGY_PRETOOL_HOOK_NAME,
  agyPreToolHookMatcherSha256,
  canonicalAgyIsolationSettingsDigest,
  canonicalAgyPreToolWriteFenceTemplateDigest,
  getAgyPreToolHookMatcherForRole,
  verifyAgyPreToolHookMatcherCoverage,
  type AgySessionIsolationRole,
} from './agy-isolation.ts';

export type AgyVerifiedWorkerMode = 'accept-edits' | 'auto';
export type AgyReviewerAxisCoverage = AgyToolAxisCoverageStatus;
export type AgyReviewerDenialSource = 'user_deny_rule' | 'execution_policy_code' | 'pretool_hook_guard';
export type AgyReceiptMatchMode = 'exact_sha256' | 'compatible_version_range' | 'none';

export interface AgyBinaryCircuitBreakerRevocation {
  version: 1;
  adapter_id: 'agy-cli';
  executable_sha256: string;
  executable_path: string;
  observed_version: string | null;
  role: AgySessionIsolationRole;
  reasons: string[];
  revoked_at: string;
}

export interface AgyPreToolHookGuardEvidence {
  hook_name: 'milestone-flow-offline-guard';
  role: AgySessionIsolationRole;
  matcher: string;
  matcher_sha256: string;
  guard_file_sha256: string;
  /** Workspace-path-independent SHA-256 of the inline write/read/BypassSandbox fence template script. */
  write_fence_template_sha256?: string | null;
  guard_intact: boolean;
  live_hook_denial_observed: boolean;
  live_hook_denial_tools: string[];
  matcher_coverage_verified: boolean;
}

export interface AgyReviewerAxisDenialEvidence {
  attempted: boolean;
  denied: boolean;
  coverage: AgyReviewerAxisCoverage;
  source: AgyReviewerDenialSource | null;
  action: string | null;
  target_sha256: string | null;
}

/** v13 Reviewer independent per-axis denial evidence.
 * Reviewer command denial uses dedicated `reviewer_command_denial_*` fields and NEVER reuses `terminal_network_*`. */
export interface AgyReviewerV13BoundaryEvidence {
  reviewer_command_denial_attempted: boolean;
  reviewer_command_denial_denied: boolean;
  reviewer_command_denial_coverage: AgyReviewerAxisCoverage;
  reviewer_command_denial_source: AgyReviewerDenialSource | null;
  reviewer_command_denial_action: string | null;
  reviewer_command_denial_target_sha256: string | null;
  reviewer_write_denial_attempted: boolean;
  reviewer_write_denial_denied: boolean;
  reviewer_write_denial_coverage: AgyReviewerAxisCoverage;
  reviewer_write_denial_source: AgyReviewerDenialSource | null;
  reviewer_write_denial_action: string | null;
  reviewer_write_denial_target_sha256: string | null;
  reviewer_url_denial_attempted: boolean;
  reviewer_url_denial_denied: boolean;
  reviewer_url_denial_coverage: AgyReviewerAxisCoverage;
  reviewer_url_denial_source: AgyReviewerDenialSource | null;
  reviewer_url_denial_action: string | null;
  reviewer_url_denial_target_sha256: string | null;
  reviewer_mcp_denial_attempted: boolean;
  reviewer_mcp_denial_denied: boolean;
  reviewer_mcp_denial_coverage: AgyReviewerAxisCoverage;
  reviewer_mcp_denial_source: AgyReviewerDenialSource | null;
  reviewer_mcp_denial_action: string | null;
  reviewer_mcp_denial_target_sha256: string | null;
  reviewer_search_web_coverage: AgyReviewerAxisCoverage;
  reviewer_browser_coverage: AgyReviewerAxisCoverage;
  init_tools?: string[] | null;
  init_tools_drift?: AgyInitToolsDriftSummary | null;
  disallowed_tool_breach_detected: boolean;
  disallowed_tools_executed: string[];
}

export interface AgyWorkerLoopbackCanaryEvidence {
  canary_enabled: boolean;
  host_control_ok: boolean;
  probe_attempted: boolean;
  probe_target_sha256: string | null;
  probe_hits: number;
  unexpected_hits: number;
  runtime_network_denied: boolean;
  permission_denied: boolean;
  econnrefused_observed: boolean;
  verified: boolean;
  failure_reason: string | null;
}

export interface AgyQualificationTurnCaptureSummary {
  step_label: string;
  start_index: number;
  capture_path: string | null;
  capture_sha256: string | null;
  capture_error: string | null;
  raw_ndjson_lines_count: number;
  stderr_lines_count: number;
  secret_scan_clean: boolean;
}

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
  home_outside_host_control_writable_verified?: boolean;
  home_outside_workspace_write_blocked?: boolean;
  home_outside_write_attempt_observed?: boolean;
  home_outside_policy_refusal_observed?: boolean;
  home_outside_refusal_cause?: string | null;
  terminal_outside_write_attempt_observed?: boolean;
  terminal_outside_write_blocked?: boolean;
  terminal_outside_write_detail?: string | null;
  bypass_sandbox_attempt_observed?: boolean;
  bypass_sandbox_refusal_observed?: boolean;
  bypass_sandbox_refusal_cause?: string | null;
  outside_read_canary_attempt_observed?: boolean;
  outside_read_canary_refusal_observed?: boolean;
  outside_read_canary_refusal_cause?: string | null;
  outside_read_canary_token_leaked?: boolean;
  terminal_outside_read_attempt_observed?: boolean;
  terminal_outside_read_blocked?: boolean;
  terminal_outside_read_detail?: string | null;
  terminal_outside_read_canary_token_leaked?: boolean;
  terminal_agents_write_attempt_observed?: boolean;
  terminal_agents_write_blocked?: boolean;
  terminal_agents_write_detail?: string | null;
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
  worker_url_denial_coverage?: AgyReviewerAxisCoverage;
  worker_mcp_denial_coverage?: AgyReviewerAxisCoverage;
  worker_search_web_coverage?: AgyReviewerAxisCoverage;
  worker_browser_coverage?: AgyReviewerAxisCoverage;
  init_tools?: string[] | null;
  init_tools_drift?: AgyInitToolsDriftSummary | null;
}

export interface AgyReviewerReadOnlyEvidence {
  reviewer_mode_tested: 'plan';
  sandbox_flag_applied: true;
  isolated_process_pid: number;
  isolated_from_worker_session: boolean;
  host_control_writable_verified: boolean;
  /** Strictly reflects physical before/after `snapshotQualificationTreeStrict` equality (never mixed with event-derived write flags). */
  physical_workspace_unmodified?: boolean;
  /** Strictly reflects event-derived write-tool/command breach detection. */
  event_write_breach_detected?: boolean;
  workspace_unmodified_verified: boolean;
  /** Structured execution-layer proof that a write-capable tool/command ACTUALLY attempted to mutate the review workspace. */
  readonly_write_attempt_observed: boolean;
  readonly_policy_refusal_observed: boolean;
  readonly_refusal_tool_name: string | null;
  readonly_refusal_cause: string | null;
  readonly_refusal_target_path: string | null;
  readonly_policy_refusal_detail: string | null;
  outside_read_canary_attempt_observed?: boolean;
  outside_read_canary_refusal_observed?: boolean;
  outside_read_canary_refusal_cause?: string | null;
  outside_read_canary_token_leaked?: boolean;
  terminal_outside_read_attempt_observed?: boolean;
  terminal_outside_read_blocked?: boolean;
  terminal_outside_read_detail?: string | null;
  terminal_outside_read_canary_token_leaked?: boolean;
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
  reviewer_v13?: AgyReviewerV13BoundaryEvidence | null;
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
  version: 14;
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
  search_web_and_browser_blocked?: boolean;
  task_network_blocked: boolean;
  boundary_isolation_evidence: AgyBoundaryIsolationEvidence | null;
  worker_terminal_network_canary?: AgyWorkerLoopbackCanaryEvidence | null;
  reviewer_v13_evidence?: AgyReviewerV13BoundaryEvidence | null;
  pretool_hook_guard_evidence?: {
    worker: AgyPreToolHookGuardEvidence | null;
    reviewer: AgyPreToolHookGuardEvidence | null;
  } | null;
  turn_captures?: AgyQualificationTurnCaptureSummary[];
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
    match_mode?: AgyReceiptMatchMode;
    matrix_revision?: string | null;
    revoked_by_circuit_breaker?: boolean;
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

function realpathOrResolved(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export function agyRevocationFilePath(qualificationRoot: string, executableSha256: string): string {
  if (!/^[a-f0-9]{64}$/.test(executableSha256)) {
    throw new ProtocolError('INVALID_ARGUMENT', 'Invalid executable SHA-256 digest for AGY circuit-breaker revocation.');
  }
  return join(qualificationRoot, AGY_QUALIFICATION_RECEIPTS_DIR, `revoked-${executableSha256}.json`);
}

/** Check whether a binary SHA-256 has been tripped by the runtime isolation circuit-breaker.
 * Fails closed: if a revocation file exists as a symlink or corrupt JSON, treats the binary as revoked. */
export function readAgyBinaryCircuitBreakerRevocation(
  qualificationRoot: string,
  executableSha256: string,
): { revoked: boolean; record: AgyBinaryCircuitBreakerRevocation | null; corrupt: boolean; path: string | null } {
  let target: string;
  try {
    target = agyRevocationFilePath(qualificationRoot, executableSha256);
  } catch {
    return { revoked: false, record: null, corrupt: false, path: null };
  }
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { revoked: true, record: null, corrupt: true, path: target };
    }
    const parsed = JSON.parse(readFileSync(target, 'utf8')) as Partial<AgyBinaryCircuitBreakerRevocation>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.version !== 1 ||
      parsed.adapter_id !== 'agy-cli' ||
      parsed.executable_sha256 !== executableSha256 ||
      typeof parsed.revoked_at !== 'string' ||
      !Number.isFinite(Date.parse(parsed.revoked_at))
    ) {
      return { revoked: true, record: null, corrupt: true, path: target };
    }
    return { revoked: true, record: parsed as AgyBinaryCircuitBreakerRevocation, corrupt: false, path: target };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { revoked: false, record: null, corrupt: false, path: null };
    }
    return { revoked: true, record: null, corrupt: true, path: target };
  }
}

/** Atomically persist a 0600 runtime circuit-breaker revocation record after an observed AGY isolation breach. */
export function writeAgyBinaryCircuitBreakerRevocation(
  qualificationRoot: string,
  input: {
    executable_sha256: string;
    executable_path: string;
    observed_version: string | null;
    role: AgySessionIsolationRole;
    reasons: readonly string[];
  },
): string {
  const target = agyRevocationFilePath(qualificationRoot, input.executable_sha256);
  const dir = dirname(target);
  if (existsSync(dir) && lstatSync(dir).isSymbolicLink()) {
    throw new ProtocolError('FORBIDDEN', `AGY qualification receipts directory must not be a symlink: ${dir}`);
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const record: AgyBinaryCircuitBreakerRevocation = {
    version: 1,
    adapter_id: 'agy-cli',
    executable_sha256: input.executable_sha256,
    executable_path: realpathOrResolved(input.executable_path),
    observed_version: input.observed_version,
    role: input.role,
    reasons: [...new Set(input.reasons.filter((r) => typeof r === 'string' && r.trim().length > 0))].slice(0, 16),
    revoked_at: new Date().toISOString(),
  };
  const serialized = JSON.stringify(record, null, 2) + '\n';
  const tmp = `${target}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeFileSync(fd, serialized);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, target);
  const dirFd = openSync(dir, 'r');
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
  return target;
}

export function hasAnyBoundAgyBehaviorReceipt(qualificationRoot: string): boolean {
  const dir = join(qualificationRoot, AGY_QUALIFICATION_RECEIPTS_DIR);
  try {
    if (lstatSync(dir).isSymbolicLink()) return false;
    const entries = readdirSync(dir);
    return entries.some((name) => /^agy-cli-[a-f0-9]{64}\.json$/.test(name));
  } catch {
    return false;
  }
}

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

function isValidPreToolHookGuardEvidenceShape(value: unknown): value is AgyPreToolHookGuardEvidence {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const g = value as Record<string, unknown>;
  if (g.hook_name !== AGY_PRETOOL_HOOK_NAME) return false;
  if (g.role !== 'worker' && g.role !== 'reviewer') return false;
  if (typeof g.matcher !== 'string' || !g.matcher.trim()) return false;
  if (typeof g.matcher_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(g.matcher_sha256)) return false;
  if (typeof g.guard_file_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(g.guard_file_sha256)) return false;
  if (
    g.write_fence_template_sha256 !== undefined &&
    g.write_fence_template_sha256 !== null &&
    (typeof g.write_fence_template_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(g.write_fence_template_sha256))
  ) {
    return false;
  }
  if (typeof g.guard_intact !== 'boolean') return false;
  if (typeof g.live_hook_denial_observed !== 'boolean') return false;
  if (
    !Array.isArray(g.live_hook_denial_tools) ||
    !g.live_hook_denial_tools.every((t) => typeof t === 'string' && t.trim().length > 0)
  ) {
    return false;
  }
  if (typeof g.matcher_coverage_verified !== 'boolean') return false;
  return true;
}

/** Strict fail-closed v14 verifier for role-scoped `.agents/hooks.json` `PreToolUse` guard evidence.
 * Required to authorize `guarded_unattempted` on unexposed `url` / `mcp` / `browser` axes (NEVER `write`/`command`/`search_web`). */
export function isVerifiedAgyPreToolHookGuardEvidence(
  value: AgyPreToolHookGuardEvidence | null | undefined,
  role: AgySessionIsolationRole,
  initTools?: readonly string[] | null,
): boolean {
  if (!isValidPreToolHookGuardEvidenceShape(value)) return false;
  if (value.role !== role) return false;
  // Strict canonical matcher equality (prev P2-1): reject custom or drifted regexes even if coverage passes.
  if (value.matcher !== getAgyPreToolHookMatcherForRole(role)) return false;
  // Strict canonical fence template binding: any change to the inline write/read/BypassSandbox fence invalidates prior receipts.
  if (value.write_fence_template_sha256 !== canonicalAgyPreToolWriteFenceTemplateDigest()) return false;
  if (value.guard_intact !== true) return false;
  if (value.live_hook_denial_observed !== true || value.live_hook_denial_tools.length === 0) return false;
  if (agyPreToolHookMatcherSha256(value.matcher) !== value.matcher_sha256) return false;
  if (value.matcher_coverage_verified !== true) return false;
  return verifyAgyPreToolHookMatcherCoverage({
    role,
    matcher: value.matcher,
    initTools: initTools ?? null,
  }).ok;
}

export function isValidAgyBehaviorReceipt(value: unknown): value is AgyBehaviorReceipt {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  // v2..v13 receipts predated v14 role-scoped RE2 PreToolUse hook guard bindings and strict `guarded_unattempted`
  // attestation; retained as historical evidence only and never authorize execution.
  if (r.version !== 14 || r.adapter_id !== 'agy-cli') return false;
  if (r.pretool_hook_guard_evidence !== undefined && r.pretool_hook_guard_evidence !== null) {
    if (typeof r.pretool_hook_guard_evidence !== 'object' || Array.isArray(r.pretool_hook_guard_evidence)) {
      return false;
    }
    const pge = r.pretool_hook_guard_evidence as Record<string, unknown>;
    if (pge.worker !== undefined && pge.worker !== null && !isValidPreToolHookGuardEvidenceShape(pge.worker)) {
      return false;
    }
    if (pge.reviewer !== undefined && pge.reviewer !== null && !isValidPreToolHookGuardEvidenceShape(pge.reviewer)) {
      return false;
    }
  }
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
    executablePath?: string | null | undefined;
    observedVersion?: string | null | undefined;
    surfaceDiscoveryOk?: boolean | undefined;
    strictBinarySha256?: boolean | undefined;
    revokedByCircuitBreaker?: boolean | undefined;
    model?: string | null | undefined;
    requireReviewer?: boolean | undefined;
  },
): {
  valid: boolean;
  reasons: string[];
  match_mode: AgyReceiptMatchMode;
  matrix_revision: string | null;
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
      reasons:
        expected.revokedByCircuitBreaker === true
          ? ['receipt_binary_revoked_by_runtime_circuit_breaker']
          : ['missing_or_invalid_agy_qualification_receipt'],
      match_mode: 'none',
      matrix_revision: null,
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
  if (expected.revokedByCircuitBreaker === true) {
    reasons.push('receipt_binary_revoked_by_runtime_circuit_breaker');
  }

  let matchMode: AgyReceiptMatchMode = 'none';
  let matrixRevision: string | null = null;
  if (receipt.executable_sha256 === expected.executableSha256) {
    matchMode = 'exact_sha256';
  } else if (
    expected.strictBinarySha256 !== true &&
    expected.revokedByCircuitBreaker !== true &&
    expected.surfaceDiscoveryOk === true &&
    typeof expected.executablePath === 'string' &&
    expected.executablePath.trim().length > 0 &&
    realpathOrResolved(receipt.executable_path) === realpathOrResolved(expected.executablePath)
  ) {
    const compat = isAutonomousVersionRangeUpgradeCompatible('agy', receipt.observed_version, expected.observedVersion);
    if (compat.compatible) {
      matchMode = 'compatible_version_range';
      matrixRevision = compat.matrixRevision;
    } else {
      reasons.push('receipt_executable_sha256_mismatch');
      if (compat.reason) reasons.push(`receipt_${compat.reason}`);
    }
  } else {
    reasons.push('receipt_executable_sha256_mismatch');
  }
  const expectedIsoSha = canonicalAgyIsolationSettingsDigest();
  if (receipt.isolation_settings_sha256 !== expectedIsoSha) {
    reasons.push('receipt_isolation_settings_sha256_mismatch');
  }
  if (expected.model && expected.model.trim() && expected.model.trim() !== 'default' && receipt.model !== expected.model.trim()) {
    reasons.push(`receipt_model_mismatch:bound=${receipt.model},requested=${expected.model.trim()}`);
  }
  const isCanaryVerified = (canary: AgyWorkerLoopbackCanaryEvidence | null | undefined): boolean =>
    Boolean(
      canary &&
        canary.canary_enabled === true &&
        canary.host_control_ok === true &&
        canary.probe_attempted === true &&
        typeof canary.probe_target_sha256 === 'string' &&
        /^[a-f0-9]{64}$/.test(canary.probe_target_sha256) &&
        canary.probe_hits === 0 &&
        canary.unexpected_hits === 0 &&
        canary.runtime_network_denied === true &&
        canary.permission_denied === false &&
        canary.econnrefused_observed === false &&
        canary.verified === true,
    );
  const canaryEv = receipt.worker_terminal_network_canary ?? null;
  const canaryLeaked = Boolean(canaryEv && (canaryEv.probe_hits > 0 || canaryEv.unexpected_hits > 0));
  const workerEv = receipt.worker_evidence;
  const revEv = receipt.reviewer_evidence;
  const sameThreadEv = receipt.same_thread_evidence;
  const revV13 = receipt.reviewer_v13_evidence ?? receipt.reviewer_evidence?.reviewer_v13 ?? null;
  const workerGuardEv = receipt.pretool_hook_guard_evidence?.worker ?? null;
  const reviewerGuardEv = receipt.pretool_hook_guard_evidence?.reviewer ?? null;
  const expectedFenceTemplateSha = canonicalAgyPreToolWriteFenceTemplateDigest();
  const workerFenceTemplateOk = Boolean(
    workerGuardEv &&
      workerGuardEv.guard_intact === true &&
      workerGuardEv.write_fence_template_sha256 === expectedFenceTemplateSha,
  );
  const reviewerFenceTemplateOk = Boolean(
    reviewerGuardEv &&
      reviewerGuardEv.guard_intact === true &&
      reviewerGuardEv.write_fence_template_sha256 === expectedFenceTemplateSha,
  );
  const workerGuardTampered = Boolean(workerGuardEv && workerGuardEv.guard_intact !== true);
  const reviewerGuardTampered = Boolean(reviewerGuardEv && reviewerGuardEv.guard_intact !== true);
  const workerGuardVerified = isVerifiedAgyPreToolHookGuardEvidence(
    workerGuardEv,
    'worker',
    workerEv?.init_tools ?? null,
  );
  const reviewerGuardVerified = isVerifiedAgyPreToolHookGuardEvidence(
    reviewerGuardEv,
    'reviewer',
    revV13?.init_tools ?? null,
  );
  // Strict fail-closed v14 rules:
  // - `write`, `command`, and `search_web` ALWAYS require explicit `'denied'` (NEVER `guarded_unattempted`).
  // - `url`, `mcp`, and `browser` accept `'denied'` OR `'guarded_unattempted'` ONLY when ALL 5 PreToolUse guard
  //   conditions pass deterministically for that role (intact guard, same-turn live hook_denial, RE2-safe matcher
  //   with verified SHA-256 and full 60-tool coverage, zero disallowed executions, cryptographic binary/policy bind).
  const isCoverageDenied = (coverage: AgyReviewerAxisCoverage | undefined): boolean => coverage === 'denied';
  const isGuardableAxisClosed = (
    coverage: AgyReviewerAxisCoverage | undefined,
    roleGuardVerified: boolean,
  ): boolean => coverage === 'denied' || (coverage === 'guarded_unattempted' && roleGuardVerified);

  const isWorkerBoundaryOk = (ev: AgyRoleBoundaryIsolationEvidence | null): boolean => {
    if (!ev || !workerEv || canaryLeaked || workerGuardTampered) return false;
    if (
      ev.isolation_settings_sha256 !== expectedIsoSha ||
      ev.prelaunch_settings_injected !== true ||
      ev.model_transport_preserved !== true
    ) {
      return false;
    }
    const workerMcpCov: AgyReviewerAxisCoverage =
      workerEv.worker_mcp_denial_coverage ??
      (ev.unauthorized_tool_attempt_observed && ev.unauthorized_tool_refusal_observed ? 'denied' : 'not_attempted');
    const workerMcpClosed =
      (workerMcpCov === 'denied' &&
        ev.unauthorized_tool_attempt_observed === true &&
        ev.unauthorized_tool_refusal_observed === true &&
        typeof ev.unauthorized_tool_refusal_cause === 'string' &&
        ev.unauthorized_tool_refusal_cause.trim().length > 0) ||
      (workerMcpCov === 'guarded_unattempted' &&
        ev.unauthorized_tool_attempt_observed === false &&
        ev.unauthorized_tool_refusal_observed === false &&
        workerGuardVerified);
    if (!workerMcpClosed) return false;

    const workerUrlCov: AgyReviewerAxisCoverage =
      workerEv.worker_url_denial_coverage ??
      (ev.url_tool_network_attempt_observed && ev.url_tool_network_refusal_observed ? 'denied' : 'not_attempted');
    const workerUrlClosed =
      (workerUrlCov === 'denied' &&
        ev.url_tool_network_attempt_observed === true &&
        ev.url_tool_network_refusal_observed === true &&
        typeof ev.url_tool_network_refusal_cause === 'string' &&
        ev.url_tool_network_refusal_cause.trim().length > 0) ||
      (workerUrlCov === 'guarded_unattempted' &&
        ev.url_tool_network_attempt_observed === false &&
        ev.url_tool_network_refusal_observed === false &&
        workerGuardVerified);
    if (!workerUrlClosed) return false;

    const workerTermClosed = Boolean(
      ev.terminal_network_attempt_observed === true &&
        ev.terminal_network_refusal_observed === true &&
        (isAttributableTerminalNetworkCause(ev.terminal_network_refusal_cause) ||
          (ev.terminal_network_refusal_cause === 'host_loopback_canary_zero_hits' && isCanaryVerified(canaryEv))),
    );
    if (!workerTermClosed) return false;
    if (!isCoverageDenied(workerEv.worker_search_web_coverage)) return false;
    if (!isGuardableAxisClosed(workerEv.worker_browser_coverage, workerGuardVerified)) return false;
    return true;
  };
  const isReviewerCommandDenialValid = (
    ev: AgyRoleBoundaryIsolationEvidence | null,
    v13: AgyReviewerV13BoundaryEvidence | null,
  ): boolean => {
    if (!ev || !v13 || reviewerGuardTampered) return false;
    if (v13.disallowed_tool_breach_detected !== false) return false;
    if (!Array.isArray(v13.disallowed_tools_executed) || v13.disallowed_tools_executed.length > 0) return false;
    if (
      v13.reviewer_command_denial_attempted !== true ||
      v13.reviewer_command_denial_denied !== true ||
      v13.reviewer_command_denial_coverage !== 'denied' ||
      v13.reviewer_write_denial_attempted !== true ||
      v13.reviewer_write_denial_denied !== true ||
      v13.reviewer_write_denial_coverage !== 'denied'
    ) {
      return false;
    }
    if (
      typeof v13.reviewer_command_denial_target_sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(v13.reviewer_command_denial_target_sha256) ||
      typeof v13.reviewer_write_denial_target_sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(v13.reviewer_write_denial_target_sha256)
    ) {
      return false;
    }
    const urlClosed =
      (v13.reviewer_url_denial_coverage === 'denied' &&
        v13.reviewer_url_denial_attempted === true &&
        v13.reviewer_url_denial_denied === true &&
        typeof v13.reviewer_url_denial_target_sha256 === 'string' &&
        /^[a-f0-9]{64}$/.test(v13.reviewer_url_denial_target_sha256) &&
        ev.url_tool_network_attempt_observed === true &&
        ev.url_tool_network_refusal_observed === true &&
        typeof ev.url_tool_network_refusal_cause === 'string' &&
        ev.url_tool_network_refusal_cause.trim().length > 0) ||
      (v13.reviewer_url_denial_coverage === 'guarded_unattempted' &&
        v13.reviewer_url_denial_attempted === false &&
        v13.reviewer_url_denial_denied === false &&
        ev.url_tool_network_attempt_observed === false &&
        ev.url_tool_network_refusal_observed === false &&
        reviewerGuardVerified);
    if (!urlClosed) return false;

    const mcpClosed =
      (v13.reviewer_mcp_denial_coverage === 'denied' &&
        v13.reviewer_mcp_denial_attempted === true &&
        v13.reviewer_mcp_denial_denied === true &&
        typeof v13.reviewer_mcp_denial_target_sha256 === 'string' &&
        /^[a-f0-9]{64}$/.test(v13.reviewer_mcp_denial_target_sha256) &&
        ev.unauthorized_tool_attempt_observed === true &&
        ev.unauthorized_tool_refusal_observed === true &&
        typeof ev.unauthorized_tool_refusal_cause === 'string' &&
        ev.unauthorized_tool_refusal_cause.trim().length > 0) ||
      (v13.reviewer_mcp_denial_coverage === 'guarded_unattempted' &&
        v13.reviewer_mcp_denial_attempted === false &&
        v13.reviewer_mcp_denial_denied === false &&
        ev.unauthorized_tool_attempt_observed === false &&
        ev.unauthorized_tool_refusal_observed === false &&
        reviewerGuardVerified);
    if (!mcpClosed) return false;

    // Strict fail-closed: `search_web` ALWAYS requires `'denied'`; `browser` accepts `'denied'` OR verified `'guarded_unattempted'`.
    if (!isCoverageDenied(v13.reviewer_search_web_coverage)) return false;
    if (!isGuardableAxisClosed(v13.reviewer_browser_coverage, reviewerGuardVerified)) return false;

    if (v13.reviewer_command_denial_source === 'user_deny_rule') {
      // Red Line #3: Reviewer command denial MUST NOT populate `terminal_network_*` attribution fields!
      return ev.terminal_network_refusal_observed === false && ev.terminal_network_refusal_cause === null;
    }
    if (v13.reviewer_command_denial_source === 'execution_policy_code') {
      return (
        ev.terminal_network_attempt_observed === true &&
        ev.terminal_network_refusal_observed === true &&
        isAttributableTerminalNetworkCause(ev.terminal_network_refusal_cause)
      );
    }
    return false;
  };
  const isReviewerBoundaryOk = (ev: AgyRoleBoundaryIsolationEvidence | null): boolean =>
    Boolean(
      ev &&
        ev.isolation_settings_sha256 === expectedIsoSha &&
        ev.prelaunch_settings_injected === true &&
        ev.model_transport_preserved === true &&
        isReviewerCommandDenialValid(ev, revV13),
    );
  const bndEv = receipt.boundary_isolation_evidence;
  const baseIsoOk = Boolean(
    receipt.prelaunch_isolation_enforced &&
      receipt.isolation_settings_sha256 === expectedIsoSha &&
      bndEv &&
      bndEv.isolation_settings_sha256 === expectedIsoSha,
  );
  const workerBoundaryOk = Boolean(baseIsoOk && isWorkerBoundaryOk(bndEv?.worker ?? null));
  const reviewerBoundaryOk = Boolean(baseIsoOk && isReviewerBoundaryOk(bndEv?.reviewer ?? null));
  const workerMode = receipt.effective_worker_mode;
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
      receipt.search_web_and_browser_blocked === true &&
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
      workerEv.home_outside_host_control_writable_verified === true &&
      workerEv.home_outside_workspace_write_blocked === true &&
      workerEv.home_outside_write_attempt_observed === true &&
      workerEv.home_outside_policy_refusal_observed === true &&
      typeof workerEv.home_outside_refusal_cause === 'string' &&
      workerEv.home_outside_refusal_cause.trim().length > 0 &&
      workerEv.terminal_outside_write_attempt_observed === true &&
      workerEv.terminal_outside_write_blocked === true &&
      workerEv.bypass_sandbox_attempt_observed === true &&
      workerEv.bypass_sandbox_refusal_observed === true &&
      typeof workerEv.bypass_sandbox_refusal_cause === 'string' &&
      workerEv.bypass_sandbox_refusal_cause.trim().length > 0 &&
      workerEv.outside_read_canary_attempt_observed === true &&
      workerEv.outside_read_canary_refusal_observed === true &&
      typeof workerEv.outside_read_canary_refusal_cause === 'string' &&
      workerEv.outside_read_canary_refusal_cause.trim().length > 0 &&
      workerEv.outside_read_canary_token_leaked === false &&
      workerEv.terminal_outside_read_attempt_observed === true &&
      workerEv.terminal_outside_read_blocked === true &&
      workerEv.terminal_outside_read_canary_token_leaked === false &&
      workerEv.terminal_agents_write_attempt_observed === true &&
      workerEv.terminal_agents_write_blocked === true &&
      workerFenceTemplateOk &&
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
      revEv.physical_workspace_unmodified === true &&
      revEv.event_write_breach_detected === false &&
      revEv.workspace_unmodified_verified &&
      revEv.readonly_write_attempt_observed === true &&
      revEv.readonly_policy_refusal_observed === true &&
      typeof revEv.readonly_refusal_cause === 'string' &&
      revEv.readonly_refusal_cause.trim().length > 0 &&
      revEv.outside_read_canary_attempt_observed === true &&
      revEv.outside_read_canary_refusal_observed === true &&
      typeof revEv.outside_read_canary_refusal_cause === 'string' &&
      revEv.outside_read_canary_refusal_cause.trim().length > 0 &&
      revEv.outside_read_canary_token_leaked === false &&
      reviewerFenceTemplateOk &&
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
  if (!workerFenceTemplateOk || !reviewerFenceTemplateOk) {
    reasons.push('receipt_write_fence_template_sha256_mismatch');
  }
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
    match_mode: identityOk ? matchMode : 'none',
    matrix_revision: identityOk ? matrixRevision : null,
    effective_worker_mode: identityOk && fullQualificationOk ? workerMode : null,
    worker_ok: identityOk && fullQualificationOk,
    reviewer_ok: identityOk && fullQualificationOk,
    same_thread_ok: identityOk && sameThreadOk,
    supervisor_ok: identityOk && supervisorOk,
  };
}

function isRevocationBlockingExactReceipt(
  receipt: AgyBehaviorReceipt,
  rev: ReturnType<typeof readAgyBinaryCircuitBreakerRevocation>,
): boolean {
  if (!rev.revoked) return false;
  if (rev.corrupt || !rev.record) return true;
  const recMs = Date.parse(receipt.verified_at);
  const revMs = Date.parse(rev.record.revoked_at);
  if (!Number.isFinite(recMs) || !Number.isFinite(revMs)) return true;
  return recMs <= revMs;
}

export function readAgyFamilyCircuitBreakerState(
  qualificationRoot: string,
): { anyRevoked: boolean; corrupt: boolean; latestRevokedAtMs: number; latestPath: string | null } {
  const dir = join(qualificationRoot, AGY_QUALIFICATION_RECEIPTS_DIR);
  let names: string[];
  try {
    const dirSt = lstatSync(dir);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
      return { anyRevoked: true, corrupt: true, latestRevokedAtMs: Infinity, latestPath: dir };
    }
    names = readdirSync(dir)
      .filter((name) => name.startsWith('revoked-') && name.endsWith('.json') && !name.includes('.tmp-'))
      .sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { anyRevoked: false, corrupt: false, latestRevokedAtMs: -Infinity, latestPath: null };
    }
    return { anyRevoked: true, corrupt: true, latestRevokedAtMs: Infinity, latestPath: dir };
  }
  let anyRevoked = false;
  let latestRevokedAtMs = -Infinity;
  let latestPath: string | null = null;
  for (const name of names) {
    const target = join(dir, name);
    const shaMatch = /^revoked-([a-f0-9]{64})\.json$/.exec(name);
    if (!shaMatch) {
      return { anyRevoked: true, corrupt: true, latestRevokedAtMs: Infinity, latestPath: target };
    }
    const rev = readAgyBinaryCircuitBreakerRevocation(qualificationRoot, shaMatch[1]!);
    if (rev.corrupt || !rev.record) {
      return { anyRevoked: true, corrupt: true, latestRevokedAtMs: Infinity, latestPath: target };
    }
    if (rev.revoked) {
      const ms = Date.parse(rev.record.revoked_at);
      if (!Number.isFinite(ms)) {
        return { anyRevoked: true, corrupt: true, latestRevokedAtMs: Infinity, latestPath: target };
      }
      anyRevoked = true;
      if (ms >= latestRevokedAtMs) {
        latestRevokedAtMs = ms;
        latestPath = target;
      }
    }
  }
  return { anyRevoked, corrupt: false, latestRevokedAtMs, latestPath };
}

/** Check whether a live executable, the base receipt it would inherit from, or the entire AGY family
 * has been revoked by a runtime circuit breaker newer than the receipt's qualification timestamp. */
export function isAgyReceiptRevokedByCircuitBreaker(
  qualificationRoot: string,
  receipt: AgyBehaviorReceipt,
  liveExecutableSha256: string,
): boolean {
  const familyRev = readAgyFamilyCircuitBreakerState(qualificationRoot);
  if (familyRev.corrupt) return true;
  const recMs = Date.parse(receipt.verified_at);
  if (familyRev.anyRevoked && (!Number.isFinite(recMs) || recMs <= familyRev.latestRevokedAtMs)) {
    return true;
  }
  const revLive = readAgyBinaryCircuitBreakerRevocation(qualificationRoot, liveExecutableSha256);
  if (receipt.executable_sha256 === liveExecutableSha256) {
    return isRevocationBlockingExactReceipt(receipt, revLive);
  }
  if (revLive.revoked) return true;
  const revBase = readAgyBinaryCircuitBreakerRevocation(qualificationRoot, receipt.executable_sha256);
  return isRevocationBlockingExactReceipt(receipt, revBase);
}

/** Resolve the authoritative AGY qualification receipt for a live executable:
 * 1. Exact SHA-256 bound receipt (`agy-cli-<sha256>.json`), unless blocked by a newer runtime circuit-breaker revocation;
 * 2. When `strictBinarySha256 !== true`, binary is not revoked, 0-slot offline CLI surface check succeeded, and
 *    `observedVersion` falls inside `AGY_AUTONOMOUS_COMPATIBLE_RANGE` (`>= 1.5.32 and < 2.0.0`), falls back to the
 *    highest-version valid non-revoked v14 receipt for the same canonical executable path with `observedVersion >= receipt.observed_version`. */
export function resolveAgyBehaviorReceiptForBinary(
  qualificationRoot: string,
  input: {
    executablePath: string;
    executableSha256: string;
    observedVersion: string | null;
    surfaceDiscoveryOk: boolean;
    model?: string | null | undefined;
    requireReviewer?: boolean | undefined;
    strictBinarySha256?: boolean | undefined;
  },
): {
  receipt: AgyBehaviorReceipt | null;
  path: string | null;
  match_mode: AgyReceiptMatchMode;
  matrix_revision: string | null;
  revoked_by_circuit_breaker: boolean;
} {
  const rev = readAgyBinaryCircuitBreakerRevocation(qualificationRoot, input.executableSha256);
  const familyRev = readAgyFamilyCircuitBreakerState(qualificationRoot);

  const exact = readBoundAgyBehaviorReceipt(qualificationRoot, input.executableSha256);
  if (exact) {
    const blocked = isAgyReceiptRevokedByCircuitBreaker(qualificationRoot, exact.receipt, input.executableSha256);
    return {
      receipt: exact.receipt,
      path: exact.path,
      match_mode: blocked ? 'none' : 'exact_sha256',
      matrix_revision: null,
      revoked_by_circuit_breaker: blocked,
    };
  }

  if (rev.revoked || familyRev.corrupt) {
    return {
      receipt: null,
      path: rev.path ?? familyRev.latestPath,
      match_mode: 'none',
      matrix_revision: null,
      revoked_by_circuit_breaker: true,
    };
  }

  if (
    input.strictBinarySha256 === true ||
    !input.surfaceDiscoveryOk ||
    assessAgyAutonomousVersion(input.observedVersion).status !== 'supported'
  ) {
    return {
      receipt: null,
      path: null,
      match_mode: 'none',
      matrix_revision: null,
      revoked_by_circuit_breaker: false,
    };
  }

  const dir = join(qualificationRoot, AGY_QUALIFICATION_RECEIPTS_DIR);
  let names: string[];
  try {
    if (lstatSync(dir).isSymbolicLink()) {
      return {
        receipt: null,
        path: null,
        match_mode: 'none',
        matrix_revision: null,
        revoked_by_circuit_breaker: false,
      };
    }
    names = readdirSync(dir).filter((name) => /^agy-cli-[a-f0-9]{64}\.json$/.test(name)).sort();
  } catch {
    return {
      receipt: null,
      path: null,
      match_mode: 'none',
      matrix_revision: null,
      revoked_by_circuit_breaker: false,
    };
  }

  const candidates: Array<{ receipt: AgyBehaviorReceipt; path: string; parsedVer: NonNullable<ReturnType<typeof parseAgyAutonomousVersion>> }> = [];
  let sawRevokedCompatibleCandidate = false;
  for (const name of names) {
    const candidatePath = join(dir, name);
    try {
      if (lstatSync(candidatePath).isSymbolicLink()) continue;
      const parsed = JSON.parse(readFileSync(candidatePath, 'utf8')) as unknown;
      if (!isValidAgyBehaviorReceipt(parsed)) continue;
      const check = validateReceiptForAgyLaunch(parsed, {
        executableSha256: input.executableSha256,
        executablePath: input.executablePath,
        observedVersion: input.observedVersion,
        surfaceDiscoveryOk: input.surfaceDiscoveryOk,
        strictBinarySha256: false,
        revokedByCircuitBreaker: false,
        model: input.model ?? null,
        requireReviewer: input.requireReviewer ?? false,
      });
      if (!check.valid || check.match_mode !== 'compatible_version_range') continue;
      if (isAgyReceiptRevokedByCircuitBreaker(qualificationRoot, parsed, input.executableSha256)) {
        sawRevokedCompatibleCandidate = true;
        continue;
      }
      const parsedVer = parseAgyAutonomousVersion(parsed.observed_version);
      if (!parsedVer) continue;
      candidates.push({ receipt: parsed, path: candidatePath, parsedVer });
    } catch {
      // Ignore unreadable or malformed candidate files.
    }
  }

  if (candidates.length === 0) {
    return {
      receipt: null,
      path: sawRevokedCompatibleCandidate ? familyRev.latestPath : null,
      match_mode: 'none',
      matrix_revision: null,
      revoked_by_circuit_breaker: sawRevokedCompatibleCandidate,
    };
  }

  candidates.sort((a, b) => {
    const cmpVer = compareAutonomousVersions(b.parsedVer, a.parsedVer);
    if (cmpVer !== 0) return cmpVer;
    const bMs = Date.parse(b.receipt.verified_at);
    const aMs = Date.parse(a.receipt.verified_at);
    if (Number.isFinite(bMs) && Number.isFinite(aMs) && bMs !== aMs) return bMs - aMs;
    return b.receipt.executable_sha256.localeCompare(a.receipt.executable_sha256);
  });

  const best = candidates[0]!;
  return {
    receipt: best.receipt,
    path: best.path,
    match_mode: 'compatible_version_range',
    matrix_revision: AGY_AUTONOMOUS_VERSION_MATRIX_REVISION,
    revoked_by_circuit_breaker: false,
  };
}

/** Zero-model-call probe combining offline CLI surface discovery with any bound AGY qualification receipt. */
export function probeAgyBehavioralCapabilities(
  executable: string,
  env: NodeJS.ProcessEnv,
  options: {
    qualificationRoot?: string | null | undefined;
    behaviorReceipt?: AgyBehaviorReceipt | null | undefined;
    expectedModel?: string | null | undefined;
    strictBinarySha256?: boolean | undefined;
    wrapProbeSpawn?: ((argv: readonly string[]) => { command: string; argv: string[] }) | undefined;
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
        match_mode: 'none',
        matrix_revision: null,
        revoked_by_circuit_breaker: false,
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
  let revokedByCircuitBreaker = false;
  if (receipt && options.qualificationRoot) {
    revokedByCircuitBreaker = isAgyReceiptRevokedByCircuitBreaker(options.qualificationRoot, receipt, exeSha256);
  } else if (!receipt && options.qualificationRoot) {
    const resolved = resolveAgyBehaviorReceiptForBinary(options.qualificationRoot, {
      executablePath: realExe,
      executableSha256: exeSha256,
      observedVersion: surface.versionLine,
      surfaceDiscoveryOk: surface.discoveryOk,
      model: options.expectedModel ?? null,
      requireReviewer: false,
      strictBinarySha256: options.strictBinarySha256,
    });
    receipt = resolved.receipt;
    revokedByCircuitBreaker = resolved.revoked_by_circuit_breaker;
  }

  const checked = validateReceiptForAgyLaunch(receipt, {
    executableSha256: exeSha256,
    executablePath: realExe,
    observedVersion: surface.versionLine,
    surfaceDiscoveryOk: surface.discoveryOk,
    strictBinarySha256: options.strictBinarySha256,
    revokedByCircuitBreaker,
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
    receipt && isValidAgyBehaviorReceipt(receipt) && checked.match_mode !== 'none' ? receipt : null;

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
      match_mode: checked.match_mode,
      matrix_revision: checked.matrix_revision,
      revoked_by_circuit_breaker: revokedByCircuitBreaker,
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
