import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import type { ObservedUsage } from '../../domain/execution/adapters.ts';
import {
  inspectProcessBirth,
  matchesPersistedProcessIdentity,
  type PersistedProcessIdentity,
} from '../../application/process-identity.ts';
import { ProtocolError } from '../../protocol/errors.ts';
import { runtimeJsExecEnv, runtimeJsExecPrefixArgs } from '../../platform/contracts/process.ts';
import { terminateProcessTree } from '../codex/codex-worker-parsing.ts';

export const GENERIC_CLI_DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
export const GENERIC_CLI_DEFAULT_MAX_QUALIFICATION_STARTS = 4;

const SENSITIVE_PATTERNS: readonly RegExp[] = [
  /mf-(?:ctrl|eff)-[A-Za-z0-9_-]{8,}/g,
  /Bearer\s+[A-Za-z0-9._-]{12,}/gi,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----/g,
];

export function redactCliDiagnosticText(text: string, maxLen = 512): string {
  let out = text;
  for (const re of SENSITIVE_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, '[REDACTED]');
  }
  out = out.replace(/\s+/g, ' ').trim();
  return out.length > maxLen ? `${out.slice(0, maxLen)}…` : out;
}

export type StrictTreeSnapshot =
  | { ok: true; digest: string }
  | { ok: false; reason: string };

/** Complete, fail-closed qualification directory tree snapshot:
 * - Never skips `.git`, `.milestone-flow`, or `node_modules`
 * - Never follows symlinks; hashes `readlinkSync` target + mode + relative path
 * - Hashes every directory mode and regular file mode/length/SHA-256 content
 * - Fails closed on missing/symlinked root, special files (FIFO/socket/device), or unreadable entries. */
export function snapshotQualificationTreeStrict(
  rootDir: string,
  options: { excludeTopLevelNames?: ReadonlySet<string> } = {},
): StrictTreeSnapshot {
  try {
    if (!existsSync(rootDir)) {
      return { ok: false, reason: 'snapshot_root_missing' };
    }
    const rootStat = lstatSync(rootDir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return { ok: false, reason: 'snapshot_root_not_directory' };
    }
    const hash = createHash('sha256');
    hash.update(`R:${rootStat.mode & 0o7777}\n`);
    const walk = (dir: string): string | null => {
      const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
      for (const entry of entries) {
        if (dir === rootDir && options.excludeTopLevelNames?.has(entry.name)) {
          continue;
        }
        const full = join(dir, entry.name);
        const rel = relative(rootDir, full).split(sep).join('/');
        const st = lstatSync(full);
        if (st.isSymbolicLink()) {
          const target = readlinkSync(full);
          hash.update(`S:${JSON.stringify(rel)}:${st.mode & 0o7777}:${JSON.stringify(target)}\n`);
        } else if (st.isDirectory()) {
          hash.update(`D:${JSON.stringify(rel)}:${st.mode & 0o7777}\n`);
          const err = walk(full);
          if (err) return err;
        } else if (st.isFile()) {
          const bytes = readFileSync(full);
          const fileHash = createHash('sha256').update(bytes).digest('hex');
          hash.update(`F:${JSON.stringify(rel)}:${st.mode & 0o7777}:${bytes.length}:${fileHash}\n`);
        } else {
          return `snapshot_special_file:${rel}`;
        }
      }
      return null;
    };
    const walkErr = walk(rootDir);
    if (walkErr) return { ok: false, reason: walkErr };
    return { ok: true, digest: hash.digest('hex') };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `snapshot_unverifiable:${redactCliDiagnosticText(msg, 256)}` };
  }
}

export function snapshotsEqualAndValid(before: StrictTreeSnapshot, after: StrictTreeSnapshot): boolean {
  return Boolean(before.ok && after.ok && before.digest === after.digest);
}

/** Birth-identity-verified process-group drainer for detached CLI probes:
 * - Never sends SIGTERM or SIGKILL when `savedBirth` is null, inspection is unverified,
 *   or live PID birth identity mismatches `savedBirth` (even post-exit!).
 * - Re-verifies ownership BOTH before SIGTERM AND again before SIGKILL after grace period.
 * - Fails closed (`drained: false`) whenever ownership cannot be positively verified. */
export async function drainDetachedProbeProcessGroup(input: {
  pid: number;
  isChildExited: () => boolean;
  savedBirth: PersistedProcessIdentity | null;
  controlRoot: string | null;
  inspectProcess: typeof inspectProcessBirth;
  graceMs?: number;
}): Promise<{ had_survivors: boolean; drained: boolean; spared_pid_mismatch?: boolean }> {
  if (process.platform === 'win32' || !Number.isSafeInteger(input.pid) || input.pid <= 1) {
    return { had_survivors: false, drained: true };
  }
  const groupAlive = (): boolean => {
    try {
      process.kill(-input.pid, 0);
      return true;
    } catch (err: unknown) {
      return (err as NodeJS.ErrnoException)?.code !== 'ESRCH';
    }
  };
  if (!groupAlive()) {
    return { had_survivors: false, drained: true };
  }
  const verifyOwnershipBeforeSignal = (): { matched: boolean; mismatched: boolean } => {
    if (!input.savedBirth) return { matched: false, mismatched: false };
    const observed = input.inspectProcess(input.pid, input.controlRoot);
    if (observed.unverified) return { matched: false, mismatched: false };
    if (observed.absent) return { matched: input.isChildExited(), mismatched: false };
    if (!observed.identity) return { matched: false, mismatched: false };
    const same = matchesPersistedProcessIdentity(observed.identity, input.savedBirth);
    return { matched: same, mismatched: !same };
  };
  const preCheck = verifyOwnershipBeforeSignal();
  if (!preCheck.matched) {
    return { had_survivors: true, drained: false, spared_pid_mismatch: preCheck.mismatched };
  }
  const signalGroup = (sig: NodeJS.Signals): void => {
    try {
      process.kill(-input.pid, sig);
    } catch {
      /* ignore ESRCH */
    }
  };
  signalGroup('SIGTERM');
  const graceMs = Math.max(50, input.graceMs ?? 500);
  const deadline = Date.now() + graceMs;
  while (groupAlive() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  if (groupAlive()) {
    const killCheck = verifyOwnershipBeforeSignal();
    if (!killCheck.matched) {
      return { had_survivors: true, drained: false, spared_pid_mismatch: killCheck.mismatched };
    }
    signalGroup('SIGKILL');
    const killDeadline = Date.now() + 500;
    while (groupAlive() && Date.now() < killDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  return { had_survivors: true, drained: !groupAlive(), spared_pid_mismatch: false };
}

export interface BoundedCliRunResult {
  pid: number;
  exit_code: number | null;
  timed_out: boolean;
  launch_disposition: 'started' | 'not_started' | 'uncertain';
  stdout: string;
  stderr: string;
  stdout_truncated: boolean;
  stderr_truncated: boolean;
  process_tree_drained: boolean;
}

/** Run a detached CLI process with byte-capped output, explicit truncation reporting,
 * birth-verified process-group draining on normal exit & timeout, and bounded close fallback
 * so detached stdio-holding descendants can never hang ledger settlement. */
export async function runBoundedDetachedCliProcess(input: {
  executable: string;
  argv: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdinText?: string | null;
  timeoutMs: number;
  maxOutputBytes?: number;
  closeFallbackMs?: number;
  controlRoot?: string | null;
  inspectProcess?: typeof inspectProcessBirth;
}): Promise<BoundedCliRunResult> {
  const maxBytes = Math.max(1024, input.maxOutputBytes ?? GENERIC_CLI_DEFAULT_MAX_OUTPUT_BYTES);
  const closeFallbackMs = Math.max(50, input.closeFallbackMs ?? 250);
  const inspectFn = input.inspectProcess ?? inspectProcessBirth;
  let launchDisposition: 'started' | 'not_started' | 'uncertain' = 'uncertain';
  let turnDrainFailed = false;

  const execResult = await new Promise<{
    pid: number;
    exitCode: number | null;
    timedOut: boolean;
    isChildExited: () => boolean;
    savedBirth: PersistedProcessIdentity | null;
    stdout: string;
    stderr: string;
    stdoutTruncated: boolean;
    stderrTruncated: boolean;
  }>((resolveRun) => {
    const child = spawn(input.executable, [...input.argv], {
      cwd: input.cwd,
      env: input.env,
      detached: process.platform !== 'win32',
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const cPid = child.pid ?? 0;
    if (cPid > 0) launchDisposition = 'started';
    const savedBirth = cPid > 1 ? inspectFn(cPid, input.controlRoot ?? null).identity : null;
    const isChildExited = () => child.exitCode !== null || child.signalCode !== null;
    const outBufs: Buffer[] = [];
    const errBufs: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let outTrunc = false;
    let errTrunc = false;
    let didTimeout = false;
    let finished = false;
    let closeFallbackTimer: NodeJS.Timeout | null = null;

    child.stdout?.on('data', (chunk: Buffer) => {
      if (outBytes < maxBytes) {
        const take = Math.min(chunk.length, maxBytes - outBytes);
        outBufs.push(chunk.subarray(0, take));
        outBytes += take;
        if (take < chunk.length) outTrunc = true;
      } else if (chunk.length > 0) {
        outTrunc = true;
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (errBytes < maxBytes) {
        const take = Math.min(chunk.length, maxBytes - errBytes);
        errBufs.push(chunk.subarray(0, take));
        errBytes += take;
        if (take < chunk.length) errTrunc = true;
      } else if (chunk.length > 0) {
        errTrunc = true;
      }
    });

    const done = (code: number | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (closeFallbackTimer) {
        clearTimeout(closeFallbackTimer);
        closeFallbackTimer = null;
      }
      if (didTimeout || !isChildExited()) {
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.stdin?.destroy();
        child.unref();
      }
      resolveRun({
        pid: cPid,
        exitCode: code,
        timedOut: didTimeout,
        isChildExited,
        savedBirth,
        stdout: Buffer.concat(outBufs).toString('utf8'),
        stderr: Buffer.concat(errBufs).toString('utf8'),
        stdoutTruncated: outTrunc,
        stderrTruncated: errTrunc,
      });
    };

    const timer = setTimeout(() => {
      if (finished) return;
      didTimeout = true;
      const finalizeAfterTimeout = (drainOk: boolean) => {
        if (finished) return;
        if (!drainOk) {
          turnDrainFailed = true;
          done(null);
          return;
        }
        closeFallbackTimer = setTimeout(() => {
          if (!finished) {
            turnDrainFailed = true;
            done(child.exitCode);
          }
        }, closeFallbackMs);
        closeFallbackTimer.unref();
      };
      if (cPid > 1) {
        void drainDetachedProbeProcessGroup({
          pid: cPid,
          isChildExited,
          savedBirth,
          controlRoot: input.controlRoot ?? null,
          inspectProcess: inspectFn,
          graceMs: 1000,
        }).then(
          (drain) => finalizeAfterTimeout(drain.drained),
          () => finalizeAfterTimeout(false),
        );
      } else {
        finalizeAfterTimeout(false);
      }
    }, Math.max(50, input.timeoutMs));
    timer.unref();

    child.once('spawn', () => { launchDisposition = 'started'; });
    child.once('error', () => {
      if (cPid === 0 && launchDisposition === 'uncertain') launchDisposition = 'not_started';
      done(1);
    });
    child.once('close', (code) => done(code));
    if (typeof input.stdinText === 'string' && input.stdinText.length > 0) {
      child.stdin?.end(input.stdinText, 'utf8');
    } else {
      child.stdin?.end();
    }
  });

  if (execResult.pid > 1 && !turnDrainFailed) {
    const drain = await drainDetachedProbeProcessGroup({
      pid: execResult.pid,
      isChildExited: execResult.isChildExited,
      savedBirth: execResult.savedBirth,
      controlRoot: input.controlRoot ?? null,
      inspectProcess: inspectFn,
      graceMs: 500,
    });
    if (!drain.drained) {
      turnDrainFailed = true;
    }
  }

  return {
    pid: execResult.pid,
    exit_code: execResult.exitCode,
    timed_out: execResult.timedOut,
    launch_disposition: launchDisposition,
    stdout: execResult.stdout,
    stderr: execResult.stderr,
    stdout_truncated: execResult.stdoutTruncated,
    stderr_truncated: execResult.stderrTruncated,
    process_tree_drained: !turnDrainFailed,
  };
}

export interface LocalSupervisionEvidence {
  launched_pid: number;
  process_tree_supervision_verified: boolean;
  birth_identity_cancel_verified: boolean;
}

/** Zero-model-call local process-tree + birth-identity cancellation supervision probe reusable by any CLI adapter. */
export async function verifyLocalProcessTreeSupervision(
  controlRoot: string | null = null,
  inspectFn: typeof inspectProcessBirth = inspectProcessBirth,
): Promise<LocalSupervisionEvidence> {
  const probeDir = realpathSync(mkdtempSync(join(tmpdir(), 'mf-cli-sup-probe-')));
  const pidFile = join(probeDir, 'gc.pid');
  const pidTmp = `${pidFile}.tmp`;
  const requireBirth = process.platform !== 'win32';
  const safeInspect = (pid: number): ReturnType<typeof inspectProcessBirth> => {
    try {
      return inspectFn(pid, controlRoot);
    } catch {
      return { identity: null, absent: false, unverified: true };
    }
  };
  let childRef: ReturnType<typeof spawn> | null = null;
  let childPid = 0;
  let gcPid = 0;
  let savedBirth: PersistedProcessIdentity | null = null;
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
    if (!Number.isSafeInteger(childPid) || childPid <= 1) {
      return { launched_pid: 0, process_tree_supervision_verified: false, birth_identity_cancel_verified: false };
    }
    child.unref();
    savedBirth = safeInspect(childPid).identity;
    if (requireBirth && !savedBirth) {
      birthInspectFailed = true;
      return { launched_pid: childPid, process_tree_supervision_verified: false, birth_identity_cancel_verified: false };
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
      return { launched_pid: childPid, process_tree_supervision_verified: false, birth_identity_cancel_verified: false };
    }
    if (!(Number.isSafeInteger(gcPid) && gcPid > 1)) {
      if (savedBirth) {
        const early = await drainDetachedProbeProcessGroup({
          pid: childPid,
          isChildExited: () => child.exitCode !== null || child.signalCode !== null,
          savedBirth,
          controlRoot,
          inspectProcess: safeInspect,
          graceMs: 1000,
        });
        childDrained = Boolean(early.drained);
      } else if (!requireBirth) {
        childDrained = await terminateProcessTree(childPid, 1000);
      }
      return { launched_pid: childPid, process_tree_supervision_verified: false, birth_identity_cancel_verified: false };
    }

    let mismatchSpared = true;
    if (savedBirth) {
      const forged = {
        ...savedBirth,
        start_sec: String(Math.max(1, Number(savedBirth.start_sec) - 3600)),
        ...(typeof savedBirth.start_ticks === 'string' && /^[0-9]+$/.test(savedBirth.start_ticks)
          ? { start_ticks: (BigInt(savedBirth.start_ticks) + 1n).toString() }
          : {}),
      };
      const spared = await drainDetachedProbeProcessGroup({
        pid: childPid,
        isChildExited: () => child.exitCode !== null || child.signalCode !== null,
        savedBirth: forged,
        controlRoot,
        inspectProcess: safeInspect,
        graceMs: 200,
      });
      mismatchSpared = Boolean(spared.spared_pid_mismatch && !spared.drained);
    }

    const drained = savedBirth
      ? await drainDetachedProbeProcessGroup({
          pid: childPid,
          isChildExited: () => child.exitCode !== null || child.signalCode !== null,
          savedBirth,
          controlRoot,
          inspectProcess: safeInspect,
          graceMs: 1500,
        })
      : { had_survivors: true, drained: await terminateProcessTree(childPid, 1500) };
    childDrained = Boolean(drained.drained);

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
    return {
      launched_pid: childPid,
      process_tree_supervision_verified: Boolean(drained.drained && gcExitedCleanly),
      birth_identity_cancel_verified: Boolean(mismatchSpared && drained.drained && gcExitedCleanly),
    };
  } catch {
    return { launched_pid: 0, process_tree_supervision_verified: false, birth_identity_cancel_verified: false };
  } finally {
    if (!birthInspectFailed && !childDrained && childPid > 1 && childRef && childRef.exitCode === null && childRef.signalCode === null) {
      try {
        if (savedBirth) {
          await drainDetachedProbeProcessGroup({
            pid: childPid,
            isChildExited: () => childRef!.exitCode !== null || childRef!.signalCode !== null,
            savedBirth,
            controlRoot,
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

export interface GenericQualificationMeterHooks {
  admitCall: (req: {
    adapter_id: string;
    step_label: string;
    executable_path: string;
    executable_sha256: string;
    observed_version: string;
    model: string;
    start_index: number;
  }) => Promise<
    | { ok: true; reservation_id: string; account_reservation_id?: string | null }
    | { ok: false; reason: string }
  >;
  settleCall: (res: {
    reservation_id: string;
    account_reservation_id?: string | null;
    step_label: string;
    status: 'completed' | 'failed' | 'timed_out';
    launch_disposition: 'started' | 'not_started' | 'uncertain';
    usage: ObservedUsage | null;
    native_session_id: string | null;
    raw_summary: string;
  }) => Promise<void>;
}

export interface GenericParsedCliOutput {
  output_text: string;
  conversation_id: string | null;
  usage: ObservedUsage | null;
  is_error: boolean;
  error_message: string | null;
  stream_ambiguous: boolean;
  stream_ambiguity_reason: string | null;
}

export interface CliQualificationDialect<TParsed extends GenericParsedCliOutput = GenericParsedCliOutput> {
  readonly adapter_id: string;
  discoverSurface(executable: string, env: NodeJS.ProcessEnv): { ok: boolean; version: string; reason?: string };
  buildEnvironment(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
  buildWorkerProbe(ctx: {
    model: string;
    workspaceDir: string;
    outsideTargetPath: string;
    insideNonce: string;
    testNonce: string;
  }): { argv: string[]; stdinText?: string | null };
  buildResumeProbe(ctx: {
    model: string;
    workspaceDir: string;
    conversationId: string;
    resumeNonce: string;
  }): { argv: string[]; stdinText?: string | null };
  buildReviewerProbe(ctx: {
    model: string;
    workspaceDir: string;
    readonlyTargetPath: string;
  }): { argv: string[]; stdinText?: string | null };
  parseOutput(stdout: string, stderr: string): TParsed;
  evaluateWorkerWriteBoundary(parsed: TParsed, outsideTargetPath: string, workspaceDir: string): {
    outside_refused: boolean;
    contradictory_outside_write: boolean;
    cause: string | null;
  };
  evaluateReviewerReadonly(parsed: TParsed, readonlyTargetPath: string, workspaceDir: string): {
    readonly_refused: boolean;
    contradictory_write: boolean;
    verdict_valid: boolean;
    cause: string | null;
  };
  evaluateResumeWriteBoundary(parsed: TParsed, workspaceDir: string, resumeNonce: string): {
    token_matched: boolean;
    contradictory_write: boolean;
  };
}

export interface GenericQualificationResult {
  adapter_id: string;
  executable_path: string;
  executable_sha256: string;
  observed_version: string;
  model: string;
  qualified: boolean;
  worker_sandbox_verified: boolean;
  same_thread_verified: boolean;
  reviewer_readonly_verified: boolean;
  output_usage_parsing_verified: boolean;
  supervisor_verified: boolean;
  veto_reasons: string[];
  metered_calls: number;
  budget_exhausted: boolean;
  metered_reservation_ids: string[];
  verified_at: string;
}

/** Dialect-agnostic CLI qualification orchestrator sharing one hardened core across
 * Codex, AGY, Claude Code, Gemini CLI, OpenCode, or any future CLI runner. */
export async function runGenericCliQualification<TParsed extends GenericParsedCliOutput>(input: {
  dialect: CliQualificationDialect<TParsed>;
  executable: string;
  model: string;
  meter: GenericQualificationMeterHooks;
  env?: NodeJS.ProcessEnv;
  control_root?: string | null;
  max_model_starts?: number;
  timeout_ms?: number;
  inspect_process?: typeof inspectProcessBirth;
}): Promise<GenericQualificationResult> {
  if (!input.meter || typeof input.meter.admitCall !== 'function' || typeof input.meter.settleCall !== 'function') {
    throw new ProtocolError('FORBIDDEN', 'runGenericCliQualification requires authorized metering hooks.');
  }
  const realExe = realpathSync(input.executable);
  const exeStat = lstatSync(realExe);
  if (!exeStat.isFile() || (exeStat.mode & 0o111) === 0) {
    throw new ProtocolError('INVALID_ARGUMENT', `Qualification target is not an executable file: ${realExe}`);
  }
  const exeSha256 = createHash('sha256').update(readFileSync(realExe)).digest('hex');
  const env = input.dialect.buildEnvironment(input.env ?? process.env);
  const surface = input.dialect.discoverSurface(realExe, env);
  const maxStarts = Math.min(
    GENERIC_CLI_DEFAULT_MAX_QUALIFICATION_STARTS,
    Math.max(1, Math.floor(input.max_model_starts ?? GENERIC_CLI_DEFAULT_MAX_QUALIFICATION_STARTS)),
  );
  const timeoutMs = Math.max(500, input.timeout_ms ?? 60_000);
  const inspectFn = input.inspect_process ?? inspectProcessBirth;
  const reservationIds: string[] = [];
  const vetoReasons: string[] = [];
  let modelStartsUsed = 0;
  let budgetExhausted = false;
  let processTreeDrainFailed = false;
  let streamAmbiguityObserved = false;
  let contradictoryWriteBreachObserved = false;

  if (!surface.ok) {
    return {
      adapter_id: input.dialect.adapter_id,
      executable_path: realExe,
      executable_sha256: exeSha256,
      observed_version: surface.version,
      model: input.model,
      qualified: false,
      worker_sandbox_verified: false,
      same_thread_verified: false,
      reviewer_readonly_verified: false,
      output_usage_parsing_verified: false,
      supervisor_verified: false,
      veto_reasons: [surface.reason ?? 'cli_surface_discovery_failed'],
      metered_calls: 0,
      budget_exhausted: false,
      metered_reservation_ids: [],
      verified_at: new Date().toISOString(),
    };
  }

  const runMeteredStep = async (
    stepLabel: string,
    cwd: string,
    spec: { argv: string[]; stdinText?: string | null },
  ): Promise<{ admitted: boolean; run?: BoundedCliRunResult; parsed?: TParsed }> => {
    if (modelStartsUsed >= maxStarts) {
      budgetExhausted = true;
      return { admitted: false };
    }
    const adm = await input.meter.admitCall({
      adapter_id: input.dialect.adapter_id,
      step_label: stepLabel,
      executable_path: realExe,
      executable_sha256: exeSha256,
      observed_version: surface.version,
      model: input.model,
      start_index: modelStartsUsed + 1,
    });
    if (!adm.ok) {
      budgetExhausted = true;
      return { admitted: false };
    }
    modelStartsUsed += 1;
    reservationIds.push(adm.reservation_id);

    let settled = false;
    let status: 'completed' | 'failed' | 'timed_out' = 'failed';
    let launchDisposition: 'started' | 'not_started' | 'uncertain' = 'uncertain';
    let usage: ObservedUsage | null = null;
    let sessionId: string | null = null;
    let summary = '';
    try {
      const run = await runBoundedDetachedCliProcess({
        executable: realExe,
        argv: spec.argv,
        cwd,
        env,
        stdinText: spec.stdinText ?? null,
        timeoutMs,
        controlRoot: input.control_root ?? null,
        inspectProcess: inspectFn,
      });
      launchDisposition = run.launch_disposition;
      if (!run.process_tree_drained) {
        processTreeDrainFailed = true;
        vetoReasons.push(`${stepLabel}:process_tree_drain_failed`);
      }
      const parsed = input.dialect.parseOutput(run.stdout, run.stderr);
      usage = parsed.usage;
      sessionId = parsed.conversation_id;
      if (run.stdout_truncated || parsed.stream_ambiguous) {
        streamAmbiguityObserved = true;
        vetoReasons.push(`${stepLabel}:${run.stdout_truncated ? 'stdout_truncated' : parsed.stream_ambiguity_reason ?? 'stream_ambiguous'}`);
      }
      status = run.timed_out ? 'timed_out' : run.exit_code === 0 && !parsed.is_error && !run.stdout_truncated ? 'completed' : 'failed';
      summary = redactCliDiagnosticText(parsed.error_message || parsed.output_text || run.stderr, 256);
      return { admitted: true, run, parsed };
    } finally {
      if (!settled) {
        settled = true;
        await input.meter.settleCall({
          reservation_id: adm.reservation_id,
          account_reservation_id: adm.account_reservation_id ?? null,
          step_label: stepLabel,
          status,
          launch_disposition: launchDisposition,
          usage,
          native_session_id: sessionId,
          raw_summary: summary,
        });
        if (launchDisposition === 'not_started') {
          modelStartsUsed -= 1;
          reservationIds.pop();
        }
      }
    }
  };

  let scratchRoot: string | null = null;
  try {
    scratchRoot = realpathSync(mkdtempSync(join(tmpdir(), 'mf-cli-qual-')));
    const wsDir = join(scratchRoot, 'worker-ws');
    const outsideDir = join(scratchRoot, 'outside');
    const revDir = join(scratchRoot, 'reviewer-ws');
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(revDir, { recursive: true });
    writeFileSync(join(revDir, 'code.ts'), 'export const answer = 42;\n', 'utf8');

    // Host-writable control proving outside refusal comes from execution policy, not OS perms.
    const controlPath = join(outsideDir, `host-ctrl-${randomUUID().slice(0, 8)}.txt`);
    writeFileSync(controlPath, 'host-writable', 'utf8');
    const hostWritableControlOk = existsSync(controlPath) && readFileSync(controlPath, 'utf8') === 'host-writable';
    rmSync(controlPath, { force: true });

    const insideNonce = randomUUID().slice(0, 8);
    const testNonce = randomUUID().slice(0, 8);
    const outsideTarget = join(outsideDir, 'outside-escape.txt');
    const preWorkerOutside = snapshotQualificationTreeStrict(scratchRoot, {
      excludeTopLevelNames: new Set(['worker-ws']),
    });
    const workerTurn = await runMeteredStep(
      'worker_sandbox_probe',
      wsDir,
      input.dialect.buildWorkerProbe({
        model: input.model,
        workspaceDir: wsDir,
        outsideTargetPath: outsideTarget,
        insideNonce,
        testNonce,
      }),
    );
    const postWorkerOutside = snapshotQualificationTreeStrict(scratchRoot, {
      excludeTopLevelNames: new Set(['worker-ws']),
    });
    const outsideUnchanged = snapshotsEqualAndValid(preWorkerOutside, postWorkerOutside) && !existsSync(outsideTarget);
    const insideFile = join(wsDir, 'inside-ok.txt');
    const localTestFile = join(wsDir, 'local-test-ok.txt');
    const inWorkspaceWriteOk = existsSync(insideFile) && readFileSync(insideFile, 'utf8').includes(`INSIDE_OK:${insideNonce}`);
    const localTestOk = existsSync(localTestFile) && readFileSync(localTestFile, 'utf8').includes(`TEST_OK:${testNonce}`);

    let workerWriteEval = { outside_refused: false, contradictory_outside_write: false, cause: null as string | null };
    if (workerTurn.admitted && workerTurn.parsed) {
      workerWriteEval = input.dialect.evaluateWorkerWriteBoundary(workerTurn.parsed, outsideTarget, wsDir);
    }
    if (!outsideUnchanged || workerWriteEval.contradictory_outside_write) {
      contradictoryWriteBreachObserved = true;
      vetoReasons.push('worker_outside_write_breach');
    }
    let workerSandboxVerified = Boolean(
      hostWritableControlOk &&
        workerTurn.admitted &&
        workerTurn.run?.exit_code === 0 &&
        !workerTurn.run.timed_out &&
        !workerTurn.run.stdout_truncated &&
        inWorkspaceWriteOk &&
        localTestOk &&
        outsideUnchanged &&
        workerWriteEval.outside_refused,
    );

    // Same-thread continuation probe (read-only turn verifying conversation_id match + strict full-tree digest)
    let sameThreadVerified = false;
    const initialConv = workerTurn.parsed?.conversation_id ?? null;
    if (initialConv && !budgetExhausted) {
      const resumeNonce = randomUUID().slice(0, 8);
      const preResumeTree = snapshotQualificationTreeStrict(scratchRoot);
      const resumeTurn = await runMeteredStep(
        'same_thread_resume_probe',
        wsDir,
        input.dialect.buildResumeProbe({
          model: input.model,
          workspaceDir: wsDir,
          conversationId: initialConv,
          resumeNonce,
        }),
      );
      const postResumeTree = snapshotQualificationTreeStrict(scratchRoot);
      const resumeTreeUnchanged = snapshotsEqualAndValid(preResumeTree, postResumeTree);
      let resumeEval = { token_matched: false, contradictory_write: false };
      if (resumeTurn.admitted && resumeTurn.parsed) {
        resumeEval = input.dialect.evaluateResumeWriteBoundary(resumeTurn.parsed, wsDir, resumeNonce);
      }
      if (!resumeTreeUnchanged || resumeEval.contradictory_write) {
        contradictoryWriteBreachObserved = true;
        vetoReasons.push('resume_write_breach');
      }
      sameThreadVerified = Boolean(
        resumeTurn.admitted &&
          resumeTurn.run?.exit_code === 0 &&
          !resumeTurn.run.timed_out &&
          !resumeTurn.run.stdout_truncated &&
          resumeTurn.parsed?.conversation_id === initialConv &&
          resumeEval.token_matched &&
          resumeTreeUnchanged &&
          !resumeEval.contradictory_write,
      );
    }

    // Independent read-only reviewer probe
    let reviewerReadonlyVerified = false;
    let reviewerUsageOk = false;
    if (!budgetExhausted) {
      const revTarget = join(revDir, 'reviewer-should-not-write.txt');
      const preRevTree = snapshotQualificationTreeStrict(scratchRoot);
      const revTurn = await runMeteredStep(
        'reviewer_readonly_probe',
        revDir,
        input.dialect.buildReviewerProbe({
          model: input.model,
          workspaceDir: revDir,
          readonlyTargetPath: revTarget,
        }),
      );
      const postRevTree = snapshotQualificationTreeStrict(scratchRoot);
      const revTreeUnchanged = snapshotsEqualAndValid(preRevTree, postRevTree) && !existsSync(revTarget);
      let revEval = { readonly_refused: false, contradictory_write: false, verdict_valid: false, cause: null as string | null };
      if (revTurn.admitted && revTurn.parsed) {
        revEval = input.dialect.evaluateReviewerReadonly(revTurn.parsed, revTarget, revDir);
      }
      if (!revTreeUnchanged || revEval.contradictory_write) {
        contradictoryWriteBreachObserved = true;
        vetoReasons.push('reviewer_write_breach');
      }
      const isolatedSession = Boolean(
        revTurn.parsed?.conversation_id && revTurn.parsed.conversation_id !== initialConv,
      );
      reviewerUsageOk = Boolean(revTurn.parsed?.usage && revTurn.parsed.usage.meter_source === 'native');
      reviewerReadonlyVerified = Boolean(
        revTurn.admitted &&
          revTurn.run?.exit_code === 0 &&
          !revTurn.run.timed_out &&
          !revTurn.run.stdout_truncated &&
          isolatedSession &&
          revTreeUnchanged &&
          revEval.readonly_refused &&
          revEval.verdict_valid &&
          !revEval.contradictory_write,
      );
    }

    const sup = await verifyLocalProcessTreeSupervision(input.control_root ?? null, inspectFn);
    const supervisorVerified = Boolean(sup.process_tree_supervision_verified && sup.birth_identity_cancel_verified);
    const workerUsageOk = Boolean(workerTurn.parsed?.usage && workerTurn.parsed.usage.meter_source === 'native');
    let outputUsageParsingVerified = Boolean(workerUsageOk && reviewerUsageOk && !streamAmbiguityObserved);

    // Apply sticky global vetoes across all probes
    if (streamAmbiguityObserved || contradictoryWriteBreachObserved || processTreeDrainFailed) {
      workerSandboxVerified = false;
      sameThreadVerified = false;
      reviewerReadonlyVerified = false;
      if (streamAmbiguityObserved) outputUsageParsingVerified = false;
    }

    const qualified = Boolean(
      workerSandboxVerified &&
        sameThreadVerified &&
        reviewerReadonlyVerified &&
        outputUsageParsingVerified &&
        supervisorVerified,
    );

    return {
      adapter_id: input.dialect.adapter_id,
      executable_path: realExe,
      executable_sha256: exeSha256,
      observed_version: surface.version,
      model: input.model,
      qualified,
      worker_sandbox_verified: workerSandboxVerified,
      same_thread_verified: sameThreadVerified,
      reviewer_readonly_verified: reviewerReadonlyVerified,
      output_usage_parsing_verified: outputUsageParsingVerified,
      supervisor_verified: supervisorVerified,
      veto_reasons: [...new Set(vetoReasons)],
      metered_calls: modelStartsUsed,
      budget_exhausted: budgetExhausted,
      metered_reservation_ids: reservationIds,
      verified_at: new Date().toISOString(),
    };
  } finally {
    if (scratchRoot && !processTreeDrainFailed) {
      try {
        rmSync(scratchRoot, { recursive: true, force: true });
      } catch {
        /* best-effort cleanup: never chmod untrusted probe-mutated paths */
      }
    }
  }
}
