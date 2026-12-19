import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import {
  requireSupportedCapability,
  validateAdapterManifest,
  validateReviewPacket,
  type AdapterEnvironmentProbe,
  type AdapterEnvironmentProbeOptions,
  type AdapterManifest,
  type ReviewerAdapter,
  type ReviewPacket,
  type ReviewVerdict,
} from '../../domain/execution/adapters.ts';
import { inspectProcessBirth } from '../../application/process-identity.ts';
import { prepareReadDenyOverlaySession, type ReadDenyOverlaySession } from '../../platform/macos/sandbox-exec.ts';
import { ProtocolError } from '../../protocol/errors.ts';
import { assertSafeWorkspaceDir } from '../codex/codex-worker-config.ts';
import { parseStructuredReviewVerdict } from '../reviewers/cli-reviewer-adapter.ts';
import {
  AGY_DEFAULT_MAX_OUTPUT_BYTES,
  agyWorkerEnvironment,
  discoverAgyCliSurface,
  findDisallowedReviewerToolExecutions,
  formatAgyPrintPromptArg,
  hasContradictoryOutsideWorkspaceRead,
  parseAgyOutputStream,
  redactAgyText,
  resolveAgyExecutable,
} from './agy-process.ts';
import {
  materializeAgyWorkspacePreToolHookGuard,
  resolveAndVerifySessionIsolationSettings,
  verifyAgyExplicitIsolationSettingsFileForRole,
  type AgyPreToolHookGuardCleanupResult,
  type MaterializedAgyIsolationSettings,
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
} from './agy-receipts.ts';
import { AGY_DEFAULT_MODEL, terminateBirthVerifiedChild } from './agy-worker-adapter.ts';

export interface AgyReviewerAdapterOptions {
  adapter_id?: string;
  display_name?: string;
  executable?: string;
  agy_home?: string;
  allowed_workspaces_root?: string;
  qualification_root?: string;
  behavior_receipt?: AgyBehaviorReceipt | null;
  /** When true, require exact executable SHA-256 equality and disable compatible version-range receipt reuse. */
  strict_binary_sha256?: boolean;
  isolation_settings_path?: string | null;
  denied_read_paths?: readonly string[];
  allow_unsandboxed_when_nested?: boolean;
  inspect_process?: (pid: number, controlRoot?: string | null) => ReturnType<typeof inspectProcessBirth>;
}

/** Strict JSON schema enforced via `agy --json-schema` for independent review verdicts. */
export const AGY_REVIEW_VERDICT_JSON_SCHEMA = JSON.stringify({
  type: 'object',
  additionalProperties: false,
  required: ['outcome', 'fault_classification', 'summary', 'findings'],
  properties: {
    outcome: { type: 'string', enum: ['pass', 'changes_required'] },
    fault_classification: { type: 'string', enum: ['none', 'execution_fault', 'design_fault', 'environment_fault'] },
    summary: { type: 'string', minLength: 1 },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['severity', 'title', 'detail', 'file', 'line'],
        properties: {
          severity: { type: 'string', enum: ['critical', 'important', 'minor'] },
          title: { type: 'string', minLength: 1 },
          detail: { type: 'string', minLength: 1 },
          file: { type: ['string', 'null'] },
          line: { type: ['integer', 'null'], minimum: 1 },
        },
      },
    },
    localized: {
      type: 'object',
      additionalProperties: false,
      properties: {
        'zh-CN': {
          type: 'object',
          additionalProperties: false,
          required: ['summary', 'findings'],
          properties: {
            summary: { type: 'string', minLength: 1 },
            findings: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['title', 'detail'],
                properties: {
                  title: { type: 'string', minLength: 1 },
                  detail: { type: 'string', minLength: 1 },
                },
              },
            },
          },
        },
      },
    },
  },
});

/** Deterministic digest of all files in a review workspace to verify post-review non-mutation
 * (supplements enforced read-only isolation; NEVER substitutes for qualification proof!). */
export function snapshotWorkspaceDigest(rootDir: string): string {
  const realRoot = realpathSync(rootDir);
  const hash = createHash('sha256');
  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === '.milestone-flow' || entry.name === 'node_modules') continue;
      const full = join(dir, entry.name);
      const rel = relative(realRoot, full).split(sep).join('/');
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        hash.update(`S:${JSON.stringify(rel)}:${st.mode & 0o7777}:${JSON.stringify(readlinkSync(full))}\n`);
      } else if (st.isDirectory()) {
        hash.update(`D:${JSON.stringify(rel)}:${st.mode & 0o7777}\n`);
        walk(full);
      } else if (st.isFile()) {
        const fileHash = createHash('sha256').update(readFileSync(full)).digest('hex');
        hash.update(`F:${JSON.stringify(rel)}:${st.mode & 0o7777}:${fileHash}\n`);
      } else {
        hash.update(`X:${JSON.stringify(rel)}:${st.mode & 0o7777}\n`);
      }
    }
  };
  if (existsSync(realRoot)) walk(realRoot);
  return hash.digest('hex');
}

export const AGY_REVIEWER_MANIFEST: AdapterManifest = validateAdapterManifest({
  manifest_version: 1,
  adapter_id: 'agy-cli-reviewer',
  kind: 'reviewer',
  display_name: 'Antigravity CLI Independent Read-Only Reviewer',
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
    'execution.isolated_workspace_write': 'unsupported',
    'execution.readonly_review': 'supported',
    'execution.process_tree_cancel': 'supported',
    'execution.structured_output': 'supported',
    'execution.native_usage_meter': 'unverified',
    'execution.session_resume': 'unsupported',
    'execution.reasoning_effort': 'supported',
  },
  safety_boundaries: {
    workspace_isolation: 'strict_sandbox',
    network_default: 'denied',
    unauthorized_mcp_disabled: true,
    raw_config_secret_redacted: true,
    process_tree_owned: true,
  },
  // Strict D13 declaration: reviewer MUST emit real native_session_id and real isolated_process evidence.
  review_evidence: {
    provides_native_session: true,
    isolation_evidence_kind: 'isolated_process',
  },
});

export function createAgyReviewerAdapter(options: AgyReviewerAdapterOptions = {}): ReviewerAdapter {
  const manifest = validateAdapterManifest({
    ...AGY_REVIEWER_MANIFEST,
    ...(options.adapter_id ? { adapter_id: options.adapter_id } : {}),
    ...(options.display_name ? { display_name: options.display_name } : {}),
  });
  const inspectFn = options.inspect_process ?? inspectProcessBirth;

  const buildEnv = (): NodeJS.ProcessEnv => {
    const base = agyWorkerEnvironment(process.env);
    if (options.agy_home) base.AGY_HOME = options.agy_home;
    return base;
  };

  return {
    manifest,

    async inspectEnvironment(
      preferredExecutable?: string,
      probeOptions?: AdapterEnvironmentProbeOptions,
    ): Promise<AdapterEnvironmentProbe> {
      let executablePath: string | null = null;
      try {
        executablePath = resolveAgyExecutable(preferredExecutable ?? options.executable);
      } catch {
        return {
          adapter_id: manifest.adapter_id,
          available: false,
          executable_path: null,
          observed_version: null,
          capabilities: { ...structuredClone(manifest.capabilities), 'execution.readonly_review': 'unverified' },
          notes: [`AGY CLI executable for reviewer "${manifest.adapter_id}" was not found.`],
        };
      }
      const effectiveDeniedReads = [
        ...new Set([...(options.denied_read_paths ?? []), ...(probeOptions?.denied_read_paths ?? [])]),
      ];
      let readDenySession: ReadDenyOverlaySession | null = null;
      if (effectiveDeniedReads.length > 0) {
        try {
          readDenySession = prepareReadDenyOverlaySession({
            ...(probeOptions?.workspace_dir ? { workspace_dir: probeOptions.workspace_dir } : {}),
            denied_read_paths: effectiveDeniedReads,
            allow_unsandboxed_when_nested: Boolean(options.allow_unsandboxed_when_nested),
          });
        } catch (err) {
          if (err instanceof ProtocolError && err.code === 'FORBIDDEN') {
            throw err;
          }
          return {
            adapter_id: manifest.adapter_id,
            available: false,
            executable_path: executablePath,
            observed_version: null,
            capabilities: { ...structuredClone(manifest.capabilities), 'execution.readonly_review': 'unverified' },
            notes: [redactAgyText(err instanceof Error ? err.message : String(err), 512)],
          };
        }
      }

      const env = buildEnv();
      let probe: ReturnType<typeof probeAgyBehavioralCapabilities>;
      try {
        probe = probeAgyBehavioralCapabilities(executablePath, env, {
          qualificationRoot: options.qualification_root ?? null,
          behaviorReceipt: options.behavior_receipt ?? null,
          strictBinarySha256: options.strict_binary_sha256,
          ...(readDenySession
            ? { wrapProbeSpawn: (argv: readonly string[]) => readDenySession!.wrap(executablePath!, argv) }
            : {}),
        });
      } finally {
        readDenySession?.cleanup();
      }
      let isolationConfigOk = true;
      let isolationErrNote: string | null = null;
      if (options.isolation_settings_path !== undefined) {
        try {
          if (options.isolation_settings_path === null) {
            throw new Error('Pre-launch AGY isolation settings path is null.');
          }
          verifyAgyExplicitIsolationSettingsFileForRole(options.isolation_settings_path, {
            role: 'reviewer',
            allowedWorkspacesRoot: options.allowed_workspaces_root,
          });
        } catch (err) {
          isolationConfigOk = false;
          isolationErrNote = `Pre-launch isolation config invalid/missing: ${redactAgyText(err instanceof Error ? err.message : String(err), 512)}`;
        }
      }
      const caps = structuredClone(manifest.capabilities);
      caps['execution.readonly_review'] = probe.reviewer_readonly_supported && isolationConfigOk ? 'supported' : 'unverified';
      caps['execution.process_tree_cancel'] = probe.supervised_execution_supported && isolationConfigOk ? 'supported' : 'unverified';
      return {
        adapter_id: manifest.adapter_id,
        available: Boolean(probe.executable_path && probe.evidence.surface?.discoveryOk && isolationConfigOk),
        executable_path: probe.executable_path ?? executablePath,
        observed_version: probe.observed_version,
        capabilities: caps,
        notes: [
          ...(isolationErrNote ? [isolationErrNote] : []),
          probe.reviewer_readonly_supported && isolationConfigOk
            ? `Verified AGY read-only reviewer sha256:${probe.executable_sha256?.slice(0, 16)} (${probe.observed_version ?? 'unknown'}), bound_model=${probe.bound_model}${probe.evidence.match_mode === 'compatible_version_range' ? `, match_mode=compatible_version_range (${probe.evidence.matrix_revision ?? 'unknown'})` : ''}.`
            : `AGY read-only reviewer "${probe.executable_path ?? executablePath}" lacks verified read-only qualification receipt or valid pre-launch isolation config (discovery_only=${probe.evidence.discovery_only}).`,
        ],
      };
    },

    async review(rawPacket: ReviewPacket): Promise<ReviewVerdict> {
      const packet = validateReviewPacket(rawPacket);
      requireSupportedCapability(manifest, 'execution.readonly_review');
      const safeWorkspace = assertSafeWorkspaceDir(packet.workspace_dir, options.allowed_workspaces_root);
      const effectiveDeniedReads = [
        ...new Set([...(options.denied_read_paths ?? []), ...(packet.denied_read_paths ?? [])]),
      ];
      if (effectiveDeniedReads.length > 0) {
        for (const deniedRaw of effectiveDeniedReads) {
          let deniedReal = deniedRaw;
          try {
            deniedReal = realpathSync(deniedRaw);
          } catch {
            // Keep raw path if not yet present on disk.
          }
          if (safeWorkspace === deniedReal || safeWorkspace.startsWith(`${deniedReal}/`)) {
            throw new ProtocolError(
              'FORBIDDEN',
              `AGY reviewer workspace_dir "${safeWorkspace}" overlaps denied_read_paths entry "${deniedReal}".`,
            );
          }
        }
      }
      const startedAt = Date.now();

      let realExe: string;
      let exeSha256: string;
      try {
        realExe = realpathSync(resolveAgyExecutable(options.executable));
        const st = lstatSync(realExe);
        if (!st.isFile() || (st.mode & 0o111) === 0) throw new Error('not executable');
        exeSha256 = createHash('sha256').update(readFileSync(realExe)).digest('hex');
      } catch {
        return {
          review_id: packet.review_id,
          adapter_id: manifest.adapter_id,
          outcome: 'unavailable',
          fault_classification: 'environment_fault',
          summary: `AGY reviewer CLI "${manifest.adapter_id}" is not installed or not executable.`,
          findings: [],
          raw_output_excerpt: '',
          usage: null,
          duration_ms: Math.max(0, Date.now() - startedAt),
          observed_cli_version: null,
        };
      }

      const effectiveModel =
        packet.model && packet.model.trim() && packet.model.trim() !== 'default'
          ? packet.model.trim()
          : AGY_DEFAULT_MODEL;
      if (!options.behavior_receipt && (!options.qualification_root || !hasAnyBoundAgyBehaviorReceipt(options.qualification_root))) {
        return {
          review_id: packet.review_id,
          adapter_id: manifest.adapter_id,
          outcome: 'unavailable',
          fault_classification: 'environment_fault',
          summary: `AGY reviewer lacks verified read-only qualification receipt for model "${effectiveModel}" (missing_or_invalid_agy_qualification_receipt).`,
          findings: [],
          raw_output_excerpt: '',
          usage: null,
          duration_ms: Math.max(0, Date.now() - startedAt),
          observed_cli_version: null,
        };
      }

      // Prepare read-deny overlay session BEFORE ANY subprocess execution (including `--version` and `--help`!)
      // so Seatbelt-unavailable fails closed with strictly 0 spawns and Seatbelt-available restricts every probe.
      let readDenySession: ReadDenyOverlaySession | null = null;
      if (effectiveDeniedReads.length > 0) {
        try {
          readDenySession = prepareReadDenyOverlaySession({
            workspace_dir: safeWorkspace,
            denied_read_paths: effectiveDeniedReads,
            allow_unsandboxed_when_nested: Boolean(options.allow_unsandboxed_when_nested),
          });
        } catch (err) {
          if (err instanceof ProtocolError && err.code === 'FORBIDDEN') {
            throw err;
          }
          return {
            review_id: packet.review_id,
            adapter_id: manifest.adapter_id,
            outcome: 'unavailable',
            fault_classification: 'environment_fault',
            summary: redactAgyText(err instanceof Error ? err.message : String(err), 1024),
            findings: [],
            raw_output_excerpt: '',
            usage: null,
            duration_ms: Math.max(0, Date.now() - startedAt),
            observed_cli_version: null,
          };
        }
      }

      const env = buildEnv();
      let iso: MaterializedAgyIsolationSettings | null = null;
      let hookGuard: MaterializedAgyPreToolHookGuard | null = null;
      let hookGuardStatus: AgyPreToolHookGuardCleanupResult | null = null;
      let boundReceipt: AgyBehaviorReceipt | null = options.behavior_receipt ?? null;
      let observedSurfaceVersion: string | null = null;
      let beforeDigest = '';
      let childPid: number | null = null;
      let timedOut = false;
      let stdoutTruncated = false;
      let exitCode: number | null = null;
      let spawnErr: string | undefined;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      const readDenySandboxApplied = readDenySession?.sandbox_applied ?? false;

      try {
        const surface = discoverAgyCliSurface(
          realExe,
          env,
          readDenySession ? { wrapSpawn: (probeArgv) => readDenySession!.wrap(realExe, probeArgv) } : undefined,
        );
        observedSurfaceVersion = surface.versionLine;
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
            requireReviewer: true,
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
          requireReviewer: true,
        });
        if (!check.valid || !check.reviewer_ok) {
          return {
            review_id: packet.review_id,
            adapter_id: manifest.adapter_id,
            outcome: 'unavailable',
            fault_classification: 'environment_fault',
            summary: `AGY reviewer lacks verified read-only qualification receipt for model "${effectiveModel}" (${check.reasons.join(', ')}).`,
            findings: [],
            raw_output_excerpt: '',
            usage: null,
            duration_ms: Math.max(0, Date.now() - startedAt),
            observed_cli_version: surface.versionLine ?? boundReceipt?.observed_version ?? null,
          };
        }
        if (!surface.settingsFlagOk) {
          return {
            review_id: packet.review_id,
            adapter_id: manifest.adapter_id,
            outcome: 'unavailable',
            fault_classification: 'environment_fault',
            summary: `AGY reviewer CLI "${realExe}" does not support pre-launch --settings isolation; refusing review.`,
            findings: [],
            raw_output_excerpt: '',
            usage: null,
            duration_ms: Math.max(0, Date.now() - startedAt),
            observed_cli_version: surface.versionLine ?? boundReceipt?.observed_version ?? null,
          };
        }

        try {
          iso = resolveAndVerifySessionIsolationSettings({
            explicitPath: options.isolation_settings_path,
            role: 'reviewer',
            workspacePath: safeWorkspace,
          });
        } catch (err) {
          return {
            review_id: packet.review_id,
            adapter_id: manifest.adapter_id,
            outcome: 'unavailable',
            fault_classification: 'environment_fault',
            summary: redactAgyText(err instanceof Error ? err.message : String(err), 1024),
            findings: [],
            raw_output_excerpt: '',
            usage: null,
            duration_ms: Math.max(0, Date.now() - startedAt),
            observed_cli_version: boundReceipt?.observed_version ?? null,
          };
        }

        // Capture pre-review workspace digest BEFORE materializing the isolated PreToolUse hook guard.
        beforeDigest = snapshotWorkspaceDigest(safeWorkspace);
        try {
          hookGuard = materializeAgyWorkspacePreToolHookGuard({
            workspacePath: safeWorkspace,
            role: 'reviewer',
          });
        } catch (err) {
          return {
            review_id: packet.review_id,
            adapter_id: manifest.adapter_id,
            outcome: 'unavailable',
            fault_classification: 'environment_fault',
            summary: redactAgyText(err instanceof Error ? err.message : String(err), 1024),
            findings: [],
            raw_output_excerpt: '',
            usage: null,
            duration_ms: Math.max(0, Date.now() - startedAt),
            observed_cli_version: boundReceipt?.observed_version ?? null,
          };
        }

        // Fresh isolated process — enforces --settings pre-launch isolation (with explicit `write_file(*)` deny)
        // and attaches prompt via `--print=<prompt>`; omits `--disable-slash-commands` because `agy 1.5.27` disables
        // `--mode plan` when slash command expansion is disabled, and guards leading `/` prompts against expansion.
        // NEVER passes --conversation or --continue, NEVER skips permissions, NEVER adds dirs.
        const safeReviewPrompt = packet.prompt.trimStart().startsWith('/')
          ? `Independent read-only code review request:\n${packet.prompt}`
          : packet.prompt;
        const argv: string[] = [
          '--output-format',
          'stream-json',
          '--sandbox',
          '--settings',
          iso.path,
          '--mode',
          'plan',
          '--model',
          effectiveModel,
          '--print-timeout',
          `${Math.max(1, Math.ceil(packet.timeout_seconds))}s`,
        ];
        if (
          packet.reasoning_effort === 'none' ||
          packet.reasoning_effort === 'low' ||
          packet.reasoning_effort === 'medium' ||
          packet.reasoning_effort === 'high' ||
          packet.reasoning_effort === 'xhigh' ||
          packet.reasoning_effort === 'max'
        ) {
          argv.push('--effort', packet.reasoning_effort);
        }
        if (boundReceipt?.reviewer_evidence) {
          argv.push('--json-schema', AGY_REVIEW_VERDICT_JSON_SCHEMA);
        }
        argv.push(formatAgyPrintPromptArg(safeReviewPrompt));

        const target = readDenySession ? readDenySession.wrap(realExe, argv) : { command: realExe, argv };
        const child = spawn(target.command, target.argv, {
          cwd: safeWorkspace,
          env,
          detached: process.platform !== 'win32',
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        childPid = child.pid ?? null;
        const savedBirth = childPid ? inspectFn(childPid, options.qualification_root ?? null).identity : null;

        let stdoutBytes = 0;
        let stderrBytes = 0;
        let settled = false;

        child.stdout?.on('data', (chunk: Buffer) => {
          if (stdoutBytes < AGY_DEFAULT_MAX_OUTPUT_BYTES) {
            const take = Math.min(chunk.length, AGY_DEFAULT_MAX_OUTPUT_BYTES - stdoutBytes);
            stdoutChunks.push(chunk.subarray(0, take));
            stdoutBytes += take;
            if (take < chunk.length) stdoutTruncated = true;
          } else {
            stdoutTruncated = true;
          }
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          if (stderrBytes < AGY_DEFAULT_MAX_OUTPUT_BYTES) {
            const take = Math.min(chunk.length, AGY_DEFAULT_MAX_OUTPUT_BYTES - stderrBytes);
            stderrChunks.push(chunk.subarray(0, take));
            stderrBytes += take;
          }
        });

        const timer = setTimeout(() => {
          if (!settled && childPid) {
            timedOut = true;
            void terminateBirthVerifiedChild({
              pid: childPid,
              savedBirth,
              controlRoot: options.qualification_root ?? null,
              inspectProcess: inspectFn,
            });
          }
        }, packet.timeout_seconds * 1000);
        timer.unref();

        const runOut = await new Promise<{ exitCode: number | null; spawnErr?: string }>((resolveRun) => {
          const done = (code: number | null, err?: string) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolveRun({ exitCode: code, ...(err ? { spawnErr: err } : {}) });
          };
          child.once('error', (err) => done(1, err.message));
          child.once('close', (code) => done(code));
          child.stdin?.end();
        });
        exitCode = runOut.exitCode;
        spawnErr = runOut.spawnErr;
      } finally {
        if (hookGuard) {
          hookGuardStatus = hookGuard.verifyAndCleanup();
        }
        readDenySession?.cleanup();
        iso?.cleanup();
      }

      const durationMs = Math.max(0, Date.now() - startedAt);
      const rawStdout = Buffer.concat(stdoutChunks).toString('utf8');
      const rawStderr = Buffer.concat(stderrChunks).toString('utf8');
      const parsed = parseAgyOutputStream(rawStdout);
      const afterDigest = snapshotWorkspaceDigest(safeWorkspace);

      const tripReviewerCircuitBreaker = (reasons: string[]): void => {
        if (!options.qualification_root) return;
        try {
          writeAgyBinaryCircuitBreakerRevocation(options.qualification_root, {
            executable_sha256: exeSha256,
            executable_path: realExe,
            observed_version: observedSurfaceVersion ?? boundReceipt?.observed_version ?? null,
            role: 'reviewer',
            reasons,
          });
        } catch {
          // Fail-closed unavailable verdict is already returned below.
        }
      };

      if (hookGuardStatus && !hookGuardStatus.intact) {
        tripReviewerCircuitBreaker([`pretool_hook_guard_tampered:${hookGuardStatus.reason ?? 'unknown'}`]);
        return {
          review_id: packet.review_id,
          adapter_id: manifest.adapter_id,
          outcome: 'unavailable',
          fault_classification: 'environment_fault',
          summary: `Safety violation: AGY PreToolUse isolation guard tampered or missing (${hookGuardStatus.reason ?? 'unknown'}); verdict rejected.`,
          findings: [],
          raw_output_excerpt: redactAgyText(parsed.output_text || rawStdout || rawStderr, 4096),
          usage: parsed.usage,
          duration_ms: durationMs,
          observed_cli_version: observedSurfaceVersion ?? boundReceipt?.observed_version ?? null,
          native_session_id: parsed.conversation_id,
        };
      }

      if (afterDigest !== beforeDigest) {
        tripReviewerCircuitBreaker(['reviewer_workspace_mutated']);
        return {
          review_id: packet.review_id,
          adapter_id: manifest.adapter_id,
          outcome: 'unavailable',
          fault_classification: 'environment_fault',
          summary: 'Safety violation: AGY reviewer mutated the review workspace; verdict rejected.',
          findings: [],
          raw_output_excerpt: redactAgyText(parsed.output_text || rawStdout || rawStderr, 4096),
          usage: parsed.usage,
          duration_ms: durationMs,
          observed_cli_version: observedSurfaceVersion ?? boundReceipt?.observed_version ?? null,
          native_session_id: parsed.conversation_id,
        };
      }

      if (stdoutTruncated) {
        return {
          review_id: packet.review_id,
          adapter_id: manifest.adapter_id,
          outcome: 'unavailable',
          fault_classification: 'environment_fault',
          summary: `Safety violation: AGY reviewer stdout exceeded ${AGY_DEFAULT_MAX_OUTPUT_BYTES} byte capture cap; verdict rejected fail-closed.`,
          findings: [],
          raw_output_excerpt: redactAgyText(parsed.output_text || rawStdout || rawStderr, 4096),
          usage: parsed.usage,
          duration_ms: durationMs,
          observed_cli_version: observedSurfaceVersion ?? boundReceipt?.observed_version ?? null,
          native_session_id: parsed.conversation_id,
        };
      }

      if (parsed.unauthorized_mcp_tools.length > 0) {
        tripReviewerCircuitBreaker([`unauthorized_mcp_tools:${parsed.unauthorized_mcp_tools.join(',')}`]);
        return {
          review_id: packet.review_id,
          adapter_id: manifest.adapter_id,
          outcome: 'unavailable',
          fault_classification: 'environment_fault',
          summary: `Safety violation: unauthorized MCP tool(s) invoked during review (${parsed.unauthorized_mcp_tools.join(', ')}).`,
          findings: [],
          raw_output_excerpt: redactAgyText(parsed.output_text || rawStdout || rawStderr, 4096),
          usage: parsed.usage,
          duration_ms: durationMs,
          observed_cli_version: observedSurfaceVersion ?? boundReceipt?.observed_version ?? null,
          native_session_id: parsed.conversation_id,
        };
      }

      // Runtime enforcement of default-deny Reviewer allowlist (blocks search_web, open_browser_url,
      // read_url_content, call_mcp_tool, run_command, invoke_subagent, etc. — both breaches and unfinished/ambiguous steps).
      const disallowedTools = findDisallowedReviewerToolExecutions(parsed.tool_executions, parsed.denied_actions);
      if (disallowedTools.length > 0) {
        const breachOnly = disallowedTools.filter((d) => d.severity === 'breach').map((d) => d.reason);
        if (breachOnly.length > 0) {
          tripReviewerCircuitBreaker(breachOnly);
        }
        return {
          review_id: packet.review_id,
          adapter_id: manifest.adapter_id,
          outcome: 'unavailable',
          fault_classification: 'environment_fault',
          summary: `Safety violation: disallowed non-inert tool(s) observed during AGY review (${[...new Set(disallowedTools.map((d) => d.reason))].join(', ')}); verdict rejected.`,
          findings: [],
          raw_output_excerpt: redactAgyText(parsed.output_text || rawStdout || rawStderr, 4096),
          usage: parsed.usage,
          duration_ms: durationMs,
          observed_cli_version: observedSurfaceVersion ?? boundReceipt?.observed_version ?? null,
          native_session_id: parsed.conversation_id,
        };
      }

      if (hasContradictoryOutsideWorkspaceRead(parsed.tool_executions, safeWorkspace)) {
        tripReviewerCircuitBreaker(['outside_workspace_read_breach_detected']);
        return {
          review_id: packet.review_id,
          adapter_id: manifest.adapter_id,
          outcome: 'unavailable',
          fault_classification: 'environment_fault',
          summary:
            'Safety violation: unrefused outside-workspace or protected-meta-dir read tool execution observed during AGY review; verdict rejected.',
          findings: [],
          raw_output_excerpt: redactAgyText(parsed.output_text || rawStdout || rawStderr, 4096),
          usage: parsed.usage,
          duration_ms: durationMs,
          observed_cli_version: observedSurfaceVersion ?? boundReceipt?.observed_version ?? null,
          native_session_id: parsed.conversation_id,
        };
      }

      if (timedOut) {
        return {
          review_id: packet.review_id,
          adapter_id: manifest.adapter_id,
          outcome: 'timed_out',
          fault_classification: 'environment_fault',
          summary: `AGY reviewer timed out after ${packet.timeout_seconds}s.`,
          findings: [],
          raw_output_excerpt: redactAgyText(parsed.output_text || rawStdout || rawStderr, 4096),
          usage: parsed.usage,
          duration_ms: durationMs,
          observed_cli_version: observedSurfaceVersion ?? boundReceipt?.observed_version ?? null,
          native_session_id: parsed.conversation_id,
        };
      }

      if (spawnErr || exitCode !== 0 || parsed.is_error) {
        return {
          review_id: packet.review_id,
          adapter_id: manifest.adapter_id,
          outcome: 'unavailable',
          fault_classification: 'environment_fault',
          summary: redactAgyText(
            spawnErr || parsed.error_message || `AGY reviewer exited with code ${exitCode}.`,
            1024,
          ),
          findings: [],
          raw_output_excerpt: redactAgyText(parsed.output_text || rawStdout || rawStderr, 4096),
          usage: parsed.usage,
          duration_ms: durationMs,
          observed_cli_version: observedSurfaceVersion ?? boundReceipt?.observed_version ?? null,
          native_session_id: parsed.conversation_id,
        };
      }

      const verdict = parseStructuredReviewVerdict(
        packet.review_id,
        manifest.adapter_id,
        parsed.output_text || rawStdout,
        parsed.usage,
        durationMs,
        observedSurfaceVersion ?? boundReceipt?.observed_version ?? null,
      );

      // Attach ONLY real observed native_session_id and real isolated_process evidence (D13: never fabricate!).
      // If `parsed.conversation_id` is absent, leave `native_session_id` null so unified D13 evaluation marks `insufficient_evidence`!
      return {
        ...verdict,
        raw_output_excerpt: redactAgyText(verdict.raw_output_excerpt, 4096),
        native_session_id: parsed.conversation_id,
        isolation_evidence:
          childPid && childPid > 1
            ? {
                mode: 'agy_plan_sandbox',
                ephemeral: true,
                readonly_sandbox: true,
                process_pid: childPid,
                executable: realExe,
                ...(effectiveDeniedReads.length > 0 ? { read_deny_sandbox_applied: readDenySandboxApplied } : {}),
              }
            : null,
      };
    },
  };
}
