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
import {
  CODEX_AUTONOMOUS_VERSION_MATRIX_REVISION,
  assessCodexAutonomousVersion,
  compareAutonomousVersions,
  isAutonomousVersionRangeUpgradeCompatible,
  parseCodexAutonomousVersion,
} from '../autonomous-version-matrix.ts';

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

export type CodexReceiptMatchMode = 'exact_sha256' | 'compatible_version_range' | 'none';

export interface CodexBinaryCircuitBreakerRevocation {
  version: 1;
  adapter_id: 'codex-cli';
  executable_sha256: string;
  executable_path: string;
  observed_version: string | null;
  reasons: string[];
  revoked_at: string;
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
    match_mode?: CodexReceiptMatchMode;
    matrix_revision?: string | null;
    revoked_by_circuit_breaker?: boolean;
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

export function codexRevocationFilePath(qualificationRoot: string, executableSha256: string): string {
  if (!/^[a-f0-9]{64}$/.test(executableSha256)) {
    throw new ProtocolError('INVALID_ARGUMENT', 'Invalid executable SHA-256 digest for Codex circuit-breaker revocation.');
  }
  return join(realpathOrSelf(qualificationRoot), 'qualification-receipts', `revoked-${executableSha256}.json`);
}

export function readCodexBinaryCircuitBreakerRevocation(
  qualificationRoot: string,
  executableSha256: string,
): { revoked: boolean; record: CodexBinaryCircuitBreakerRevocation | null; corrupt: boolean; path: string | null } {
  let target: string;
  try {
    target = codexRevocationFilePath(qualificationRoot, executableSha256);
  } catch {
    return { revoked: false, record: null, corrupt: false, path: null };
  }
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { revoked: true, record: null, corrupt: true, path: target };
    }
    const parsed = JSON.parse(readFileSync(target, 'utf8')) as Partial<CodexBinaryCircuitBreakerRevocation>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.version !== 1 ||
      parsed.adapter_id !== 'codex-cli' ||
      parsed.executable_sha256 !== executableSha256 ||
      typeof parsed.revoked_at !== 'string' ||
      !Number.isFinite(Date.parse(parsed.revoked_at))
    ) {
      return { revoked: true, record: null, corrupt: true, path: target };
    }
    return { revoked: true, record: parsed as CodexBinaryCircuitBreakerRevocation, corrupt: false, path: target };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { revoked: false, record: null, corrupt: false, path: null };
    }
    return { revoked: true, record: null, corrupt: true, path: target };
  }
}

export function writeCodexBinaryCircuitBreakerRevocation(
  qualificationRoot: string,
  input: {
    executable_sha256: string;
    executable_path: string;
    observed_version: string | null;
    reasons: readonly string[];
  },
): string {
  const target = codexRevocationFilePath(qualificationRoot, input.executable_sha256);
  const dir = dirname(target);
  if (existsSync(dir) && lstatSync(dir).isSymbolicLink()) {
    throw new ProtocolError('FORBIDDEN', `Codex qualification receipts directory must not be a symlink: ${dir}`);
  }
  const record: CodexBinaryCircuitBreakerRevocation = {
    version: 1,
    adapter_id: 'codex-cli',
    executable_sha256: input.executable_sha256,
    executable_path: realpathOrSelf(input.executable_path),
    observed_version: input.observed_version,
    reasons: [...new Set(input.reasons.filter((r) => typeof r === 'string' && r.trim().length > 0))].slice(0, 16),
    revoked_at: new Date().toISOString(),
  };
  writeJsonAtomicPrivate(target, record);
  return target;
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

/** Verify that a `CodexBehaviorReceipt` matches `(realExe, exeSha256, versionLine)` — either via exact
 * binary SHA-256 + version equality OR, when `strictBinarySha256 !== true`, via compatible autonomous
 * version-range upgrade (`>= 0.174.0-alpha.17 and < 1.0.0`, same canonical executable path, anti-downgrade,
 * 0-slot offline surface verified, and not revoked by runtime circuit breaker) — AND carries genuine
 * per-capability behavioral evidence (rejecting ID-only and routing-error claims!). */
export function validateCodexBehaviorReceipt(
  rec: CodexBehaviorReceipt | null | undefined,
  realExe: string,
  exeSha256: string,
  versionLine: string | null,
  options?: {
    surfaceDiscoveryOk?: boolean | undefined;
    strictBinarySha256?: boolean | undefined;
    revokedByCircuitBreaker?: boolean | undefined;
  },
): {
  matched_identity: boolean;
  match_mode: CodexReceiptMatchMode;
  matrix_revision: string | null;
  approval_ok: boolean;
  same_thread_ok: boolean;
  supervisor_ok: boolean;
} {
  if (
    !rec ||
    typeof rec !== 'object' ||
    !versionLine ||
    options?.revokedByCircuitBreaker === true ||
    realpathOrSelf(rec.executable_path) !== realExe
  ) {
    return {
      matched_identity: false,
      match_mode: 'none',
      matrix_revision: null,
      approval_ok: false,
      same_thread_ok: false,
      supervisor_ok: false,
    };
  }

  let matchMode: CodexReceiptMatchMode = 'none';
  let matrixRevision: string | null = null;
  if (rec.executable_sha256 === exeSha256 && rec.observed_version === versionLine) {
    matchMode = 'exact_sha256';
  } else if (
    rec.executable_sha256 !== exeSha256 &&
    options?.strictBinarySha256 !== true &&
    options?.surfaceDiscoveryOk === true
  ) {
    const compat = isAutonomousVersionRangeUpgradeCompatible('codex', rec.observed_version, versionLine);
    if (compat.compatible) {
      matchMode = 'compatible_version_range';
      matrixRevision = compat.matrixRevision;
    }
  }

  if (matchMode === 'none') {
    return {
      matched_identity: false,
      match_mode: 'none',
      matrix_revision: null,
      approval_ok: false,
      same_thread_ok: false,
      supervisor_ok: false,
    };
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
    match_mode: matchMode,
    matrix_revision: matrixRevision,
    approval_ok: approvalOk,
    same_thread_ok: sameThreadOk,
    supervisor_ok: supervisorOk,
  };
}

function isCodexRevocationBlockingExactReceipt(
  receipt: CodexBehaviorReceipt,
  rev: ReturnType<typeof readCodexBinaryCircuitBreakerRevocation>,
): boolean {
  if (!rev.revoked) return false;
  if (rev.corrupt || !rev.record) return true;
  const recMs = Date.parse(receipt.verified_at);
  const revMs = Date.parse(rev.record.revoked_at);
  if (!Number.isFinite(recMs) || !Number.isFinite(revMs)) return true;
  return recMs <= revMs;
}

export function readCodexFamilyCircuitBreakerState(
  qualificationRoot: string,
): { anyRevoked: boolean; corrupt: boolean; latestRevokedAtMs: number; latestPath: string | null } {
  const dir = join(realpathOrSelf(qualificationRoot), 'qualification-receipts');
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
    const rev = readCodexBinaryCircuitBreakerRevocation(qualificationRoot, shaMatch[1]!);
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

/** Check whether a live Codex executable, the base receipt it would inherit from, or the entire Codex family
 * has been revoked by a runtime circuit breaker newer than the receipt's qualification timestamp. */
export function isCodexReceiptRevokedByCircuitBreaker(
  qualificationRoot: string,
  receipt: CodexBehaviorReceipt,
  liveExecutableSha256: string,
): boolean {
  const familyRev = readCodexFamilyCircuitBreakerState(qualificationRoot);
  if (familyRev.corrupt) return true;
  const recMs = Date.parse(receipt.verified_at);
  if (familyRev.anyRevoked && (!Number.isFinite(recMs) || recMs <= familyRev.latestRevokedAtMs)) {
    return true;
  }
  const revLive = readCodexBinaryCircuitBreakerRevocation(qualificationRoot, liveExecutableSha256);
  if (receipt.executable_sha256 === liveExecutableSha256) {
    return isCodexRevocationBlockingExactReceipt(receipt, revLive);
  }
  if (revLive.revoked) return true;
  if (typeof receipt.executable_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.executable_sha256)) {
    return true;
  }
  const revBase = readCodexBinaryCircuitBreakerRevocation(qualificationRoot, receipt.executable_sha256);
  return isCodexRevocationBlockingExactReceipt(receipt, revBase);
}

/** Resolve the authoritative Codex qualification receipt for a live executable:
 * 1. Exact SHA-256 bound receipt (`<sha256>.json`), unless blocked by a newer runtime circuit-breaker revocation;
 * 2. When `strictBinarySha256 !== true`, binary is not revoked, 0-slot offline CLI surface check succeeded, and
 *    `observedVersion` falls inside `CODEX_AUTONOMOUS_COMPATIBLE_RANGE`, falls back to the highest-version valid
 *    non-revoked receipt for the same canonical executable path with `observedVersion >= receipt.observed_version`. */
export function resolveCodexBehaviorReceiptForBinary(
  qualificationRoot: string,
  input: {
    executablePath: string;
    executableSha256: string;
    observedVersion: string | null;
    surfaceDiscoveryOk: boolean;
    strictBinarySha256?: boolean | undefined;
  },
): {
  receipt: CodexBehaviorReceipt | null;
  match_mode: CodexReceiptMatchMode;
  matrix_revision: string | null;
  revoked_by_circuit_breaker: boolean;
} {
  const rev = readCodexBinaryCircuitBreakerRevocation(qualificationRoot, input.executableSha256);
  const familyRev = readCodexFamilyCircuitBreakerState(qualificationRoot);

  const exact = readBoundCodexBehaviorReceipt(qualificationRoot, input.executableSha256);
  if (exact) {
    const blocked = isCodexReceiptRevokedByCircuitBreaker(qualificationRoot, exact, input.executableSha256);
    return {
      receipt: exact,
      match_mode: blocked ? 'none' : 'exact_sha256',
      matrix_revision: null,
      revoked_by_circuit_breaker: blocked,
    };
  }

  if (rev.revoked || familyRev.corrupt) {
    return {
      receipt: null,
      match_mode: 'none',
      matrix_revision: null,
      revoked_by_circuit_breaker: true,
    };
  }

  if (
    input.strictBinarySha256 === true ||
    !input.surfaceDiscoveryOk ||
    assessCodexAutonomousVersion(input.observedVersion).status !== 'supported'
  ) {
    return {
      receipt: null,
      match_mode: 'none',
      matrix_revision: null,
      revoked_by_circuit_breaker: false,
    };
  }

  const dir = join(realpathOrSelf(qualificationRoot), 'qualification-receipts');
  let names: string[];
  try {
    if (lstatSync(dir).isSymbolicLink()) {
      return {
        receipt: null,
        match_mode: 'none',
        matrix_revision: null,
        revoked_by_circuit_breaker: false,
      };
    }
    names = readdirSync(dir).filter((name) => /^[a-f0-9]{64}\.json$/.test(name)).sort();
  } catch {
    return {
      receipt: null,
      match_mode: 'none',
      matrix_revision: null,
      revoked_by_circuit_breaker: false,
    };
  }

  const realExe = realpathOrSelf(input.executablePath);
  const candidates: Array<{ receipt: CodexBehaviorReceipt; parsedVer: NonNullable<ReturnType<typeof parseCodexAutonomousVersion>> }> = [];
  let sawRevokedCompatibleCandidate = false;
  for (const name of names) {
    const candidatePath = join(dir, name);
    try {
      if (lstatSync(candidatePath).isSymbolicLink()) continue;
      const parsed = JSON.parse(readFileSync(candidatePath, 'utf8')) as CodexBehaviorReceipt;
      if (!parsed || typeof parsed !== 'object') continue;
      const check = validateCodexBehaviorReceipt(parsed, realExe, input.executableSha256, input.observedVersion, {
        surfaceDiscoveryOk: input.surfaceDiscoveryOk,
        strictBinarySha256: false,
        revokedByCircuitBreaker: false,
      });
      if (!check.matched_identity || check.match_mode !== 'compatible_version_range') continue;
      if (!check.approval_ok || !check.supervisor_ok) continue;
      if (isCodexReceiptRevokedByCircuitBreaker(qualificationRoot, parsed, input.executableSha256)) {
        sawRevokedCompatibleCandidate = true;
        continue;
      }
      const parsedVer = parseCodexAutonomousVersion(parsed.observed_version);
      if (!parsedVer) continue;
      candidates.push({ receipt: parsed, parsedVer });
    } catch {
      // Ignore malformed candidate files.
    }
  }

  if (candidates.length === 0) {
    return {
      receipt: null,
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
    return String(b.receipt.executable_sha256 || '').localeCompare(String(a.receipt.executable_sha256 || ''));
  });

  return {
    receipt: candidates[0]!.receipt,
    match_mode: 'compatible_version_range',
    matrix_revision: CODEX_AUTONOMOUS_VERSION_MATRIX_REVISION,
    revoked_by_circuit_breaker: false,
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
    behaviorReceipt?: CodexBehaviorReceipt | null | undefined;
    qualificationRoot?: string | null | undefined;
    strictBinarySha256?: boolean | undefined;
    skipCache?: boolean | undefined;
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
      match_mode: 'none',
      matrix_revision: null,
      revoked_by_circuit_breaker: false,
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
  const surfaceReady = surface.discoveryOk && surface.approvalFlagsOk;

  // Stage 2: Lookup & validate bound qualification receipt (exact SHA first, then compatible range if enabled; 0 model calls!)
  let candidateReceipt: CodexBehaviorReceipt | null = options?.behaviorReceipt ?? null;
  let revokedByCircuitBreaker = false;
  if (candidateReceipt && options?.qualificationRoot) {
    revokedByCircuitBreaker = isCodexReceiptRevokedByCircuitBreaker(
      options.qualificationRoot,
      candidateReceipt,
      exeSha256,
    );
  } else if (!candidateReceipt && options?.qualificationRoot) {
    const resolved = resolveCodexBehaviorReceiptForBinary(options.qualificationRoot, {
      executablePath: realExe,
      executableSha256: exeSha256,
      observedVersion: surface.versionLine,
      surfaceDiscoveryOk: surfaceReady,
      strictBinarySha256: options.strictBinarySha256,
    });
    candidateReceipt = resolved.receipt;
    revokedByCircuitBreaker = resolved.revoked_by_circuit_breaker;
  }

  const validated = validateCodexBehaviorReceipt(candidateReceipt, realExe, exeSha256, surface.versionLine, {
    surfaceDiscoveryOk: surfaceReady,
    strictBinarySha256: options?.strictBinarySha256,
    revokedByCircuitBreaker,
  });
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
      match_mode: validated.match_mode,
      matrix_revision: validated.matrix_revision,
      revoked_by_circuit_breaker: revokedByCircuitBreaker,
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
