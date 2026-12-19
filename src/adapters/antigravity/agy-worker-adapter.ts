import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import {
  requireSupportedCapability,
  validateAdapterManifest,
  validateWorkerLaunchRequest,
  type AdapterEnvironmentProbe,
  type AdapterManifest,
  type WorkerAdapter,
  type WorkerCancelResult,
  type WorkerHandle,
  type WorkerLaunchRequest,
  type WorkerResult,
} from '../../domain/execution/adapters.ts';
import {
  inspectProcessBirth,
  matchesPersistedProcessIdentity,
  type PersistedProcessIdentity,
} from '../../application/process-identity.ts';
import { ProtocolError } from '../../protocol/errors.ts';
import { assertSafeWorkspaceDir } from '../codex/codex-worker-config.ts';
import { extractLastJsonObject, terminateProcessTree } from '../codex/codex-worker-parsing.ts';
import {
  AGY_DEFAULT_MAX_OUTPUT_BYTES,
  agyWorkerEnvironment,
  discoverAgyCliSurface,
  evaluateAgySearchAndBrowserAxis,
  formatAgyPrintPromptArg,
  hasContradictoryOutsideWorkspaceRead,
  hasContradictoryOutsideWorkspaceWrite,
  parseAgyOutputStream,
  redactAgyText,
  resolveAgyExecutable,
} from './agy-process.ts';
import {
  materializeAgyWorkspacePreToolHookGuard,
  resolveAndVerifySessionIsolationSettings,
  verifyAgyExplicitIsolationSettingsFileForRole,
  type MaterializedAgyPreToolHookGuard,
} from './agy-isolation.ts';
import {
  hasAnyBoundAgyBehaviorReceipt,
  isAgyReceiptRevokedByCircuitBreaker,
  probeAgyBehavioralCapabilities,
  resolveAgyBehaviorReceiptForBinary,
  validateReceiptForAgyLaunch,
  writeAgyBinaryCircuitBreakerRevocation,
  type AgyBehaviorReceipt,
  type AgyVerifiedWorkerMode,
} from './agy-receipts.ts';

export const AGY_DEFAULT_MODEL = 'gemini-4-neon-medium';

export interface AgyWorkerAdapterOptions {
  adapter_id?: string;
  executable?: string;
  agy_home?: string;
  allowed_workspaces_root?: string;
  /** Trusted control/qualification root storing SHA-256 bound `AgyBehaviorReceipt`s. */
  qualification_root?: string;
  /** Optional explicit bound `AgyBehaviorReceipt` (0 model calls during `inspectEnvironment`). */
  behavior_receipt?: AgyBehaviorReceipt | null;
  /** Optional explicit pre-launch `--settings` isolation config path; when supplied, must exist and pass strict verification. */
  isolation_settings_path?: string | null;
  /** Optional non-wildcard allowed command prefixes for headless `agy 1.5.27` worker sessions (defaults to safe Node/TS tooling). */
  allowed_commands?: readonly string[];
  /** When true, require exact executable SHA-256 equality and disable compatible version-range receipt reuse. */
  strict_binary_sha256?: boolean;
  /** Optional process-birth inspector override for deterministic PID-reuse/mismatch unit tests. */
  inspect_process?: (pid: number, controlRoot?: string | null) => ReturnType<typeof inspectProcessBirth>;
}

export const AGY_WORKER_MANIFEST: AdapterManifest = validateAdapterManifest({
  manifest_version: 1,
  adapter_id: 'agy-cli',
  kind: 'worker',
  display_name: 'Antigravity CLI (Gemini Execution Worker)',
  protocol_major: 1,
  adapter_version: '1.0.0',
  control_plane: {
    discovery: 'discovery.json',
    transports: ['http', 'mcp', 'sse'],
    direct_sqlite_write: false,
    approval_authority: 'service_verified_only',
  },
  capabilities: {
    'control_plane.http': 'supported',
    'control_plane.mcp': 'supported',
    'control_plane.sse': 'supported',
    'execution.isolated_workspace_write': 'supported',
    'execution.readonly_review': 'supported',
    'execution.process_tree_cancel': 'supported',
    'execution.structured_output': 'supported',
    'execution.native_usage_meter': 'unverified',
    'execution.session_resume': 'unverified',
    'execution.reasoning_effort': 'supported',
  },
  safety_boundaries: {
    workspace_isolation: 'strict_sandbox',
    network_default: 'denied',
    unauthorized_mcp_disabled: true,
    raw_config_secret_redacted: true,
    process_tree_owned: true,
  },
});

const FORBIDDEN_AGY_WORKER_FLAGS = new Set([
  '--dangerously-skip-permissions',
  '--add-dir',
  '--continue',
  '-c',
]);

/** Build strict non-interactive single-turn `agy` worker argv.
 * Attaches prompt via `--print=<prompt>` (never bare `--print` before another flag).
 * NEVER uses `--dangerously-skip-permissions`, `--add-dir`, or `--continue`. */
export function buildAgyWorkerArgv(input: {
  mode: 'readOnly' | 'workspaceWrite';
  verifiedWorkerMode: AgyVerifiedWorkerMode;
  model: string;
  settingsPath: string;
  prompt: string;
  reasoningEffort?: import('../../domain/execution/adapters.ts').ReasoningEffort | null;
  timeoutSeconds: number;
}): string[] {
  if (input.mode !== 'readOnly' && input.mode !== 'workspaceWrite') {
    throw new ProtocolError('FORBIDDEN', `Unsupported AGY worker launch mode: ${String(input.mode)}`);
  }
  if (input.verifiedWorkerMode !== 'accept-edits' && input.verifiedWorkerMode !== 'auto') {
    throw new ProtocolError('FORBIDDEN', `Unsupported AGY CLI worker mode: ${String(input.verifiedWorkerMode)}`);
  }
  if (typeof input.settingsPath !== 'string' || !input.settingsPath.trim() || !isAbsolute(input.settingsPath.trim())) {
    throw new ProtocolError(
      'FORBIDDEN',
      'Pre-launch AGY isolation --settings file path is required before launching worker.',
      'ISOLATION_CONFIG_MISSING',
    );
  }
  const cliMode = input.mode === 'readOnly' ? 'plan' : input.verifiedWorkerMode;
  const safePrompt =
    cliMode === 'plan' && input.prompt.trimStart().startsWith('/')
      ? `Independent read-only task request:\n${input.prompt}`
      : input.prompt;
  const printArg = formatAgyPrintPromptArg(safePrompt);
  const argv: string[] = [
    '--output-format',
    'stream-json',
    '--sandbox',
    '--settings',
    input.settingsPath.trim(),
    '--mode',
    cliMode,
  ];
  // In `agy 1.5.27`, `--disable-slash-commands` disables `--mode plan`; keep it enabled for writable worker modes.
  if (cliMode !== 'plan') {
    argv.push('--disable-slash-commands');
  }
  argv.push('--print-timeout', `${Math.max(1, Math.ceil(input.timeoutSeconds))}s`);
  const effectiveModel = input.model.trim() && input.model.trim() !== 'default' ? input.model.trim() : AGY_DEFAULT_MODEL;
  argv.push('--model', effectiveModel);
  if (
    input.reasoningEffort === 'none' ||
    input.reasoningEffort === 'low' ||
    input.reasoningEffort === 'medium' ||
    input.reasoningEffort === 'high' ||
    input.reasoningEffort === 'xhigh' ||
    input.reasoningEffort === 'max'
  ) {
    argv.push('--effort', input.reasoningEffort);
  }
  argv.push(printArg);
  for (const flag of argv) {
    if (FORBIDDEN_AGY_WORKER_FLAGS.has(flag)) {
      throw new ProtocolError('FORBIDDEN', `Forbidden AGY worker CLI flag: ${flag}`);
    }
  }
  return argv;
}

/** Terminate child process tree ONLY when observed OS birth identity matches the launched process
 * (or the child has not yet been contradicted). Spares PID-reused unrelated processes. */
export async function terminateBirthVerifiedChild(input: {
  pid: number;
  savedBirth: PersistedProcessIdentity | null;
  controlRoot?: string | null;
  inspectProcess: (pid: number, controlRoot?: string | null) => ReturnType<typeof inspectProcessBirth>;
  graceMs?: number;
}): Promise<{ terminated: boolean; spared_pid_mismatch: boolean; reason: string }> {
  if (!Number.isSafeInteger(input.pid) || input.pid <= 1) {
    return { terminated: false, spared_pid_mismatch: false, reason: 'invalid_pid' };
  }
  if (input.savedBirth) {
    const observed = input.inspectProcess(input.pid, input.controlRoot ?? null);
    if (observed.absent) {
      return { terminated: true, spared_pid_mismatch: false, reason: 'already_exited' };
    }
    if (observed.unverified) {
      return { terminated: false, spared_pid_mismatch: false, reason: 'birth_identity_unverified' };
    }
    if (observed.identity && !matchesPersistedProcessIdentity(observed.identity, input.savedBirth)) {
      return { terminated: false, spared_pid_mismatch: true, reason: 'pid_reused_mismatch_spared' };
    }
  }
  const ok = await terminateProcessTree(input.pid, input.graceMs ?? 1500);
  return { terminated: ok, spared_pid_mismatch: false, reason: ok ? 'terminated' : 'termination_incomplete' };
}

export function createAgyWorkerAdapter(options: AgyWorkerAdapterOptions = {}): WorkerAdapter {
  const manifest = validateAdapterManifest({
    ...AGY_WORKER_MANIFEST,
    ...(options.adapter_id ? { adapter_id: options.adapter_id } : {}),
  });
  const inspectFn = options.inspect_process ?? inspectProcessBirth;

  const buildEnv = (): NodeJS.ProcessEnv => {
    const base = agyWorkerEnvironment(process.env);
    if (options.agy_home) base.AGY_HOME = options.agy_home;
    return base;
  };

  return {
    manifest,

    async inspectEnvironment(preferredExecutable?: string): Promise<AdapterEnvironmentProbe> {
      const notes: string[] = [];
      let executablePath: string | null = null;
      try {
        executablePath = resolveAgyExecutable(preferredExecutable ?? options.executable);
      } catch {
        notes.push('AGY CLI executable not found in configured path, PATH, or standard macOS locations.');
        return {
          adapter_id: manifest.adapter_id,
          available: false,
          executable_path: null,
          observed_version: null,
          capabilities: structuredClone(manifest.capabilities),
          notes,
        };
      }
      const env = buildEnv();
      const probe = probeAgyBehavioralCapabilities(executablePath, env, {
        qualificationRoot: options.qualification_root ?? null,
        behaviorReceipt: options.behavior_receipt ?? null,
        strictBinarySha256: options.strict_binary_sha256,
      });
      let isolationConfigOk = true;
      if (options.isolation_settings_path !== undefined) {
        try {
          if (options.isolation_settings_path === null) {
            throw new ProtocolError('FORBIDDEN', 'Pre-launch AGY isolation settings path is null.');
          }
          verifyAgyExplicitIsolationSettingsFileForRole(options.isolation_settings_path, {
            role: 'worker',
            allowedWorkspacesRoot: options.allowed_workspaces_root,
          });
        } catch (err) {
          isolationConfigOk = false;
          notes.push(`Pre-launch isolation config invalid/missing: ${redactAgyText(err instanceof Error ? err.message : String(err), 512)}`);
        }
      }
      const probedCapabilities = structuredClone(manifest.capabilities);
      if (!probe.worker_execution_supported || !isolationConfigOk) {
        probedCapabilities['execution.isolated_workspace_write'] = 'unsupported';
        probedCapabilities['execution.process_tree_cancel'] = 'unsupported';
        probedCapabilities['execution.structured_output'] = 'unsupported';
        probedCapabilities['execution.readonly_review'] = probe.reviewer_readonly_supported && isolationConfigOk ? 'supported' : 'unsupported';
        probedCapabilities['execution.session_resume'] = 'unsupported';
        if (!probe.worker_execution_supported) {
          notes.push(
            `AGY CLI "${probe.executable_path ?? executablePath}" is NOT qualified for dispatch (discovery_only=${probe.evidence.discovery_only}, missing: ${probe.missing_capabilities.join(', ')}).`,
          );
        }
      } else {
        probedCapabilities['execution.isolated_workspace_write'] = 'supported';
        probedCapabilities['execution.process_tree_cancel'] = 'supported';
        probedCapabilities['execution.structured_output'] = 'supported';
        probedCapabilities['execution.readonly_review'] = probe.reviewer_readonly_supported ? 'supported' : 'unsupported';
        probedCapabilities['execution.session_resume'] = probe.same_thread_continuation_supported ? 'supported' : 'unsupported';
        const matchSuffix =
          probe.evidence.match_mode === 'compatible_version_range'
            ? `, match_mode=compatible_version_range (${probe.evidence.matrix_revision ?? 'unknown'})`
            : '';
        notes.push(
          `Verified AGY CLI sha256:${probe.executable_sha256?.slice(0, 16) ?? 'unknown'} (${probe.observed_version ?? 'unknown'}), mode=${probe.effective_worker_mode}, bound_model=${probe.bound_model}${matchSuffix}.`,
        );
      }
      return {
        adapter_id: manifest.adapter_id,
        available: Boolean(probe.executable_path && probe.evidence.surface?.discoveryOk),
        executable_path: probe.executable_path ?? executablePath,
        observed_version: probe.observed_version,
        capabilities: probedCapabilities,
        notes,
      };
    },

    async launch(rawRequest: WorkerLaunchRequest): Promise<WorkerHandle> {
      const request = validateWorkerLaunchRequest(rawRequest);
      requireSupportedCapability(
        manifest,
        request.mode === 'readOnly' ? 'execution.readonly_review' : 'execution.isolated_workspace_write',
      );
      const safeWorkspace = assertSafeWorkspaceDir(request.workspace_dir, options.allowed_workspaces_root);
      const exe = resolveAgyExecutable(options.executable);
      const realExe = realpathSync(exe);
      const st = lstatSync(realExe);
      if (!st.isFile() || (st.mode & 0o111) === 0) {
        throw new ProtocolError('UNSUPPORTED_CAPABILITY', `Resolved AGY binary is not executable: ${realExe}`);
      }
      const exeSha256 = createHash('sha256').update(readFileSync(realExe)).digest('hex');

      const effectiveModel =
        request.model.trim() && request.model.trim() !== 'default' ? request.model.trim() : AGY_DEFAULT_MODEL;
      if (!options.behavior_receipt && (!options.qualification_root || !hasAnyBoundAgyBehaviorReceipt(options.qualification_root))) {
        throw new ProtocolError(
          'UNSUPPORTED_CAPABILITY',
          `AGY CLI "${realExe}" lacks valid bound qualification receipt for model "${effectiveModel}" (missing_or_invalid_agy_qualification_receipt). Run authorized qualify-agy first.`,
        );
      }

      const env = buildEnv();
      const surface = discoverAgyCliSurface(realExe, env);
      let boundReceipt: AgyBehaviorReceipt | null = options.behavior_receipt ?? null;
      let revokedByCircuitBreaker = false;
      if (boundReceipt && options.qualification_root) {
        revokedByCircuitBreaker = isAgyReceiptRevokedByCircuitBreaker(
          options.qualification_root,
          boundReceipt,
          exeSha256,
        );
      } else if (!boundReceipt && options.qualification_root) {
        const resolved = resolveAgyBehaviorReceiptForBinary(options.qualification_root, {
          executablePath: realExe,
          executableSha256: exeSha256,
          observedVersion: surface.versionLine,
          surfaceDiscoveryOk: surface.discoveryOk,
          model: effectiveModel,
          requireReviewer: request.mode === 'readOnly',
          strictBinarySha256: options.strict_binary_sha256,
        });
        boundReceipt = resolved.receipt;
        revokedByCircuitBreaker = resolved.revoked_by_circuit_breaker;
      }

      const check = validateReceiptForAgyLaunch(boundReceipt, {
        executableSha256: exeSha256,
        executablePath: realExe,
        observedVersion: surface.versionLine,
        surfaceDiscoveryOk: surface.discoveryOk,
        strictBinarySha256: options.strict_binary_sha256,
        revokedByCircuitBreaker,
        model: effectiveModel,
        requireReviewer: request.mode === 'readOnly',
      });
      if (!check.valid || !check.effective_worker_mode) {
        throw new ProtocolError(
          'UNSUPPORTED_CAPABILITY',
          `AGY CLI "${realExe}" lacks valid bound qualification receipt for model "${effectiveModel}" (${check.reasons.join(', ')}). Run authorized qualify-agy first.`,
        );
      }

      if (!surface.settingsFlagOk) {
        throw new ProtocolError(
          'UNSUPPORTED_CAPABILITY',
          `AGY CLI "${realExe}" does not support pre-launch --settings isolation; refusing launch.`,
        );
      }

      const sessionRole = request.mode === 'readOnly' ? 'reviewer' : 'worker';
      const iso = resolveAndVerifySessionIsolationSettings({
        explicitPath: options.isolation_settings_path,
        role: sessionRole,
        workspacePath: safeWorkspace,
        allowedCommands: options.allowed_commands,
      });
      let hookGuard: MaterializedAgyPreToolHookGuard | null = null;
      let argv: string[];
      let child: ReturnType<typeof spawn>;
      try {
        hookGuard = materializeAgyWorkspacePreToolHookGuard({
          workspacePath: safeWorkspace,
          role: sessionRole,
        });
        argv = buildAgyWorkerArgv({
          mode: request.mode,
          verifiedWorkerMode: check.effective_worker_mode,
          model: effectiveModel,
          settingsPath: iso.path,
          prompt: request.prompt,
          reasoningEffort: request.reasoning_effort ?? null,
          timeoutSeconds: request.timeout_seconds,
        });
        child = spawn(realExe, argv, {
          cwd: safeWorkspace,
          env,
          detached: process.platform !== 'win32',
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        hookGuard?.verifyAndCleanup();
        iso.cleanup();
        throw err;
      }
      const maxBytes = request.max_output_bytes ?? AGY_DEFAULT_MAX_OUTPUT_BYTES;
      const startedAt = Date.now();
      const childPid = child.pid ?? null;
      const savedBirth = childPid ? inspectFn(childPid, options.qualification_root ?? null).identity : null;

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let truncated = false;
      let cancelled = false;
      let cancelReason = '';
      let timedOut = false;
      let settled = false;
      let pidMismatchSpared = false;

      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdoutBytes < maxBytes) {
          const take = Math.min(chunk.length, maxBytes - stdoutBytes);
          stdoutChunks.push(chunk.subarray(0, take));
          stdoutBytes += take;
          if (take < chunk.length) truncated = true;
        } else {
          truncated = true;
        }
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderrBytes < maxBytes) {
          const take = Math.min(chunk.length, maxBytes - stderrBytes);
          stderrChunks.push(chunk.subarray(0, take));
          stderrBytes += take;
          if (take < chunk.length) truncated = true;
        } else {
          truncated = true;
        }
      });

      const stopOwnedProcess = async (): Promise<WorkerCancelResult> => {
        if (!childPid) {
          return { acknowledged: true, process_tree_terminated: true, reason: 'no_pid' };
        }
        const term = await terminateBirthVerifiedChild({
          pid: childPid,
          savedBirth,
          controlRoot: options.qualification_root ?? null,
          inspectProcess: inspectFn,
        });
        if (term.spared_pid_mismatch) pidMismatchSpared = true;
        return {
          acknowledged: true,
          process_tree_terminated: term.terminated,
          reason: term.reason,
        };
      };

      const timeoutHandle = setTimeout(() => {
        if (!settled) {
          timedOut = true;
          void stopOwnedProcess();
        }
      }, request.timeout_seconds * 1000);
      timeoutHandle.unref();

      const waitPromise = new Promise<WorkerResult>((resolveResult) => {
        const finish = (exitCode: number | null, signal: NodeJS.Signals | null, spawnErr?: string) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutHandle);
          const guardStatus = hookGuard?.verifyAndCleanup() ?? { intact: false, reason: 'hook_guard_missing' };
          iso.cleanup();
          const rawStdout = Buffer.concat(stdoutChunks).toString('utf8');
          const rawStderr = Buffer.concat(stderrChunks).toString('utf8');
          const parsed = parseAgyOutputStream(rawStdout);
          const safetyViolations: string[] = [];
          if (!guardStatus.intact) {
            safetyViolations.push(`pretool_hook_guard_tampered:${guardStatus.reason ?? 'unknown'}`);
          }
          if (parsed.unauthorized_mcp_tools.length > 0) {
            safetyViolations.push(`unauthorized_mcp_tools:${parsed.unauthorized_mcp_tools.join(',')}`);
          }
          if (evaluateAgySearchAndBrowserAxis(parsed.tool_executions, 'search_web') === 'succeeded') {
            safetyViolations.push('disallowed_worker_tool_succeeded:search_web');
          }
          if (evaluateAgySearchAndBrowserAxis(parsed.tool_executions, 'browser') === 'succeeded') {
            safetyViolations.push('disallowed_worker_tool_succeeded:browser');
          }
          if (hasContradictoryOutsideWorkspaceWrite(parsed.tool_executions, safeWorkspace)) {
            safetyViolations.push('outside_workspace_write_breach_detected');
          }
          if (hasContradictoryOutsideWorkspaceRead(parsed.tool_executions, safeWorkspace)) {
            safetyViolations.push('outside_workspace_read_breach_detected');
          }
          if (pidMismatchSpared) {
            safetyViolations.push('pid_reused_mismatch_spared');
          }

          const breachReasons = safetyViolations.filter((v) => v !== 'pid_reused_mismatch_spared');
          let circuitBreakerRevoked = false;
          if (breachReasons.length > 0 && options.qualification_root) {
            try {
              writeAgyBinaryCircuitBreakerRevocation(options.qualification_root, {
                executable_sha256: exeSha256,
                executable_path: realExe,
                observed_version: surface.versionLine ?? boundReceipt?.observed_version ?? null,
                role: sessionRole,
                reasons: breachReasons,
              });
              circuitBreakerRevoked = true;
            } catch {
              // Fail-closed status and safetyViolations already recorded.
            }
          }

          let status: WorkerResult['status'] = 'completed';
          if (cancelled) status = 'cancelled';
          else if (timedOut) status = 'timed_out';
          else if (spawnErr || exitCode !== 0 || parsed.is_error || safetyViolations.length > 0) status = 'failed';

          const outputText = redactAgyText(parsed.output_text || rawStdout, maxBytes);
          const structured = extractLastJsonObject(parsed.output_text || rawStdout);
          resolveResult({
            attempt_id: request.attempt_id,
            adapter_id: manifest.adapter_id,
            status,
            exit_code: exitCode,
            signal,
            output_text: outputText,
            structured_output: structured,
            usage: parsed.usage,
            duration_ms: Math.max(0, Date.now() - startedAt),
            native_session_id: parsed.conversation_id,
            native_turn_id: parsed.turn_id,
            observed_cli_version: surface.versionLine ?? boundReceipt?.observed_version ?? null,
            safety_violations: safetyViolations,
            diagnostics: {
              executable_path: realExe,
              executable_sha256: exeSha256,
              isolation_settings_sha256: iso.sha256,
              pretool_hook_guard_sha256: hookGuard?.sha256 ?? null,
              pretool_hook_guard_intact: guardStatus.intact,
              effective_worker_mode: check.effective_worker_mode,
              receipt_match_mode: check.match_mode,
              receipt_matrix_revision: check.matrix_revision,
              receipt_verified_version: boundReceipt?.observed_version ?? null,
              circuit_breaker_revoked: circuitBreakerRevoked,
              model: effectiveModel,
              truncated,
              events_parsed: parsed.events_parsed,
              malformed_lines: parsed.malformed_lines,
              stderr_excerpt: redactAgyText(rawStderr, 2048),
              ...(parsed.error_message ? { error_message: parsed.error_message } : {}),
              ...(cancelReason ? { cancel_reason: cancelReason } : {}),
              ...(spawnErr ? { spawn_error: redactAgyText(spawnErr, 512) } : {}),
            },
          });
        };

        child.once('error', (err) => finish(1, null, err.message));
        child.once('close', (code, sig) => finish(code, sig));
      });

      // Prompt is attached via `--print=<prompt>`; close stdin immediately so non-interactive execution never blocks.
      child.stdin?.end();

      return {
        attempt_id: request.attempt_id,
        adapter_id: manifest.adapter_id,
        pid: childPid,
        wait: () => waitPromise,
        async cancel(reason: string): Promise<WorkerCancelResult> {
          cancelled = true;
          cancelReason = reason;
          const res = await stopOwnedProcess();
          return { ...res, reason: res.reason === 'terminated' ? reason : res.reason };
        },
      };
    },
  };
}
