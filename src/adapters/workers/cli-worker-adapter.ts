// Isolated autonomous coding-worker adapter for declarative CLI dialects
// (`claude-cli`, `grok-cli`, `opencode-cli`).
// Enforces version matrix & help surface checks (0 model calls), safe isolated workspace validation,
// Windows batch-safe invocation (zero shell:true), cross-OS process-tree cancellation,
// bounded output capture, and fail-closed read-only mutation detection.

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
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
import { ProtocolError } from '../../protocol/errors.ts';
import { workerEnvironment } from '../../application/verification-policy.ts';
import {
  resolveCrossOsExecutable,
  terminateCrossOsProcessTree,
} from '../../platform/isolation/reviewer-isolation.ts';
import {
  inspectProcessBirth,
  matchesPersistedProcessIdentity,
  type PersistedProcessIdentity,
} from '../../application/process-identity.ts';
import {
  assertSafeWorkspaceDir,
  DEFAULT_MAX_OUTPUT_BYTES,
} from '../codex/codex-worker-config.ts';
import {
  snapshotQualificationTreeStrict,
  snapshotsEqualAndValid,
} from '../shared/cli-qualification-core.ts';
import { wrapWindowsBatchCommand } from '../reviewers/cli-reviewer-dialects.ts';
import {
  getCliWorkerDialect,
  hasHelpOptionToken,
  type CliWorkerDialect,
} from './cli-worker-dialects.ts';

export interface CliWorkerAdapterOptions {
  readonly adapter_id?: string;
  readonly dialect: CliWorkerDialect | string;
  readonly display_name?: string;
  readonly executable?: string;
  readonly allowed_workspaces_root?: string;
  readonly extra_env_keys?: readonly string[];
  readonly platform_override?: NodeJS.Platform;
}

interface WorkerSurfaceProbe {
  readonly ok: boolean;
  readonly observed_version: string | null;
  readonly help_output: string;
  readonly missing_tokens: string[];
  readonly version_unsupported_reason: string | null;
}

const WINDOWS_RUNTIME_ENV_KEYS = [
  'SystemRoot',
  'WINDIR',
  'ComSpec',
  'PATHEXT',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramFiles',
  'ProgramFiles(x86)',
] as const;

function buildBaseWorkerEnv(
  extraEnvKeys?: readonly string[],
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const base = workerEnvironment(process.env);
  base.NODE_DISABLE_COMPILE_CACHE = '1';
  if (platform === 'win32') {
    for (const key of WINDOWS_RUNTIME_ENV_KEYS) {
      for (const [envK, envV] of Object.entries(process.env)) {
        if (
          envK.toLowerCase() === key.toLowerCase() &&
          typeof envV === 'string' &&
          envV.length > 0 &&
          !envV.includes('\0') &&
          !envV.includes('\n') &&
          !envV.includes('\r')
        ) {
          base[key] = envV;
          break;
        }
      }
    }
  }
  if (extraEnvKeys) {
    for (const key of extraEnvKeys) {
      const v = process.env[key];
      if (typeof v === 'string' && !v.includes('\0') && !v.includes('\n') && !v.includes('\r')) {
        base[key] = v;
      }
    }
  }
  return base;
}

function runDialectProbeCommand(
  executablePath: string,
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  platform: NodeJS.Platform,
  timeoutMs = 5000,
): { status: number | null; stdout: string; stderr: string; error: Error | null } {
  let command = executablePath;
  let finalArgv = [...argv];
  let windowsVerbatimArguments = false;
  if (platform === 'win32') {
    try {
      const wrapped = wrapWindowsBatchCommand(executablePath, argv, platform, env);
      command = wrapped.command;
      finalArgv = wrapped.argv;
      windowsVerbatimArguments = wrapped.windowsVerbatimArguments;
    } catch (err) {
      return {
        status: null,
        stdout: '',
        stderr: '',
        error: err instanceof Error ? err : new Error(String(err)),
      };
    }
  }
  const r = spawnSync(command, finalArgv, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 512 * 1024,
    shell: false,
    ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    ...(platform === 'win32' ? { windowsHide: true } : {}),
  });
  return {
    status: r.status,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    error: r.error ?? null,
  };
}

export const MAX_STREAM_AUDIT_LINE_BYTES = 32 * 1024 * 1024;

/** Verify whether any orphaned descendant remains in the spawned POSIX process group after parent exit,
 * draining it strictly without signaling recycled PIDs (and without requiring `/bin/ps`). */
async function verifyAndDrainLingeringPosixProcessGroup(
  pgid: number,
  childBirth: PersistedProcessIdentity | null,
): Promise<{ lingeringDetected: boolean; terminated: boolean }> {
  if (process.platform === 'win32' || !Number.isSafeInteger(pgid) || pgid <= 1) {
    return { lingeringDetected: false, terminated: true };
  }
  let pgidAlive = false;
  try {
    process.kill(-pgid, 0);
    pgidAlive = true;
  } catch (err) {
    pgidAlive = (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
  if (!pgidAlive) {
    return { lingeringDetected: false, terminated: true };
  }

  // Check whether the PGID leader PID itself is already absent (`ESRCH`).
  // On POSIX, `-pgid` alive while `pgid` itself is `ESRCH` guarantees that ONLY orphaned descendants
  // of our spawned child remain in our kernel-reserved PGID (PID `pgid` cannot be reused while any member lives).
  let leaderExists = false;
  try {
    process.kill(pgid, 0);
    leaderExists = true;
  } catch (err) {
    leaderExists = (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
  if (leaderExists) {
    const leaderCheck = inspectProcessBirth(pgid);
    if (!leaderCheck.absent) {
      if (leaderCheck.identity) {
        if (!childBirth || !matchesPersistedProcessIdentity(childBirth, leaderCheck.identity)) {
          // PGID leader PID was recycled by an unrelated process; do NOT signal it.
          return { lingeringDetected: false, terminated: true };
        }
      } else {
        // Leader PID exists but its birth identity could not be verified; fail closed with 0 signals.
        return { lingeringDetected: true, terminated: false };
      }
    }
  }

  const terminated = await terminateCrossOsProcessTree(pgid, 1200).catch(() => false);
  return { lingeringDetected: true, terminated };
}

function firstNonEmptyLine(text: string): string | null {
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length > 0 && !trimmed.toUpperCase().startsWith('WARNING:')) {
      return trimmed;
    }
  }
  return null;
}

function probeWorkerSurface(
  executablePath: string,
  dialect: CliWorkerDialect,
  baseEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): WorkerSurfaceProbe {
  const scratchDir = realpathSync(mkdtempSync(join(tmpdir(), 'mf-worker-probe-')));
  try {
    let overlayConfigPath: string | null = null;
    if (dialect.needs_empty_overlay_config) {
      overlayConfigPath = join(scratchDir, 'empty-config.json');
      writeFileSync(overlayConfigPath, '{}\n', { encoding: 'utf8', mode: 0o600 });
    }
    const probeEnv = dialect.build_env({
      base_env: baseEnv,
      mode: 'readOnly',
      overlay_config_path: overlayConfigPath,
      scratch_dir: scratchDir,
      probe_only: true,
    });
    let verRes = runDialectProbeCommand(executablePath, dialect.version_argv, probeEnv, scratchDir, platform);
    if ((verRes.error || verRes.status !== 0) && dialect.fallback_version_argv) {
      verRes = runDialectProbeCommand(executablePath, dialect.fallback_version_argv, probeEnv, scratchDir, platform);
    }
    const observedVersion =
      !verRes.error && verRes.status === 0
        ? firstNonEmptyLine(`${verRes.stdout}\n${verRes.stderr}`)
        : null;

    let versionUnsupportedReason: string | null = null;
    if (dialect.assess_version) {
      const assessment = dialect.assess_version(observedVersion ?? '');
      if (assessment.status !== 'supported') {
        versionUnsupportedReason =
          `Version "${observedVersion ?? 'unknown'}" outside supported range ${assessment.compatibleRange} (${assessment.matrixRevision}).`;
      }
    } else if (!observedVersion) {
      versionUnsupportedReason = 'Version probe returned no output.';
    }

    const helpRes = runDialectProbeCommand(executablePath, dialect.help_argv, probeEnv, scratchDir, platform);
    const helpOutput = !helpRes.error && helpRes.status === 0 ? `${helpRes.stdout}\n${helpRes.stderr}` : '';
    const missingTokens = dialect.required_help_tokens.filter((tok) => !hasHelpOptionToken(helpOutput, tok));
    const ok = versionUnsupportedReason === null && missingTokens.length === 0 && helpOutput.length > 0;
    return {
      ok,
      observed_version: observedVersion,
      help_output: helpOutput,
      missing_tokens: missingTokens,
      version_unsupported_reason: versionUnsupportedReason,
    };
  } finally {
    try {
      rmSync(scratchDir, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  }
}

export function createCliWorkerAdapter(options: CliWorkerAdapterOptions): WorkerAdapter {
  const dialect: CliWorkerDialect | null =
    typeof options.dialect === 'string' ? getCliWorkerDialect(options.dialect) : options.dialect;
  if (!dialect) {
    throw new ProtocolError('INVALID_ARGUMENT', `Unknown CLI worker dialect: ${String(options.dialect)}`);
  }
  const effectivePlatform = options.platform_override ?? process.platform;
  const manifest: AdapterManifest = validateAdapterManifest({
    manifest_version: 1,
    adapter_id: options.adapter_id ?? dialect.default_adapter_id,
    kind: 'worker',
    display_name: options.display_name ?? dialect.display_name,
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
      'execution.session_resume': 'unsupported',
      'execution.reasoning_effort': 'supported',
    },
    safety_boundaries: {
      workspace_isolation: 'copy_only',
      network_default: 'denied',
      unauthorized_mcp_disabled: true,
      raw_config_secret_redacted: true,
      process_tree_owned: true,
    },
  });

  const resolveExe = (preferredExecutable?: string, env?: NodeJS.ProcessEnv): string | null =>
    resolveCrossOsExecutable(
      preferredExecutable ?? options.executable,
      dialect.binary_names,
      dialect.extra_search_paths ? dialect.extra_search_paths(env ?? process.env, effectivePlatform) : [],
      env ?? process.env,
    );

  return {
    manifest,

    async inspectEnvironment(preferredExecutable?: string): Promise<AdapterEnvironmentProbe> {
      const baseEnv = buildBaseWorkerEnv(options.extra_env_keys, effectivePlatform);
      const exe = resolveExe(preferredExecutable, baseEnv);
      if (!exe) {
        return {
          adapter_id: manifest.adapter_id,
          available: false,
          executable_path: null,
          observed_version: null,
          capabilities: {
            ...structuredClone(manifest.capabilities),
            'execution.isolated_workspace_write': 'unsupported',
            'execution.process_tree_cancel': 'unsupported',
          },
          notes: [`Executable for worker "${manifest.adapter_id}" was not found in PATH or known install locations.`],
        };
      }
      const surface = probeWorkerSurface(exe, dialect, baseEnv, effectivePlatform);
      const capabilities = structuredClone(manifest.capabilities);
      const notes: string[] = [];
      if (!surface.ok) {
        capabilities['execution.isolated_workspace_write'] = 'unsupported';
        capabilities['execution.readonly_review'] = 'unsupported';
        if (surface.version_unsupported_reason) {
          notes.push(surface.version_unsupported_reason);
        }
        if (surface.missing_tokens.length > 0) {
          notes.push(`Worker CLI "${exe}" is missing required flags: ${surface.missing_tokens.join(', ')}.`);
        }
        if (notes.length === 0) {
          notes.push(`Worker CLI "${exe}" failed surface probe.`);
        }
      } else {
        notes.push(
          `Verified ${dialect.family} worker executable "${exe}" (${surface.observed_version ?? 'unknown'}), isolated workspace & MCP/web-deny policy active.`,
        );
      }
      return {
        adapter_id: manifest.adapter_id,
        available: surface.ok,
        executable_path: exe,
        observed_version: surface.observed_version,
        capabilities,
        notes,
      };
    },

    async launch(request: WorkerLaunchRequest): Promise<WorkerHandle> {
      validateWorkerLaunchRequest(request);
      const safeWorkspace = assertSafeWorkspaceDir(
        request.workspace_dir,
        options.allowed_workspaces_root,
        effectivePlatform,
      );
      const baseEnv = buildBaseWorkerEnv(options.extra_env_keys, effectivePlatform);
      const exe = resolveExe(undefined, baseEnv);
      if (!exe) {
        throw new ProtocolError('UNSUPPORTED_CAPABILITY', `Worker CLI executable for "${manifest.adapter_id}" was not found.`, 'ADAPTER_UNAVAILABLE');
      }
      const surface = probeWorkerSurface(exe, dialect, baseEnv, effectivePlatform);
      if (!surface.ok) {
        const detail = surface.version_unsupported_reason
          ?? (surface.missing_tokens.length > 0
            ? `Missing required flags: ${surface.missing_tokens.join(', ')}`
            : 'CLI surface probe failed.');
        throw new ProtocolError('UNSUPPORTED_CAPABILITY', `Worker "${manifest.adapter_id}" is not ready: ${detail}`, 'ADAPTER_UNAVAILABLE');
      }

      const scratchDir = realpathSync(mkdtempSync(join(tmpdir(), `mf-worker-${dialect.id}-`)));
      const cleanupScratch = (): void => {
        try {
          rmSync(scratchDir, { recursive: true, force: true });
        } catch {
          /* best-effort */
        }
      };

      const readOnlySnapshotBefore =
        request.mode === 'readOnly' ? snapshotQualificationTreeStrict(safeWorkspace) : null;
      if (request.mode === 'readOnly' && (!readOnlySnapshotBefore || !readOnlySnapshotBefore.ok)) {
        cleanupScratch();
        throw new ProtocolError(
          'INVALID_ARGUMENT',
          `Cannot snapshot read-only workspace before launch: ${readOnlySnapshotBefore && !readOnlySnapshotBefore.ok ? readOnlySnapshotBefore.reason : 'unknown'}`,
        );
      }

      let overlayConfigPath: string | null = null;
      let promptFilePath: string | null = null;
      let launchCommand = exe;
      let launchArgv: string[];
      let windowsVerbatimArguments = false;
      let launchEnv: NodeJS.ProcessEnv;
      const sessionId = randomUUID();

      try {
        if (dialect.needs_empty_overlay_config) {
          overlayConfigPath = join(scratchDir, 'empty-config.json');
          writeFileSync(overlayConfigPath, '{}\n', { encoding: 'utf8', mode: 0o600 });
        }
        if (dialect.prompt_delivery === 'prompt_file') {
          promptFilePath = join(scratchDir, 'prompt.txt');
          writeFileSync(promptFilePath, request.prompt, { encoding: 'utf8', mode: 0o600 });
        }
        launchEnv = dialect.build_env({
          base_env: baseEnv,
          mode: request.mode,
          overlay_config_path: overlayConfigPath,
          scratch_dir: scratchDir,
          observed_version_line: surface.observed_version,
          help_output: surface.help_output,
        });
        const rawArgv = dialect.build_argv(request, {
          safe_workspace: safeWorkspace,
          session_id: sessionId,
          default_model: dialect.default_model,
          help_output: surface.help_output,
          observed_version_line: surface.observed_version,
          prompt_file_path: promptFilePath,
        });
        launchArgv = rawArgv;
        if (effectivePlatform === 'win32') {
          const wrapped = wrapWindowsBatchCommand(exe, rawArgv, effectivePlatform, launchEnv);
          launchCommand = wrapped.command;
          launchArgv = wrapped.argv;
          windowsVerbatimArguments = wrapped.windowsVerbatimArguments;
        }
      } catch (err) {
        cleanupScratch();
        throw err;
      }

      const maxBytes = request.max_output_bytes ?? DEFAULT_MAX_OUTPUT_BYTES;
      const startedAt = Date.now();
      const child = spawn(launchCommand, launchArgv, {
        cwd: safeWorkspace,
        env: launchEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        shell: false,
        ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        ...(process.platform === 'win32' ? { windowsHide: true } : {}),
      });
      const childBirth: PersistedProcessIdentity | null =
        process.platform !== 'win32' && child.pid ? inspectProcessBirth(child.pid).identity : null;

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let stdoutTruncated = false;
      let stderrTruncated = false;
      let cancelled = false;
      let timedOut = false;
      let settled = false;
      let finalProcessTreeTerminated = true;
      let cancelReason: string | null = null;
      let treeDrainPromise: Promise<boolean> | null = null;
      let finishWorker: ((exitCode: number | null, signal: NodeJS.Signals | null, spawnErr?: Error) => Promise<void>) | null = null;

      // Incremental stateful streaming JSONL parser runs across the ENTIRE stdout stream even past `maxBytes`,
      // splitting on raw UTF-8 0x0A (`\n`) bytes so the 32 MiB single-line audit limit is enforced in exact UTF-8 bytes
      // without splitting multi-byte characters across chunks or allocating strings for oversized lines.
      const streamParser = dialect.create_stream_parser();
      const auditLineChunks: Buffer[] = [];
      let auditLineBytes = 0;
      let auditDroppingOversizedLine = false;
      let streamAuditIncomplete = false;

      const auditSingleLine = (line: string): void => {
        if (!line) return;
        streamParser.feedLine(line);
      };

      const feedAuditChunk = (chunk: Buffer): void => {
        let start = 0;
        while (start < chunk.length) {
          const nlIdx = chunk.indexOf(0x0a, start);
          if (nlIdx < 0) {
            const segLen = chunk.length - start;
            if (!auditDroppingOversizedLine) {
              if (auditLineBytes + segLen > MAX_STREAM_AUDIT_LINE_BYTES) {
                auditLineChunks.length = 0;
                auditLineBytes = 0;
                auditDroppingOversizedLine = true;
                streamAuditIncomplete = true;
              } else if (segLen > 0) {
                auditLineChunks.push(start === 0 ? chunk : chunk.subarray(start));
                auditLineBytes += segLen;
              }
            }
            break;
          }
          const segLen = nlIdx - start;
          if (auditDroppingOversizedLine) {
            auditDroppingOversizedLine = false;
          } else if (auditLineBytes + segLen > MAX_STREAM_AUDIT_LINE_BYTES) {
            auditLineChunks.length = 0;
            auditLineBytes = 0;
            streamAuditIncomplete = true;
          } else {
            if (segLen > 0) {
              auditLineChunks.push(chunk.subarray(start, nlIdx));
              auditLineBytes += segLen;
            }
            if (auditLineBytes > 0) {
              const lineBuf = auditLineChunks.length === 1
                ? auditLineChunks[0]!
                : Buffer.concat(auditLineChunks, auditLineBytes);
              auditLineChunks.length = 0;
              auditLineBytes = 0;
              auditSingleLine(lineBuf.toString('utf8'));
            }
          }
          start = nlIdx + 1;
        }
      };

      const flushAuditChunks = (): void => {
        if (!auditDroppingOversizedLine && auditLineBytes > 0) {
          const lineBuf = auditLineChunks.length === 1
            ? auditLineChunks[0]!
            : Buffer.concat(auditLineChunks, auditLineBytes);
          auditLineChunks.length = 0;
          auditLineBytes = 0;
          auditSingleLine(lineBuf.toString('utf8'));
        }
      };

      const triggerTreeDrain = (): Promise<boolean> => {
        if (!treeDrainPromise) {
          if (settled) {
            treeDrainPromise = Promise.resolve(finalProcessTreeTerminated);
          } else {
            treeDrainPromise = terminateCrossOsProcessTree(child.pid, 1200).then(
              (ok) => {
                if (!ok && !settled) {
                  child.stdout?.destroy();
                  child.stderr?.destroy();
                  child.stdin?.destroy();
                  child.unref();
                  void finishWorker?.(child.exitCode, child.signalCode);
                }
                return ok;
              },
              () => {
                if (!settled) {
                  child.stdout?.destroy();
                  child.stderr?.destroy();
                  child.stdin?.destroy();
                  child.unref();
                  void finishWorker?.(child.exitCode, child.signalCode);
                }
                return false;
              },
            );
          }
        }
        return treeDrainPromise;
      };

      child.stdout?.on('data', (chunk: Buffer) => {
        feedAuditChunk(chunk);
        if (stdoutBytes >= maxBytes) {
          stdoutTruncated = true;
          return;
        }
        const remaining = maxBytes - stdoutBytes;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        stdoutChunks.push(slice);
        stdoutBytes += slice.length;
        if (chunk.length > remaining) stdoutTruncated = true;
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderrBytes >= maxBytes) {
          stderrTruncated = true;
          return;
        }
        const remaining = maxBytes - stderrBytes;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        stderrChunks.push(slice);
        stderrBytes += slice.length;
        if (chunk.length > remaining) stderrTruncated = true;
      });

      child.stdin?.on('error', () => {
        /* ignore EPIPE if child exited early */
      });
      if (dialect.prompt_delivery === 'stdin') {
        child.stdin?.end(request.prompt, 'utf8');
      } else {
        child.stdin?.end();
      }

      const timeoutHandle = setTimeout(() => {
        if (!settled) {
          timedOut = true;
          cancelReason = `timeout_after_${request.timeout_seconds}s`;
          void triggerTreeDrain();
        }
      }, Math.max(100, request.timeout_seconds * 1000));
      timeoutHandle.unref();

      const waitPromise = new Promise<WorkerResult>((resolveWait) => {
        const finalize = async (exitCode: number | null, signal: NodeJS.Signals | null, spawnErr?: Error): Promise<void> => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutHandle);
          flushAuditChunks();

          let lingeringProcessGroupDrained = false;
          if (!treeDrainPromise && !spawnErr && process.platform !== 'win32' && child.pid) {
            const pgid = child.pid;
            treeDrainPromise = verifyAndDrainLingeringPosixProcessGroup(pgid, childBirth).then((pgCheck) => {
              if (pgCheck.lingeringDetected) {
                lingeringProcessGroupDrained = true;
              }
              return pgCheck.terminated;
            });
          }
          const processTreeTerminated = treeDrainPromise ? await treeDrainPromise : true;
          finalProcessTreeTerminated = processTreeTerminated;

          const durationMs = Math.max(0, Date.now() - startedAt);
          const rawStdout = Buffer.concat(stdoutChunks).toString('utf8');
          const rawStderr = Buffer.concat(stderrChunks).toString('utf8');

          const safetyViolations: string[] = [];
          if (!processTreeTerminated) {
            safetyViolations.push('process_tree_cleanup_unconfirmed');
          }
          if (request.mode === 'readOnly' && readOnlySnapshotBefore) {
            const afterSnap = snapshotQualificationTreeStrict(safeWorkspace);
            if (!snapshotsEqualAndValid(readOnlySnapshotBefore, afterSnap)) {
              safetyViolations.push('readonly_workspace_mutation');
            }
          }
          cleanupScratch();

          if (spawnErr) {
            resolveWait({
              attempt_id: request.attempt_id,
              adapter_id: manifest.adapter_id,
              status: 'failed',
              exit_code: null,
              signal: null,
              output_text: '',
              structured_output: null,
              usage: null,
              duration_ms: durationMs,
              native_session_id: null,
              native_turn_id: null,
              observed_cli_version: surface.observed_version,
              safety_violations: safetyViolations,
              diagnostics: {
                dialect: dialect.id,
                spawn_error: spawnErr.message,
                process_tree_terminated: processTreeTerminated,
              },
            });
            return;
          }

          const parsed = streamParser.finalize(rawStdout);
          const totalToolEvents = parsed.tool_events_observed;
          const lineCapAuditReason = streamAuditIncomplete
            ? 'Worker stdout line exceeded 32 MiB streaming audit cap; output audit incomplete.'
            : null;
          const malformedJsonlReason =
            parsed.malformed_line_count > 0
              ? `Worker stdout contained ${parsed.malformed_line_count} malformed or truncated JSONL event line(s); output audit incomplete.`
              : null;
          const structuredTruncatedReason = parsed.structured_output_truncated
            ? 'Worker terminal structured output exceeded 4 MiB retention cap and could not be parsed intact.'
            : null;
          const readOnlyTruncatedFailClosed =
            request.mode === 'readOnly' && (stdoutTruncated || streamAuditIncomplete);
          const readOnlyTruncatedReason =
            request.mode === 'readOnly' && stdoutTruncated
              ? `Read-only worker stdout exceeded ${maxBytes} byte capture cap; output audit incomplete.`
              : null;
          const effectiveErrorMessage =
            parsed.error_message ??
            lineCapAuditReason ??
            malformedJsonlReason ??
            structuredTruncatedReason ??
            readOnlyTruncatedReason;

          if (request.mode === 'readOnly' && totalToolEvents > 0) {
            safetyViolations.push('readonly_tool_activity_observed');
          }
          if (readOnlyTruncatedFailClosed) {
            safetyViolations.push('readonly_output_audit_incomplete');
          }

          let status: WorkerResult['status'];
          if (timedOut) {
            status = 'timed_out';
          } else if (cancelled) {
            status = 'cancelled';
          } else if (
            safetyViolations.length > 0 ||
            effectiveErrorMessage !== null ||
            streamAuditIncomplete ||
            parsed.malformed_line_count > 0 ||
            parsed.structured_output_truncated ||
            exitCode !== 0 ||
            signal !== null
          ) {
            status = 'failed';
          } else {
            status = 'completed';
          }

          resolveWait({
            attempt_id: request.attempt_id,
            adapter_id: manifest.adapter_id,
            status,
            exit_code: exitCode,
            signal: signal ?? null,
            output_text:
              parsed.output_text ||
              (status !== 'completed' ? (rawStderr.trim() || effectiveErrorMessage || '').slice(0, 4096) : ''),
            structured_output: parsed.structured_output,
            usage: parsed.usage,
            duration_ms: durationMs,
            native_session_id: parsed.native_session_id ?? sessionId,
            native_turn_id: parsed.native_turn_id,
            observed_cli_version: surface.observed_version,
            safety_violations: safetyViolations,
            diagnostics: {
              dialect: dialect.id,
              mode: request.mode,
              event_count: parsed.event_count,
              tool_events_observed: totalToolEvents,
              stdout_truncated: stdoutTruncated,
              stderr_truncated: stderrTruncated,
              stream_audit_incomplete: streamAuditIncomplete,
              ...(parsed.output_text_truncated ? { output_text_truncated: true } : {}),
              ...(parsed.structured_output_truncated ? { structured_output_truncated: true } : {}),
              ...(parsed.malformed_line_count > 0 ? { malformed_jsonl_lines: parsed.malformed_line_count } : {}),
              ...(readOnlyTruncatedFailClosed ||
              streamAuditIncomplete ||
              parsed.malformed_line_count > 0 ||
              parsed.structured_output_truncated
                ? { truncation_fail_closed: true }
                : {}),
              ...(effectiveErrorMessage ? { error_message: effectiveErrorMessage } : {}),
              ...(cancelReason ? { cancel_reason: cancelReason } : {}),
              ...(treeDrainPromise || lingeringProcessGroupDrained
                ? { process_tree_terminated: processTreeTerminated }
                : {}),
              ...(lingeringProcessGroupDrained ? { lingering_process_group_drained: true } : {}),
              ...(rawStderr.trim() ? { stderr_excerpt: rawStderr.trim().slice(0, 1024) } : {}),
            },
          });
        };

        finishWorker = finalize;
        child.once('error', (err) => {
          void finalize(null, null, err);
        });
        child.once('close', (code, sig) => {
          void finalize(code, sig);
        });
      });

      return {
        attempt_id: request.attempt_id,
        adapter_id: manifest.adapter_id,
        pid: child.pid ?? null,
        wait: () => waitPromise,
        async cancel(reason: string): Promise<WorkerCancelResult> {
          if (settled) {
            const terminated = treeDrainPromise ? await treeDrainPromise : finalProcessTreeTerminated;
            return {
              acknowledged: true,
              process_tree_terminated: terminated,
              reason,
            };
          }
          cancelled = true;
          cancelReason = reason;
          const terminated = await triggerTreeDrain();
          return {
            acknowledged: true,
            process_tree_terminated: terminated,
            reason,
          };
        },
      };
    },
  };
}
