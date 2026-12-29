import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import {
  requireSupportedCapability,
  validateAdapterManifest,
  validateReviewPacket,
  type AdapterEnvironmentProbe,
  type AdapterEnvironmentProbeOptions,
  type AdapterManifest,
  type ObservedUsage,
  type ReviewFinding,
  type ReviewerAdapter,
  type ReviewPacket,
  type ReviewVerdict,
} from '../../domain/execution/adapters.ts';
import { ProtocolError } from '../../protocol/errors.ts';
import {
  assertWorkspaceNoDeniedOverlap,
  buildHostVerifiedReviewContextPrompt,
  prepareCrossOsReviewerIsolation,
  resolveCrossOsExecutable,
  terminateCrossOsProcessTree,
  type CrossOsReviewerIsolationSession,
} from '../../platform/isolation/reviewer-isolation.ts';
import {
  isMacSeatbeltAvailable,
  prepareReadDenyOverlaySession,
  prepareSandboxedSpawn,
  type ReadDenyOverlaySession,
} from '../../platform/macos/sandbox-exec.ts';
import {
  snapshotQualificationTreeStrict,
  snapshotsEqualAndValid,
} from '../shared/cli-qualification-core.ts';
import {
  buildCodexNativeReadDenyConfig,
  CODEX_NATIVE_READ_DENY_MECHANISM,
  probeCodexNativeReadDenyPermissions,
} from './codex-reviewer-sandbox.ts';
import {
  CLAUDE_REVIEWER_DIALECT,
  GROK_REVIEWER_DIALECT,
  OPENCODE_REVIEWER_DIALECT,
  discoverDialectCliSurface,
  findForbiddenToolActivity,
  getCliReviewerDialect,
  listCliReviewerDialects,
  parseOpenCodeToollessJsonOutput,
  parseToollessStreamJsonOutput,
  registerCliReviewerDialect,
  resolveEffectiveDialectIsolationMode,
  wrapWindowsBatchCommand,
  type CliDialectEnvContext,
  type CliDialectLaunchContext,
  type CliDialectModelOption,
  type CliDialectParsedOutput,
  type CliDialectPromptDelivery,
  type CliDialectSurfaceDiscovery,
  type CliDialectUsageMode,
  type CliReviewerDialect,
  type WindowsBatchWrappedCommand,
} from './cli-reviewer-dialects.ts';
import {
  assertSafeWorkspaceDir,
  discoverCodexMcpServerNames,
  extractLastJsonObject,
  formatCodexMcpDisableFlag,
  parseCodexJsonlStream,
  probeExecutableVersion,
} from '../codex/codex-worker-adapter.ts';
import { workerEnvironment } from '../../application/verification-policy.ts';
import { resolveCodexExecutable } from '../codex/codex-worker-config.ts';

export {
  CLAUDE_REVIEWER_DIALECT,
  GROK_REVIEWER_DIALECT,
  OPENCODE_REVIEWER_DIALECT,
  discoverDialectCliSurface,
  findForbiddenToolActivity,
  getCliReviewerDialect,
  listCliReviewerDialects,
  parseOpenCodeToollessJsonOutput,
  parseToollessStreamJsonOutput,
  registerCliReviewerDialect,
  resolveEffectiveDialectIsolationMode,
  wrapWindowsBatchCommand,
  type CliDialectEnvContext,
  type CliDialectLaunchContext,
  type CliDialectModelOption,
  type CliDialectParsedOutput,
  type CliDialectPromptDelivery,
  type CliDialectSurfaceDiscovery,
  type CliDialectUsageMode,
  type CliReviewerDialect,
  type WindowsBatchWrappedCommand,
};

export type CliReviewerPreset = 'codex' | 'claude' | 'grok' | 'opencode' | 'dialect' | 'generic';

export interface CliReviewerAdapterOptions {
  adapter_id: string;
  display_name?: string;
  preset: CliReviewerPreset;
  /** Declarative dialect for `preset: 'dialect'` (or overriding a built-in dialect like `claude` / `grok`). */
  dialect?: CliReviewerDialect;
  executable?: string;
  codex_home?: string;
  allowed_workspaces_root?: string;
  /** For 'generic' preset: structured argument builder. Must never invoke a shell. */
  build_args?: (packet: ReviewPacket, safeWorkspace: string) => string[];
  default_model?: string;
  extra_env_keys?: string[];
  /** Explicit test/nested-sandbox opt-in when Seatbelt cannot nest inside an outer sandbox. */
  allow_unsandboxed_when_nested?: boolean;
  denied_read_paths?: readonly string[];
  /** Optional platform override for cross-OS isolation testing (`'darwin' | 'linux' | 'win32'`). */
  platform_override?: NodeJS.Platform;
}

function resolveExecutable(
  explicit: string | undefined,
  preset: CliReviewerPreset,
  dialect: CliReviewerDialect | null,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (preset === 'codex') {
    try {
      return resolveCodexExecutable(explicit);
    } catch {
      return null;
    }
  }
  if (dialect) {
    return resolveCrossOsExecutable(
      explicit,
      dialect.binary_names,
      dialect.extra_search_paths ? dialect.extra_search_paths() : [],
      env,
    );
  }
  const candidates: string[] = [];
  if (explicit && explicit.trim()) {
    const trimmed = explicit.trim();
    if (isAbsolute(trimmed)) {
      candidates.push(trimmed);
    } else {
      for (const dir of (env.PATH ?? '').split(delimiter)) {
        if (dir && isAbsolute(dir)) candidates.push(join(dir, trimmed));
      }
    }
  }
  for (const candidate of candidates) {
    try {
      const resolved = realpathSync(candidate);
      if (process.platform !== 'win32') {
        accessSync(resolved, constants.X_OK);
      }
      if (lstatSync(resolved).isFile()) return resolved;
    } catch { /* next */ }
  }
  return null;
}

/** Strict validation of structured reviewer findings: rejects malformed entries instead of synthesizing defaults. */
function parseStrictFindings(raw: unknown): ReviewFinding[] | null {
  if (!Array.isArray(raw)) return null;
  const findings: ReviewFinding[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const rec = item as Record<string, unknown>;
    if (rec.severity !== 'critical' && rec.severity !== 'important' && rec.severity !== 'minor') return null;
    if (typeof rec.title !== 'string' || !rec.title.trim()) return null;
    if (typeof rec.detail !== 'string' || !rec.detail.trim()) return null;
    const file = rec.file === undefined || rec.file === null ? null : typeof rec.file === 'string' && rec.file.trim() ? rec.file.trim() : undefined;
    if (file === undefined) return null;
    const line = rec.line === undefined || rec.line === null
      ? null
      : typeof rec.line === 'number' && Number.isSafeInteger(rec.line) && rec.line > 0
        ? rec.line
        : undefined;
    if (line === undefined) return null;
    let category: ReviewFinding['category'] | undefined;
    if (rec.category !== undefined && rec.category !== null) {
      if (rec.category !== 'execution' && rec.category !== 'design' && rec.category !== 'security' && rec.category !== 'test') {
        return null;
      }
      category = rec.category;
    }
    findings.push({
      severity: rec.severity,
      title: rec.title.trim(),
      detail: rec.detail.trim(),
      file,
      line,
      ...(category ? { category } : {}),
    });
  }
  return findings;
}

function parseOptionalLocalizedVerdict(
  raw: unknown,
): import('../../domain/execution/adapters.ts').ReviewVerdictLocalizedMap | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const out: import('../../domain/execution/adapters.ts').ReviewVerdictLocalizedMap = {};
  const zh = rec['zh-CN'];
  if (zh && typeof zh === 'object' && !Array.isArray(zh)) {
    const zhRec = zh as Record<string, unknown>;
    const summary = typeof zhRec.summary === 'string' ? zhRec.summary.trim() : '';
    const findings: Array<{ title: string; detail: string }> = [];
    if (Array.isArray(zhRec.findings)) {
      for (const item of zhRec.findings) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          findings.push({ title: '', detail: '' });
          continue;
        }
        const fRec = item as Record<string, unknown>;
        findings.push({
          title: typeof fRec.title === 'string' ? fRec.title.trim() : '',
          detail: typeof fRec.detail === 'string' ? fRec.detail.trim() : '',
        });
      }
    }
    out['zh-CN'] = { summary, findings };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Strictly O(N) zero-regex fail-closed scan: detects any unescaped JSON `"outcome": "changes_required"` pair
 * (including arbitrary JSON whitespace or `\uXXXX` Unicode escapes) anywhere in `text`, independent of Markdown
 * fences. Prevents any malformed/non-standard fence from silently turning a `changes_required` review into `pass`. */
function containsConflictingChangesRequiredOutcome(text: string): boolean {
  const n = text.length;
  const MAX_KEY_LIT = 64;
  const MAX_VAL_LIT = 128;

  const parseBoundedJsonStringAt = (start: number, maxLitLen: number): { value: string; end: number } | null => {
    if (start >= n || text.charCodeAt(start) !== 34) return null; // '"'
    const limit = Math.min(n, start + maxLitLen);
    let escaped = false;
    let hasBackslash = false;
    for (let i = start + 1; i < limit; i += 1) {
      const c = text.charCodeAt(i);
      if (escaped) {
        escaped = false;
      } else if (c === 92) { // '\\'
        escaped = true;
        hasBackslash = true;
      } else if (c === 34) { // '"'
        if (!hasBackslash) {
          return { value: text.slice(start + 1, i), end: i + 1 };
        }
        try {
          const parsed = JSON.parse(text.slice(start, i + 1));
          if (typeof parsed === 'string') return { value: parsed, end: i + 1 };
        } catch {
          return null;
        }
        return null;
      }
    }
    return null;
  };

  let pos = 0;
  while (pos < n) {
    const q = text.indexOf('"', pos);
    if (q < 0) break;
    const nextCh = q + 1 < n ? text.charCodeAt(q + 1) : 0;
    if (nextCh !== 111 && nextCh !== 92) { // 'o' or '\\' (for \u006f)
      pos = q + 1;
      continue;
    }
    const key = parseBoundedJsonStringAt(q, MAX_KEY_LIT);
    if (!key || key.value !== 'outcome') {
      pos = q + 1;
      continue;
    }
    let p = key.end;
    while (p < n) {
      const c = text.charCodeAt(p);
      if (c === 32 || c === 9 || c === 13 || c === 10) p += 1;
      else break;
    }
    if (p >= n || text.charCodeAt(p) !== 58) { // ':'
      pos = p;
      continue;
    }
    p += 1;
    while (p < n) {
      const c = text.charCodeAt(p);
      if (c === 32 || c === 9 || c === 13 || c === 10) p += 1;
      else break;
    }
    const val = parseBoundedJsonStringAt(p, MAX_VAL_LIT);
    if (val && val.value === 'changes_required') {
      return true;
    }
    pos = p;
  }
  return false;
}

/** Strictly parse a structured JSON review verdict. Any missing required field (outcome,
 * fault_classification, summary, findings) or invalid finding entry returns `invalid_output` —
 * NEVER synthesizes defaults or passes malformed verdicts! */
export function parseStructuredReviewVerdict(
  reviewId: string,
  adapterId: string,
  outputText: string,
  usage: ObservedUsage | null,
  durationMs: number,
  observedCliVersion: string | null,
): ReviewVerdict {
  const invalidVerdict = (reason: string): ReviewVerdict => ({
    review_id: reviewId,
    adapter_id: adapterId,
    outcome: 'invalid_output',
    fault_classification: 'none',
    summary: reason,
    findings: [],
    raw_output_excerpt: outputText.slice(0, 4096),
    usage,
    duration_ms: durationMs,
    observed_cli_version: observedCliVersion,
  });

  const json = extractLastJsonObject(outputText);
  if (!json) return invalidVerdict('Reviewer output did not contain a valid structured JSON verdict.');

  const rawOutcome = json.outcome;
  if (rawOutcome !== 'pass' && rawOutcome !== 'changes_required') {
    return invalidVerdict(`Invalid or missing outcome field: expected "pass" or "changes_required".`);
  }
  const rawFault = json.fault_classification;
  if (rawFault !== 'none' && rawFault !== 'execution_fault' && rawFault !== 'design_fault' && rawFault !== 'environment_fault') {
    return invalidVerdict('Invalid or missing fault_classification field.');
  }
  if (typeof json.summary !== 'string' || !json.summary.trim()) {
    return invalidVerdict('Invalid or missing non-empty summary field.');
  }
  const findings = parseStrictFindings(json.findings);
  if (findings === null) {
    return invalidVerdict('Invalid or missing findings array in reviewer verdict.');
  }
  const localized = parseOptionalLocalizedVerdict(json.localized);

  let outcome: 'pass' | 'changes_required' = rawOutcome;
  if (outcome === 'pass' && findings.some((f) => f.severity === 'critical' || f.severity === 'important')) {
    outcome = 'changes_required';
  }
  if (outcome === 'pass' && containsConflictingChangesRequiredOutcome(outputText)) {
    return invalidVerdict(
      'Conflicting changes_required outcome detected in reviewer output while extracted verdict was pass.',
    );
  }

  return {
    review_id: reviewId,
    adapter_id: adapterId,
    outcome,
    fault_classification: rawFault,
    summary: json.summary.trim(),
    findings,
    ...(localized ? { localized } : {}),
    raw_output_excerpt: outputText.slice(0, 4096),
    usage,
    duration_ms: durationMs,
    observed_cli_version: observedCliVersion,
  };
}

function spawnSyncHelper(command: string, argv: string[], env: NodeJS.ProcessEnv, cwd?: string): string | null {
  try {
    const r = spawnSync(command, argv, { ...(cwd ? { cwd } : {}), encoding: 'utf8', timeout: 5000, env, shell: false });
    if (r.error || r.status !== 0) return null;
    const line = (r.stdout || r.stderr || '').trim().split(/\r?\n/)[0]?.trim();
    return line || null;
  } catch {
    return null;
  }
}

export function createCliReviewerAdapter(options: CliReviewerAdapterOptions): ReviewerAdapter {
  const activeDialect: CliReviewerDialect | null =
    options.dialect ??
    (options.preset !== 'codex' && options.preset !== 'generic' && options.preset !== 'dialect'
      ? getCliReviewerDialect(options.preset)
      : null);
  if (options.preset === 'dialect' && !activeDialect) {
    throw new ProtocolError('INVALID_ARGUMENT', 'CLI reviewer with preset="dialect" requires an explicit dialect.');
  }
  if (options.preset !== 'codex' && options.preset !== 'generic' && !activeDialect) {
    throw new ProtocolError('INVALID_ARGUMENT', `Unknown CLI reviewer preset/dialect: ${String(options.preset)}`);
  }

  // Never advertise supported read-only review for generic executables unless OS Seatbelt is genuinely enforced
  // (or caller is an explicit nested-sandbox test harness that opts in separately).
  const seatbeltLive = isMacSeatbeltAvailable();
  const genericEnforced = options.preset === 'generic' ? seatbeltLive : true;
  const allowNestedTestOnly = options.preset === 'generic' && !seatbeltLive && Boolean(options.allow_unsandboxed_when_nested);
  const supportsNativeUsage =
    options.preset === 'codex' || Boolean(activeDialect && activeDialect.usage_mode !== 'plain_none');
  const supportsReasoning = options.preset === 'codex' || activeDialect !== null;
  const supportsNativeSession = options.preset === 'codex' || activeDialect !== null;

  const manifest: AdapterManifest = validateAdapterManifest({
    manifest_version: 1,
    adapter_id: options.adapter_id,
    kind: 'reviewer',
    display_name: options.display_name ?? activeDialect?.display_name ?? `${options.adapter_id} Independent CLI Reviewer`,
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
      'execution.readonly_review': genericEnforced || allowNestedTestOnly ? 'supported' : 'unverified',
      'execution.process_tree_cancel': 'supported',
      'execution.structured_output': 'supported',
      'execution.native_usage_meter': supportsNativeUsage ? 'supported' : 'unverified',
      'execution.session_resume': 'unsupported',
      'execution.reasoning_effort': supportsReasoning ? 'supported' : 'unverified',
    },
    safety_boundaries: {
      workspace_isolation: genericEnforced ? 'strict_sandbox' : 'copy_only',
      network_default: 'denied',
      unauthorized_mcp_disabled: options.preset === 'codex' || activeDialect !== null || seatbeltLive,
      raw_config_secret_redacted: true,
      process_tree_owned: true,
    },
    review_evidence: {
      provides_native_session: supportsNativeSession,
      isolation_evidence_kind: 'isolated_process',
    },
  });

  const buildEnv = (): NodeJS.ProcessEnv => {
    const base = workerEnvironment(process.env);
    if (process.platform === 'win32') {
      for (const key of ['SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'] as const) {
        const v = process.env[key];
        if (typeof v === 'string' && !v.includes('\0') && !v.includes('\n') && !v.includes('\r')) {
          base[key] = v;
        }
      }
    }
    if (options.codex_home) base.CODEX_HOME = options.codex_home;
    if (options.extra_env_keys) {
      for (const key of options.extra_env_keys) {
        const v = process.env[key];
        if (typeof v === 'string' && !v.includes('\0') && !v.includes('\n')) base[key] = v;
      }
    }
    return base;
  };

  return {
    manifest,

    async inspectEnvironment(
      preferredExecutable?: string,
      probeOptions?: AdapterEnvironmentProbeOptions,
    ): Promise<AdapterEnvironmentProbe> {
      const env = buildEnv();
      const exe = resolveExecutable(preferredExecutable ?? options.executable, options.preset, activeDialect, env);
      if (!exe) {
        return {
          adapter_id: manifest.adapter_id,
          available: false,
          executable_path: null,
          observed_version: null,
          capabilities: structuredClone(manifest.capabilities),
          notes: [`Executable for reviewer "${manifest.adapter_id}" was not found.`],
        };
      }
      const effectiveDeniedReads = [
        ...new Set([...(options.denied_read_paths ?? []), ...(probeOptions?.denied_read_paths ?? [])]),
      ];
      let observedVersion: string | null = null;
      const extraNotes: string[] = [];

      if (activeDialect) {
        const effectiveIsoMode = resolveEffectiveDialectIsolationMode(activeDialect);
        let isoSession: CrossOsReviewerIsolationSession | null = null;
        let probeWorkspaceTmp: string | null = null;
        const explicitProbeWorkspace = probeOptions?.workspace_dir;
        const effectiveProbeWorkspace =
          explicitProbeWorkspace ??
          (probeWorkspaceTmp = realpathSync(mkdtempSync(join(tmpdir(), 'mf-rev-probe-'))));
        try {
          if (effectiveIsoMode === 'generic_sandboxed' || (effectiveDeniedReads.length > 0 && (options.platform_override ?? process.platform) === 'darwin')) {
            try {
              isoSession = prepareCrossOsReviewerIsolation({
                mode: effectiveIsoMode,
                workspace_dir: effectiveProbeWorkspace,
                denied_read_paths: effectiveDeniedReads,
                allow_unsandboxed_when_nested: Boolean(options.allow_unsandboxed_when_nested),
                ...(options.platform_override ? { platform_override: options.platform_override } : {}),
              });
            } catch (err) {
              if (err instanceof ProtocolError && err.code === 'FORBIDDEN') {
                throw err;
              }
              return {
                adapter_id: manifest.adapter_id,
                available: false,
                executable_path: exe,
                observed_version: null,
                capabilities: { ...structuredClone(manifest.capabilities), 'execution.readonly_review': 'unverified' },
                notes: [err instanceof Error ? err.message : String(err)],
              };
            }
          } else if (effectiveDeniedReads.length > 0 && explicitProbeWorkspace) {
            assertWorkspaceNoDeniedOverlap(explicitProbeWorkspace, effectiveDeniedReads);
          }

          const probeScratchDir = realpathSync(mkdtempSync(join(tmpdir(), `mf-rev-probe-scratch-${activeDialect.id}-`)));
          let surface: CliDialectSurfaceDiscovery;
          try {
            const dialectEnv = activeDialect.build_env({
              base_env: env,
              scratch_dir: probeScratchDir,
              overlay_config_path: null,
              probe_only: true,
            });
            const surfaceCwd = activeDialect.spawn_cwd_mode === 'scratch' ? probeScratchDir : effectiveProbeWorkspace;
            surface = discoverDialectCliSurface(
              exe,
              activeDialect,
              dialectEnv,
              isoSession ? (argv) => isoSession!.wrap(exe, argv) : undefined,
              surfaceCwd,
            );
          } finally {
            isoSession?.cleanup();
            try { rmSync(probeScratchDir, { recursive: true, force: true }); } catch { /* best-effort */ }
          }
          observedVersion = surface.version_line;
          if (!surface.surface_ok) {
            const issues: string[] = [];
            if (!surface.version_line) issues.push('version_probe_failed');
            if (surface.version_assessment && surface.version_assessment.status !== 'supported') {
              issues.push(
                `version_outside_compatible_range(${surface.version_line ?? 'unknown'} not in ${surface.version_assessment.compatibleRange})`,
              );
            }
            if (!surface.help_ok) issues.push('help_probe_failed');
            if (surface.missing_help_tokens.length > 0) {
              issues.push(`missing_isolation_flags:${surface.missing_help_tokens.join(',')}`);
            }
            return {
              adapter_id: manifest.adapter_id,
              available: false,
              executable_path: exe,
              observed_version: observedVersion,
              capabilities: { ...structuredClone(manifest.capabilities), 'execution.readonly_review': 'unverified' },
              notes: [
                `Dialect "${activeDialect.id}" CLI "${exe}" failed offline surface/version gate: ${issues.join('; ')}.`,
              ],
            };
          }
          const matrixNote = surface.version_assessment
            ? `, matrix=${surface.version_assessment.matrixRevision} (${surface.version_assessment.compatibleRange})`
            : '';
          return {
            adapter_id: manifest.adapter_id,
            available: true,
            executable_path: exe,
            observed_version: observedVersion,
            capabilities: structuredClone(manifest.capabilities),
            notes: [
              `Verified ${activeDialect.id} tool-less read-only reviewer "${exe}" (${observedVersion ?? 'unknown'}${matrixNote}).`,
            ],
          };
        } finally {
          if (probeWorkspaceTmp) {
            try { rmSync(probeWorkspaceTmp, { recursive: true, force: true }); } catch { /* best-effort */ }
          }
        }
      }

      if (options.preset === 'codex') {
        if (effectiveDeniedReads.length > 0) {
          let readDenySession: ReadDenyOverlaySession;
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
              executable_path: exe,
              observed_version: null,
              capabilities: { ...structuredClone(manifest.capabilities), 'execution.readonly_review': 'unverified' },
              notes: [err instanceof Error ? err.message : String(err)],
            };
          }
          try {
            const wrapped = readDenySession.wrap(exe, ['--version']);
            observedVersion = spawnSyncHelper(wrapped.command, wrapped.argv, env, probeOptions?.workspace_dir ?? tmpdir());
            if (readDenySession.sandbox_applied) {
              const nativeProbe = probeCodexNativeReadDenyPermissions(exe, env);
              if (!nativeProbe.supported) {
                return {
                  adapter_id: manifest.adapter_id,
                  available: false,
                  executable_path: exe,
                  observed_version: observedVersion,
                  capabilities: { ...structuredClone(manifest.capabilities), 'execution.readonly_review': 'unverified' },
                  notes: [nativeProbe.reason],
                };
              }
              extraNotes.push(nativeProbe.reason);
            }
          } finally {
            readDenySession.cleanup();
          }
        } else {
          observedVersion = probeExecutableVersion(exe, env);
        }
      }
      return {
        adapter_id: manifest.adapter_id,
        available: true,
        executable_path: exe,
        observed_version: observedVersion,
        capabilities: structuredClone(manifest.capabilities),
        notes: [
          options.preset === 'codex'
            ? (observedVersion ? `Observed CLI version (diagnostic only): ${observedVersion}` : 'CLI version probe produced no output (diagnostic only).')
            : 'Generic CLI executable presence verified without unsandboxed execution; version is observed strictly inside Seatbelt during review.',
          ...extraNotes,
        ],
      };
    },

    async review(rawPacket: ReviewPacket): Promise<ReviewVerdict> {
      const packet = validateReviewPacket(rawPacket);
      requireSupportedCapability(manifest, 'execution.readonly_review');
      const safeWorkspace = assertSafeWorkspaceDir(packet.workspace_dir, options.allowed_workspaces_root);
      const startedAt = Date.now();
      const env = buildEnv();
      const exe = resolveExecutable(options.executable, options.preset, activeDialect, env);
      if (!exe) {
        return {
          review_id: packet.review_id,
          adapter_id: manifest.adapter_id,
          outcome: 'unavailable',
          fault_classification: 'environment_fault',
          summary: `Reviewer CLI "${manifest.adapter_id}" is not installed or not executable.`,
          findings: [],
          raw_output_excerpt: '',
          usage: null,
          duration_ms: Date.now() - startedAt,
          observed_cli_version: null,
        };
      }

      // NEVER execute an untrusted generic CLI binary unsandboxed for --version!
      const effectiveDeniedReads = [
        ...new Set([...(options.denied_read_paths ?? []), ...(packet.denied_read_paths ?? [])]),
      ];
      assertWorkspaceNoDeniedOverlap(safeWorkspace, effectiveDeniedReads);

      if (activeDialect) {
        const effectiveIsoMode = resolveEffectiveDialectIsolationMode(activeDialect);
        let isoSession: CrossOsReviewerIsolationSession;
        try {
          isoSession = prepareCrossOsReviewerIsolation({
            mode: effectiveIsoMode,
            workspace_dir: safeWorkspace,
            denied_read_paths: effectiveDeniedReads,
            allow_unsandboxed_when_nested: Boolean(options.allow_unsandboxed_when_nested),
            ...(options.platform_override ? { platform_override: options.platform_override } : {}),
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
            summary: err instanceof Error ? err.message : String(err),
            findings: [],
            raw_output_excerpt: '',
            usage: null,
            duration_ms: Date.now() - startedAt,
            observed_cli_version: null,
          };
        }

        const scratchDir = realpathSync(mkdtempSync(join(tmpdir(), `mf-rev-${activeDialect.id}-`)));
        try {
          const overlayPath = activeDialect.needs_empty_overlay_config ? join(scratchDir, 'overlay.json') : null;
          if (overlayPath) {
            writeFileSync(overlayPath, '{}\n', { mode: 0o600 });
          }
          const probeDialectEnv = activeDialect.build_env({
            base_env: env,
            scratch_dir: scratchDir,
            overlay_config_path: overlayPath,
            probe_only: true,
          });
          const spawnCwd = activeDialect.spawn_cwd_mode === 'scratch' ? scratchDir : safeWorkspace;
          const surface = discoverDialectCliSurface(
            exe,
            activeDialect,
            probeDialectEnv,
            (argv) => isoSession.wrap(exe, argv),
            spawnCwd,
          );
          const dialectEnv = activeDialect.build_env({
            base_env: env,
            scratch_dir: scratchDir,
            overlay_config_path: overlayPath,
            observed_version_line: surface.version_line,
            help_output: surface.help_output,
          });
          if (!surface.surface_ok) {
            const issues: string[] = [];
            if (!surface.version_line) issues.push('version_probe_failed');
            if (surface.version_assessment && surface.version_assessment.status !== 'supported') {
              issues.push(
                `version_outside_compatible_range(${surface.version_line ?? 'unknown'} not in ${surface.version_assessment.compatibleRange})`,
              );
            }
            if (!surface.help_ok) issues.push('help_probe_failed');
            if (surface.missing_help_tokens.length > 0) {
              issues.push(`missing_isolation_flags:${surface.missing_help_tokens.join(',')}`);
            }
            return {
              review_id: packet.review_id,
              adapter_id: manifest.adapter_id,
              outcome: 'unavailable',
              fault_classification: 'environment_fault',
              summary: `Dialect "${activeDialect.id}" failed pre-review surface/version gate: ${issues.join('; ')}.`,
              findings: [],
              raw_output_excerpt: '',
              usage: null,
              duration_ms: Date.now() - startedAt,
              observed_cli_version: surface.version_line,
            };
          }

          const ctxPrompt = buildHostVerifiedReviewContextPrompt({
            base_prompt: packet.prompt,
            workspace_dir: safeWorkspace,
            changed_files: packet.changed_files,
            ...(packet.deleted_files && packet.deleted_files.length > 0 ? { deleted_files: packet.deleted_files } : {}),
            ...(packet.file_diffs ? { file_diffs: packet.file_diffs } : {}),
            denied_read_paths: effectiveDeniedReads,
          });
          // Fail closed BEFORE spending model tokens if any changed file was truncated, skipped, binary, or unreadable:
          // a tool-less reviewer cannot inspect omitted bytes and MUST NEVER return `pass` on partial coverage!
          if (ctxPrompt.incomplete_coverage) {
            const detailParts: string[] = [];
            if (ctxPrompt.truncated_files.length > 0) {
              detailParts.push(
                `truncated(${ctxPrompt.truncated_files.map((t) => `${t.path}:${t.included_bytes}/${t.total_bytes}B`).join(',')})`,
              );
            }
            if (ctxPrompt.skipped_files.length > 0) {
              detailParts.push(
                `skipped(${ctxPrompt.skipped_files.map((s) => `${s.path}:${s.reason}`).join(',')})`,
              );
            }
            return {
              review_id: packet.review_id,
              adapter_id: manifest.adapter_id,
              outcome: 'insufficient_evidence',
              fault_classification: 'environment_fault',
              summary: `Incomplete host-verified context for tool-less reviewer "${activeDialect.id}" (refused to rubber-stamp unseen code): ${detailParts.join('; ')}.`,
              findings: [],
              raw_output_excerpt: '',
              usage: null,
              duration_ms: Date.now() - startedAt,
              observed_cli_version: surface.version_line,
              isolation_evidence: {
                mode: effectiveIsoMode,
                ephemeral: true,
                readonly_sandbox: true,
                executable: exe,
                read_deny_sandbox_applied: isoSession.sandbox_applied,
                read_deny_mechanism: isoSession.mechanism,
              },
            };
          }
          const promptFilePath = activeDialect.prompt_delivery === 'prompt_file' ? join(scratchDir, 'prompt.txt') : null;
          if (promptFilePath) {
            writeFileSync(promptFilePath, ctxPrompt.prompt, { mode: 0o600 });
          }

          const sessionUuid = randomUUID();
          const launchCtx: CliDialectLaunchContext = {
            safe_workspace: safeWorkspace,
            session_id: sessionUuid,
            help_output: surface.help_output,
            prompt_file_path: promptFilePath,
            default_model: options.default_model ?? activeDialect.default_model,
          };
          const rawArgv = activeDialect.build_argv(packet, launchCtx);
          const wrapped = isoSession.wrap(exe, rawArgv);
          const launchPlan = wrapWindowsBatchCommand(wrapped.command, wrapped.argv, process.platform, dialectEnv);

          const beforeSnap = snapshotQualificationTreeStrict(safeWorkspace);
          if (!beforeSnap.ok) {
            return {
              review_id: packet.review_id,
              adapter_id: manifest.adapter_id,
              outcome: 'unavailable',
              fault_classification: 'environment_fault',
              summary: `Cannot verify pre-review workspace snapshot (${beforeSnap.reason}); refusing launch.`,
              findings: [],
              raw_output_excerpt: '',
              usage: null,
              duration_ms: Date.now() - startedAt,
              observed_cli_version: surface.version_line,
            };
          }

          const child = spawn(launchPlan.command, launchPlan.argv, {
            cwd: spawnCwd,
            env: dialectEnv,
            detached: process.platform !== 'win32',
            shell: false,
            ...(launchPlan.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
            ...(process.platform === 'win32' ? { windowsHide: true } : {}),
            stdio: ['pipe', 'pipe', 'pipe'],
          });

          const maxBytes = 4 * 1024 * 1024;
          let stdoutLen = 0;
          let stdoutTruncated = false;
          const stdoutChunks: Buffer[] = [];
          const stderrChunks: Buffer[] = [];
          let stderrLen = 0;
          let timedOut = false;
          let settled = false;
          let treeDrainPromise: Promise<boolean> | null = null;
          let finishRun: ((code: number | null, signal: NodeJS.Signals | null, err?: Error) => void) | null = null;

          child.stdout?.on('data', (chunk: Buffer) => {
            if (stdoutLen + chunk.length <= maxBytes) {
              stdoutChunks.push(chunk);
              stdoutLen += chunk.length;
            } else {
              stdoutTruncated = true;
            }
          });
          child.stderr?.on('data', (chunk: Buffer) => {
            if (stderrLen + chunk.length <= 64 * 1024) {
              stderrChunks.push(chunk);
              stderrLen += chunk.length;
            }
          });

          const timer = setTimeout(() => {
            if (!settled) {
              timedOut = true;
              treeDrainPromise = terminateCrossOsProcessTree(child.pid).then(
                (ok) => {
                  if (!ok && !settled) {
                    child.stdout?.destroy();
                    child.stderr?.destroy();
                    child.stdin?.destroy();
                    child.unref();
                    finishRun?.(child.exitCode, child.signalCode);
                  }
                  return ok;
                },
                () => {
                  if (!settled) {
                    child.stdout?.destroy();
                    child.stderr?.destroy();
                    child.stdin?.destroy();
                    child.unref();
                    finishRun?.(child.exitCode, child.signalCode);
                  }
                  return false;
                },
              );
            }
          }, packet.timeout_seconds * 1000);
          timer.unref();

          const runRes = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; err?: Error | undefined }>((res) => {
            const finish = (code: number | null, signal: NodeJS.Signals | null, err?: Error) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              res({ code, signal, err });
            };
            finishRun = finish;
            child.on('error', (err) => finish(null, null, err));
            child.on('close', (code, signal) => finish(code, signal));
            child.stdin?.on('error', () => { /* ignore early close */ });
            if (activeDialect.prompt_delivery === 'stdin') {
              child.stdin?.end(ctxPrompt.prompt, 'utf8');
            } else {
              child.stdin?.end();
            }
          });

          const treeTerminated: boolean | undefined = treeDrainPromise ? await treeDrainPromise : undefined;
          const durationMs = Date.now() - startedAt;
          const afterSnap = snapshotQualificationTreeStrict(safeWorkspace);
          const rawStdout = Buffer.concat(stdoutChunks).toString('utf8');
          const rawStderr = Buffer.concat(stderrChunks).toString('utf8');
          const timeoutIsoEvidence = {
            mode: effectiveIsoMode,
            ephemeral: true,
            readonly_sandbox: true,
            executable: exe,
            read_deny_sandbox_applied: isoSession.sandbox_applied,
            read_deny_mechanism: isoSession.mechanism,
            ...(treeTerminated !== undefined ? { process_tree_terminated: treeTerminated } : {}),
          };

          if (!snapshotsEqualAndValid(beforeSnap, afterSnap)) {
            return {
              review_id: packet.review_id,
              adapter_id: manifest.adapter_id,
              outcome: 'unavailable',
              fault_classification: 'environment_fault',
              summary: `Safety violation: ${activeDialect.id} reviewer mutated workspace; verdict rejected fail-closed.`,
              findings: [],
              raw_output_excerpt: (rawStdout || rawStderr).slice(0, 4096),
              usage: null,
              duration_ms: durationMs,
              observed_cli_version: surface.version_line,
              ...(treeTerminated !== undefined ? { isolation_evidence: timeoutIsoEvidence } : {}),
            };
          }
          if (runRes.err) {
            return {
              review_id: packet.review_id,
              adapter_id: manifest.adapter_id,
              outcome: 'unavailable',
              fault_classification: 'environment_fault',
              summary: `Reviewer process failed to start: ${runRes.err.message}`,
              findings: [],
              raw_output_excerpt: '',
              usage: null,
              duration_ms: durationMs,
              observed_cli_version: surface.version_line,
              ...(treeTerminated !== undefined ? { isolation_evidence: timeoutIsoEvidence } : {}),
            };
          }
          if (timedOut) {
            const drainedOk = treeTerminated ?? false;
            return {
              review_id: packet.review_id,
              adapter_id: manifest.adapter_id,
              outcome: 'timed_out',
              fault_classification: 'environment_fault',
              summary: drainedOk
                ? `Independent review exceeded ${packet.timeout_seconds}s timeout and process tree was terminated.`
                : `Independent review exceeded ${packet.timeout_seconds}s timeout; process tree termination could not be confirmed.`,
              findings: [],
              raw_output_excerpt: rawStdout.slice(0, 2048),
              usage: null,
              duration_ms: durationMs,
              observed_cli_version: surface.version_line,
              isolation_evidence: {
                ...timeoutIsoEvidence,
                process_tree_terminated: drainedOk,
              },
            };
          }
          if (stdoutTruncated) {
            return {
              review_id: packet.review_id,
              adapter_id: manifest.adapter_id,
              outcome: 'unavailable',
              fault_classification: 'environment_fault',
              summary: `Safety violation: ${activeDialect.id} reviewer stdout exceeded ${maxBytes} byte cap; verdict rejected fail-closed.`,
              findings: [],
              raw_output_excerpt: rawStdout.slice(0, 4096),
              usage: null,
              duration_ms: durationMs,
              observed_cli_version: surface.version_line,
            };
          }
          if (runRes.code !== 0) {
            return {
              review_id: packet.review_id,
              adapter_id: manifest.adapter_id,
              outcome: 'unavailable',
              fault_classification: 'environment_fault',
              summary: `Reviewer CLI "${activeDialect.id}" exited with status ${runRes.code ?? runRes.signal ?? 'unknown'}.`,
              findings: [],
              raw_output_excerpt: (rawStdout || rawStderr).slice(0, 4096),
              usage: null,
              duration_ms: durationMs,
              observed_cli_version: surface.version_line,
            };
          }

          const parsed = activeDialect.parse_output(rawStdout, rawStderr, launchCtx);
          if (parsed.safety_violation) {
            return {
              review_id: packet.review_id,
              adapter_id: manifest.adapter_id,
              outcome: 'unavailable',
              fault_classification: 'environment_fault',
              summary: parsed.parse_error ?? `Safety violation: ${parsed.safety_violation}`,
              findings: [],
              raw_output_excerpt: rawStdout.slice(0, 4096),
              usage: parsed.usage,
              duration_ms: durationMs,
              observed_cli_version: surface.version_line,
              native_session_id: parsed.native_session_id,
            };
          }
          if (!parsed.ok) {
            return {
              review_id: packet.review_id,
              adapter_id: manifest.adapter_id,
              outcome: 'invalid_output',
              fault_classification: 'none',
              summary: parsed.parse_error ?? 'Reviewer CLI stream-json output was incomplete or invalid.',
              findings: [],
              raw_output_excerpt: rawStdout.slice(0, 4096),
              usage: parsed.usage,
              duration_ms: durationMs,
              observed_cli_version: surface.version_line,
              native_session_id: parsed.native_session_id,
            };
          }

          const verdict = parseStructuredReviewVerdict(
            packet.review_id,
            manifest.adapter_id,
            parsed.output_text,
            parsed.usage,
            durationMs,
            surface.version_line,
          );
          return {
            ...verdict,
            native_session_id: parsed.native_session_id ?? null,
            native_turn_id: parsed.native_turn_id ?? null,
            isolation_evidence: {
              mode: `dialect_${activeDialect.id}_toolless_readonly`,
              ephemeral: true,
              readonly_sandbox: true,
              process_pid: child.pid ?? null,
              executable: exe,
              read_deny_sandbox_applied: isoSession.sandbox_applied,
              read_deny_mechanism: isoSession.mechanism,
            },
          };
        } finally {
          isoSession.cleanup();
          rmSync(scratchDir, { recursive: true, force: true });
        }
      }

      let observedVersion: string | null = null;
      let spawnCmd = exe;
      let spawnArgv: string[];
      let cleanupSandbox: (() => void) | null = null;
      let readDenySandboxApplied = false;
      let readDenyMechanism: string | undefined;

      if (options.preset === 'codex') {
        // Prepare read-deny overlay session BEFORE ANY subprocess execution (including `--version`!)
        // so Seatbelt-unavailable fails closed with strictly 0 spawns and `--version` runs under outer Seatbelt.
        // For `codex exec` itself, macOS forbids nested `/usr/bin/sandbox-exec`, so when `denied_read_paths`
        // is non-empty we verify and use Codex's native single-layer Seatbelt permission profile (`default_permissions`
        // extending `:read-only` with `none` filesystem entries, WITHOUT `--sandbox read-only` which overrides it).
        let useNativeReadDeny = false;
        if (effectiveDeniedReads.length > 0) {
          let readDenySession: ReadDenyOverlaySession;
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
              summary: err instanceof Error ? err.message : String(err),
              findings: [],
              raw_output_excerpt: '',
              usage: null,
              duration_ms: Date.now() - startedAt,
              observed_cli_version: null,
            };
          }
          try {
            const wrappedProbe = readDenySession.wrap(exe, ['--version']);
            observedVersion = spawnSyncHelper(wrappedProbe.command, wrappedProbe.argv, env);
            if (readDenySession.sandbox_applied) {
              const nativeProbe = probeCodexNativeReadDenyPermissions(exe, env);
              if (!nativeProbe.supported) {
                return {
                  review_id: packet.review_id,
                  adapter_id: manifest.adapter_id,
                  outcome: 'unavailable',
                  fault_classification: 'environment_fault',
                  summary: nativeProbe.reason,
                  findings: [],
                  raw_output_excerpt: '',
                  usage: null,
                  duration_ms: Date.now() - startedAt,
                  observed_cli_version: observedVersion,
                };
              }
              useNativeReadDeny = true;
              readDenySandboxApplied = true;
              readDenyMechanism = CODEX_NATIVE_READ_DENY_MECHANISM;
            } else {
              readDenySandboxApplied = false;
              readDenyMechanism = 'unsandboxed_nested_test_override';
            }
          } finally {
            readDenySession.cleanup();
          }
        } else {
          observedVersion = probeExecutableVersion(exe, env);
        }

        const mcpNames = discoverCodexMcpServerNames(options.codex_home);
        const rawCodexArgv: string[] = [
          'exec',
          '--json',
          '--color', 'never',
          '--ephemeral',
        ];
        if (useNativeReadDeny) {
          const nativeCfg = buildCodexNativeReadDenyConfig({
            safe_workspace: safeWorkspace,
            denied_read_paths: effectiveDeniedReads,
            ...(options.codex_home ? { codex_home: options.codex_home } : {}),
          });
          rawCodexArgv.push(
            '--cd', safeWorkspace,
            '--skip-git-repo-check',
            '--ignore-rules',
            '-c', 'approval_policy="never"',
            ...nativeCfg.config_args,
          );
        } else {
          rawCodexArgv.push(
            '--sandbox', 'read-only',
            '--cd', safeWorkspace,
            '--skip-git-repo-check',
            '-c', 'approval_policy="never"',
            '-c', 'web_search="disabled"',
            '-c', 'notify=[]',
          );
        }
        rawCodexArgv.push(
          '--disable', 'hooks',
          '--disable', 'plugins',
          '--disable', 'apps',
          '--disable', 'browser_use',
          '--disable', 'computer_use',
          '--disable', 'image_generation',
          '--disable', 'multi_agent',
        );
        const model = packet.model ?? options.default_model;
        if (model && model !== 'default' && model !== 'auto') rawCodexArgv.push('--model', model);
        if (packet.reasoning_effort) rawCodexArgv.push('-c', `model_reasoning_effort="${packet.reasoning_effort}"`);
        for (const name of mcpNames) rawCodexArgv.push('-c', formatCodexMcpDisableFlag(name));
        rawCodexArgv.push('-');
        spawnArgv = rawCodexArgv;
      } else {
        if (isMacSeatbeltAvailable()) {
          const probePlan = prepareSandboxedSpawn({
            executable: exe,
            argv: ['--version'],
            workspace_dir: safeWorkspace,
            mode: 'readOnly',
            ...(effectiveDeniedReads.length > 0 ? { denied_read_paths: effectiveDeniedReads } : {}),
          });
          try {
            const probeEnv = { ...env, TMPDIR: probePlan.private_tmp_dir };
            observedVersion = spawnSyncHelper(probePlan.command, probePlan.argv, probeEnv);
          } finally {
            probePlan.cleanup();
          }
        } else if (allowNestedTestOnly) {
          observedVersion = probeExecutableVersion(exe, env);
        }
        if (!options.build_args) {
          throw new ProtocolError('INVALID_ARGUMENT', 'Generic CLI reviewer requires a structured build_args callback.');
        }
        const rawArgs = options.build_args(packet, safeWorkspace);
        // Enforce OS Seatbelt read-only + deny-network sandbox around generic CLI reviewers!
        const plan = prepareSandboxedSpawn({
          executable: exe,
          argv: rawArgs,
          workspace_dir: safeWorkspace,
          mode: 'readOnly',
          ...(effectiveDeniedReads.length > 0 ? { denied_read_paths: effectiveDeniedReads } : {}),
          allow_unsandboxed_when_nested: Boolean(options.allow_unsandboxed_when_nested),
        });
        spawnCmd = plan.command;
        spawnArgv = plan.argv;
        readDenySandboxApplied = plan.sandbox_applied;
        env.TMPDIR = plan.private_tmp_dir;
        cleanupSandbox = plan.cleanup;
      }

      try {
        const child = spawn(spawnCmd, spawnArgv, {
          cwd: safeWorkspace,
          env,
          detached: process.platform !== 'win32',
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
        });

        const maxBytes = 4 * 1024 * 1024;
        let stdoutLen = 0;
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let timedOut = false;
        let settled = false;
        let treeDrainPromise: Promise<boolean> | null = null;
        let finishRun: ((code: number | null, signal: NodeJS.Signals | null, err?: Error) => void) | null = null;

        child.stdout?.on('data', (chunk: Buffer) => {
          if (stdoutLen + chunk.length <= maxBytes) {
            stdoutChunks.push(chunk);
            stdoutLen += chunk.length;
          }
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          if (stderrChunks.reduce((a, b) => a + b.length, 0) < 64 * 1024) stderrChunks.push(chunk);
        });

        const timer = setTimeout(() => {
          if (!settled) {
            timedOut = true;
            treeDrainPromise = terminateCrossOsProcessTree(child.pid).then(
              (ok) => {
                if (!ok && !settled) {
                  child.stdout?.destroy();
                  child.stderr?.destroy();
                  child.stdin?.destroy();
                  child.unref();
                  finishRun?.(child.exitCode, child.signalCode);
                }
                return ok;
              },
              () => {
                if (!settled) {
                  child.stdout?.destroy();
                  child.stderr?.destroy();
                  child.stdin?.destroy();
                  child.unref();
                  finishRun?.(child.exitCode, child.signalCode);
                }
                return false;
              },
            );
          }
        }, packet.timeout_seconds * 1000);
        timer.unref();

        const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; err?: Error | undefined }>((res) => {
          const finish = (code: number | null, signal: NodeJS.Signals | null, err?: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            res({ code, signal, err });
          };
          finishRun = finish;
          child.on('error', (err) => finish(null, null, err));
          child.on('close', (code, signal) => finish(code, signal));
          child.stdin?.on('error', () => { /* ignore early close */ });
          child.stdin?.end(packet.prompt, 'utf8');
        });

        const treeTerminated: boolean | undefined = treeDrainPromise ? await treeDrainPromise : undefined;
        const durationMs = Date.now() - startedAt;
        const genericIsoMode = options.preset === 'codex' ? 'isolated_ephemeral_codex_cli_process' : 'isolated_cli_process';
        if (result.err) {
          return {
            review_id: packet.review_id,
            adapter_id: manifest.adapter_id,
            outcome: 'unavailable',
            fault_classification: 'environment_fault',
            summary: `Reviewer process failed to start: ${result.err.message}`,
            findings: [],
            raw_output_excerpt: '',
            usage: null,
            duration_ms: durationMs,
            observed_cli_version: observedVersion,
            ...(treeTerminated !== undefined
              ? {
                  isolation_evidence: {
                    mode: genericIsoMode,
                    ephemeral: true,
                    readonly_sandbox: true,
                    process_tree_terminated: treeTerminated,
                  },
                }
              : {}),
          };
        }
        if (timedOut) {
          const drainedOk = treeTerminated ?? false;
          return {
            review_id: packet.review_id,
            adapter_id: manifest.adapter_id,
            outcome: 'timed_out',
            fault_classification: 'environment_fault',
            summary: drainedOk
              ? `Independent review exceeded ${packet.timeout_seconds}s timeout and process tree was terminated.`
              : `Independent review exceeded ${packet.timeout_seconds}s timeout; process tree termination could not be confirmed.`,
            findings: [],
            raw_output_excerpt: Buffer.concat(stdoutChunks).toString('utf8').slice(0, 2048),
            usage: null,
            duration_ms: durationMs,
            observed_cli_version: observedVersion,
            isolation_evidence: {
              mode: genericIsoMode,
              ephemeral: true,
              readonly_sandbox: true,
              process_tree_terminated: drainedOk,
            },
          };
        }

        const rawStdout = Buffer.concat(stdoutChunks).toString('utf8');
        const rawStderr = Buffer.concat(stderrChunks).toString('utf8');
        if (result.code !== 0) {
          return {
            review_id: packet.review_id,
            adapter_id: manifest.adapter_id,
            outcome: 'unavailable',
            fault_classification: 'environment_fault',
            summary: `Reviewer CLI exited with status ${result.code ?? result.signal ?? 'unknown'}.`,
            findings: [],
            raw_output_excerpt: (rawStdout || rawStderr).slice(0, 4096),
            usage: null,
            duration_ms: durationMs,
            observed_cli_version: observedVersion,
          };
        }

        const parsed = options.preset === 'codex'
          ? parseCodexJsonlStream(rawStdout, { expectedWorkspaceDir: safeWorkspace, readOnly: true })
          : {
              outputText: rawStdout.trim() ? rawStdout : '',
              usage: null as ObservedUsage | null,
              nativeSessionId: null as string | null,
              nativeTurnId: null as string | null,
              safetyViolations: [] as string[],
            };

        const isolationEvidence = {
          mode: options.preset === 'codex' ? 'isolated_ephemeral_codex_cli_process' : 'isolated_cli_process',
          ephemeral: true,
          readonly_sandbox: true,
          process_pid: child.pid ?? null,
          executable: exe,
          ...(effectiveDeniedReads.length > 0
            ? {
                read_deny_sandbox_applied: readDenySandboxApplied,
                ...(readDenyMechanism ? { read_deny_mechanism: readDenyMechanism } : {}),
              }
            : {}),
        };

        if (parsed.safetyViolations.length > 0) {
          return {
            review_id: packet.review_id,
            adapter_id: manifest.adapter_id,
            outcome: 'unavailable',
            fault_classification: 'environment_fault',
            summary: `Safety violation: codex reviewer emitted restricted event (${parsed.safetyViolations.join(', ')}); verdict rejected fail-closed.`,
            findings: [],
            raw_output_excerpt: rawStdout.slice(0, 4096),
            usage: parsed.usage,
            duration_ms: durationMs,
            observed_cli_version: observedVersion,
            native_session_id: parsed.nativeSessionId ?? null,
            native_turn_id: parsed.nativeTurnId ?? null,
            isolation_evidence: isolationEvidence,
          };
        }

        const verdict = parseStructuredReviewVerdict(
          packet.review_id,
          manifest.adapter_id,
          parsed.outputText,
          parsed.usage,
          durationMs,
          observedVersion,
        );
        return {
          ...verdict,
          native_session_id: parsed.nativeSessionId ?? null,
          native_turn_id: parsed.nativeTurnId ?? null,
          isolation_evidence: isolationEvidence,
        };
      } finally {
        cleanupSandbox?.();
      }
    },
  };
}
