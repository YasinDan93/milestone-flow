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
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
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
import { resolveCodexExecutable } from './codex-worker-config.ts';

import {
  assertSafeWorkspaceDir,
  DEFAULT_MAX_OUTPUT_BYTES,
  discoverCodexMcpServerNames,
  formatCodexMcpDisableFlag,
  probeExecutableVersion,
} from './codex-worker-config.ts';
import {
  probeCodexBehavioralCapabilities,
  resolveCodexBehaviorReceiptForBinary,
  writeCodexBinaryCircuitBreakerRevocation,
  type CodexBehaviorReceipt,
} from './codex-worker-receipts.ts';
import {
  snapshotQualificationTreeStrict,
  snapshotsEqualAndValid,
} from '../shared/cli-qualification-core.ts';
import {
  extractLastJsonObject,
  parseCodexJsonlStream,
  terminateProcessTree,
} from './codex-worker-parsing.ts';

export interface CodexWorkerAdapterOptions {
  adapter_id?: string;
  executable?: string;
  codex_home?: string;
  allowed_workspaces_root?: string;
  /** Trusted control/qualification root storing SHA-256 bound `CodexBehaviorReceipt`s. */
  qualification_root?: string;
  /** Optional explicit bound `CodexBehaviorReceipt` (0 model calls during `inspectEnvironment`). */
  behavior_receipt?: CodexBehaviorReceipt | null;
  /** Additional features to disable; always unioned with mandatory default deny list. */
  disable_features?: string[];
  /** When true, require exact executable SHA-256 equality and disable compatible version-range receipt reuse. */
  strict_binary_sha256?: boolean;
}

export const CODEX_WORKER_MANIFEST: AdapterManifest = validateAdapterManifest({
  manifest_version: 1,
  adapter_id: 'codex',
  kind: 'worker',
  display_name: 'Codex CLI (Local Subscription)',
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
    'execution.native_usage_meter': 'supported',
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

export const DEFAULT_DISABLED_FEATURES = [
  'hooks',
  'plugins',
  'apps',
  'browser_use',
  'computer_use',
  'image_generation',
  'multi_agent',
];

function computeExecutableSha256Stream(executablePath: string): string | null {
  let fd: number | null = null;
  try {
    const st = statSync(executablePath);
    if (!st.isFile() || st.size <= 0) return null;
    fd = openSync(executablePath, 'r');
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, st.size - offset), offset);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
      offset += n;
    }
    return hash.digest('hex');
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function createCodexWorkerAdapter(options: CodexWorkerAdapterOptions = {}): WorkerAdapter {
  const manifest = validateAdapterManifest({
    ...CODEX_WORKER_MANIFEST,
    ...(options.adapter_id ? { adapter_id: options.adapter_id } : {}),
  });

  const buildEnv = (): NodeJS.ProcessEnv => {
    const base = workerEnvironment(process.env);
    // Prevent Node 24+ / npm from writing implicit `node-compile-cache/` directories into `$TMPDIR`
    // when workers run tests with a workspace-local `TMPDIR` under `exclude_tmpdir_env_var=true`.
    base.NODE_DISABLE_COMPILE_CACHE = '1';
    if (options.codex_home) base.CODEX_HOME = options.codex_home;
    return base;
  };

  return {
    manifest,

    async inspectEnvironment(preferredExecutable?: string): Promise<AdapterEnvironmentProbe> {
      const notes: string[] = [];
      let executablePath: string | null = null;
      try {
        executablePath = resolveCodexExecutable(preferredExecutable ?? options.executable);
      } catch {
        notes.push('Codex CLI executable not found in configured path, PATH, or standard macOS locations.');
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
      const behavior = probeCodexBehavioralCapabilities(executablePath, env, {
        qualificationRoot: options.qualification_root ?? null,
        behaviorReceipt: options.behavior_receipt ?? null,
        strictBinarySha256: options.strict_binary_sha256,
      });
      const observedVersion = behavior.observed_version;
      if (!observedVersion) notes.push('Version probe returned no output.');
      const probedCapabilities = structuredClone(manifest.capabilities);
      if (!behavior.supervised_execution_supported) {
        probedCapabilities['execution.isolated_workspace_write'] = 'unsupported';
        probedCapabilities['execution.process_tree_cancel'] = 'unsupported';
        probedCapabilities['execution.structured_output'] = 'unsupported';
        notes.push(`Target executable "${behavior.executable_path ?? executablePath}" failed Codex exec behavioral probe (missing: ${behavior.missing_capabilities.join(', ')}).`);
      } else {
        probedCapabilities['execution.session_resume'] = behavior.same_thread_continuation_supported ? 'supported' : 'unsupported';
        const matchSuffix =
          behavior.evidence.match_mode === 'compatible_version_range'
            ? `, match_mode=compatible_version_range (${behavior.evidence.matrix_revision ?? 'unknown'})`
            : '';
        notes.push(`Verified Codex executable sha256:${behavior.executable_sha256?.slice(0, 16) ?? 'unknown'} (${observedVersion ?? 'unknown'}), exec_help=${behavior.evidence.exec_help_ok}, resume_help=${behavior.evidence.resume_help_ok}${matchSuffix}.`);
      }
      try {
        const mcpNames = discoverCodexMcpServerNames(options.codex_home);
        notes.push(`Discovered ${mcpNames.length} MCP server name(s) to disable during isolated execution (values never read or logged).`);
      } catch (err) {
        notes.push(`MCP inventory verification failed closed: ${err instanceof Error ? err.message : String(err)}`);
        return {
          adapter_id: manifest.adapter_id,
          available: false,
          executable_path: executablePath,
          observed_version: observedVersion,
          capabilities: { ...probedCapabilities, 'execution.isolated_workspace_write': 'unverified', 'execution.readonly_review': 'unverified' },
          notes,
        };
      }
      return {
        adapter_id: manifest.adapter_id,
        available: behavior.supervised_execution_supported && behavior.approval_control_supported,
        executable_path: behavior.executable_path ?? executablePath,
        observed_version: observedVersion,
        capabilities: probedCapabilities,
        notes,
      };
    },

    async launch(rawRequest: WorkerLaunchRequest): Promise<WorkerHandle> {
      const request = validateWorkerLaunchRequest(rawRequest);
      const requiredCap = request.mode === 'workspaceWrite'
        ? 'execution.isolated_workspace_write'
        : 'execution.readonly_review';
      requireSupportedCapability(manifest, requiredCap);

      const safeWorkspace = assertSafeWorkspaceDir(request.workspace_dir, options.allowed_workspaces_root);
      const executable = resolveCodexExecutable(options.executable);
      const realExe = realpathSync(executable);
      const env = buildEnv();
      const observedVersion = probeExecutableVersion(realExe, env);
      const exeSha256 = options.qualification_root ? computeExecutableSha256Stream(realExe) : null;
      if (options.qualification_root && exeSha256) {
        const resolved = resolveCodexBehaviorReceiptForBinary(options.qualification_root, {
          executablePath: realExe,
          executableSha256: exeSha256,
          observedVersion,
          surfaceDiscoveryOk: true,
          strictBinarySha256: options.strict_binary_sha256,
        });
        if (resolved.revoked_by_circuit_breaker) {
          throw new ProtocolError(
            'FORBIDDEN',
            `Codex CLI "${realExe}" blocked: receipt_binary_revoked_by_runtime_circuit_breaker. Re-qualify before autonomous execution.`,
          );
        }
      }
      // Fail-closed MCP discovery: throws FORBIDDEN if config.toml is symlinked/unreadable/malformed.
      const mcpNames = discoverCodexMcpServerNames(options.codex_home);
      const beforeReadOnlySnap = request.mode === 'readOnly' ? snapshotQualificationTreeStrict(safeWorkspace) : null;
      if (beforeReadOnlySnap && !beforeReadOnlySnap.ok) {
        throw new ProtocolError('FORBIDDEN', `Cannot verify pre-launch readOnly workspace snapshot: ${beforeReadOnlySnap.reason}`);
      }
      // Mandatory deny list can only be extended, NEVER weakened by caller options.
      const disabledFeatures = [...new Set([...DEFAULT_DISABLED_FEATURES, ...(options.disable_features ?? [])])];

      const argv: string[] = [
        'exec',
        '--json',
        '--color', 'never',
        '--ephemeral',
        '--sandbox', request.mode === 'workspaceWrite' ? 'workspace-write' : 'read-only',
        '--cd', safeWorkspace,
        '--skip-git-repo-check',
        ...(request.model !== 'default' && request.model !== 'auto' ? ['--model', request.model] : []),
        '-c', 'approval_policy="never"',
      ];
      if (request.mode === 'workspaceWrite') {
        // Explicit sandbox constraints so effective launch never inherits permissive workspace-write settings.
        argv.push(
          '-c', 'sandbox_workspace_write.network_access=false',
          '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true',
          '-c', 'sandbox_workspace_write.exclude_slash_tmp=true',
          '-c', 'sandbox_workspace_write.writable_roots=[]',
        );
      }
      if (request.reasoning_effort) {
        argv.push('-c', `model_reasoning_effort="${request.reasoning_effort}"`);
      }
      for (const feat of disabledFeatures) {
        argv.push('--disable', feat);
      }
      for (const serverName of mcpNames) {
        argv.push('-c', formatCodexMcpDisableFlag(serverName));
      }
      argv.push('-');

      const startedAt = Date.now();
      const maxOutputBytes = request.max_output_bytes ?? DEFAULT_MAX_OUTPUT_BYTES;
      const child = spawn(executable, argv, {
        cwd: safeWorkspace,
        env,
        detached: process.platform !== 'win32',
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let stdoutBytes = 0;
      let stderrBytes = 0;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let truncated = false;
      let cancelRequested = false;
      let timedOut = false;
      let settled = false;

      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdoutBytes + chunk.length <= maxOutputBytes) {
          stdoutChunks.push(chunk);
          stdoutBytes += chunk.length;
        } else {
          const remaining = Math.max(0, maxOutputBytes - stdoutBytes);
          if (remaining > 0) stdoutChunks.push(chunk.subarray(0, remaining));
          stdoutBytes = maxOutputBytes;
          truncated = true;
        }
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        const cap = Math.min(256 * 1024, maxOutputBytes);
        if (stderrBytes + chunk.length <= cap) {
          stderrChunks.push(chunk);
          stderrBytes += chunk.length;
        }
      });

      const timeoutHandle = setTimeout(() => {
        if (!settled) {
          timedOut = true;
          void terminateProcessTree(child.pid);
        }
      }, request.timeout_seconds * 1000);
      timeoutHandle.unref();

      const completion = new Promise<WorkerResult>((resolveResult) => {
        const finalize = (exitCode: number | null, signal: NodeJS.Signals | null, spawnErr?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutHandle);
          const durationMs = Date.now() - startedAt;
          const stdout = Buffer.concat(stdoutChunks).toString('utf8');
          const stderr = Buffer.concat(stderrChunks).toString('utf8');
          const parsed = parseCodexJsonlStream(stdout, {
            expectedWorkspaceDir: safeWorkspace,
            readOnly: request.mode === 'readOnly',
          });
          const safetyViolations: string[] = [...parsed.safetyViolations];
          if (beforeReadOnlySnap) {
            const afterReadOnlySnap = snapshotQualificationTreeStrict(safeWorkspace);
            if (!snapshotsEqualAndValid(beforeReadOnlySnap, afterReadOnlySnap)) {
              safetyViolations.push('readonly_workspace_mutation_breach');
            }
          }
          const uniqueViolations = [...new Set(safetyViolations)];
          let circuitBreakerRevoked = false;
          if (uniqueViolations.length > 0 && options.qualification_root && exeSha256) {
            try {
              writeCodexBinaryCircuitBreakerRevocation(options.qualification_root, {
                executable_sha256: exeSha256,
                executable_path: realExe,
                observed_version: observedVersion,
                reasons: uniqueViolations,
              });
              circuitBreakerRevoked = true;
            } catch {
              // Fail-closed status and safetyViolations already recorded.
            }
          }
          const status: WorkerResult['status'] = spawnErr
            ? 'failed'
            : timedOut
              ? 'timed_out'
              : cancelRequested
                ? 'cancelled'
                : exitCode === 0 && uniqueViolations.length === 0
                  ? 'completed'
                  : 'failed';
          resolveResult({
            attempt_id: request.attempt_id,
            adapter_id: manifest.adapter_id,
            status,
            exit_code: exitCode,
            signal,
            output_text: parsed.outputText,
            structured_output: parsed.structuredOutput,
            usage: parsed.usage,
            duration_ms: durationMs,
            native_session_id: parsed.nativeSessionId,
            native_turn_id: parsed.nativeTurnId,
            observed_cli_version: observedVersion,
            safety_violations: uniqueViolations,
            diagnostics: {
              executable: realExe,
              executable_sha256: exeSha256,
              sandbox: request.mode,
              disabled_mcp_count: mcpNames.length,
              disabled_features: disabledFeatures,
              circuit_breaker_revoked: circuitBreakerRevoked,
              output_truncated: truncated,
              stderr_excerpt: stderr.slice(0, 2048),
              ...(spawnErr ? { spawn_error: spawnErr.message } : {}),
            },
          });
        };

        child.on('error', (err) => finalize(null, null, err));
        child.on('close', (code, signal) => finalize(code, signal));
      });

      child.stdin?.on('error', () => { /* child may exit early */ });
      child.stdin?.end(request.prompt, 'utf8');

      return {
        attempt_id: request.attempt_id,
        adapter_id: manifest.adapter_id,
        pid: child.pid ?? null,
        wait: () => completion,
        async cancel(reason: string): Promise<WorkerCancelResult> {
          cancelRequested = true;
          const killed = await terminateProcessTree(child.pid);
          await completion;
          const groupDead = await terminateProcessTree(child.pid, 500);
          return {
            acknowledged: true,
            process_tree_terminated: killed && groupDead,
            reason,
          };
        },
      };
    },
  };
}

