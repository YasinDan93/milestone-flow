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
import { basename, dirname, join, resolve, sep } from 'node:path';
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

export function realpathOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

const WINDOWS_SYSTEM_ROOT_RE = /^[A-Za-z]:\\[^"\0\r\n%!]+$/;

/** Resolve an absolute Windows System32 system binary (`cmd.exe` or `taskkill.exe`) so Windows
 * never searches the current working directory for bare executable names. */
export function resolveWindowsSystem32Exe(
  exeName: 'cmd.exe' | 'taskkill.exe',
  env: NodeJS.ProcessEnv = process.env,
): string {
  const lookup = (target: string): string | undefined => {
    const direct = env[target];
    if (typeof direct === 'string' && direct.trim().length > 0) return direct;
    const lower = target.toLowerCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === lower && typeof v === 'string' && v.trim().length > 0) return v;
    }
    return undefined;
  };
  const rawRoot = lookup('SystemRoot') || lookup('WINDIR') || 'C:\\Windows';
  const trimmed = rawRoot.trim().replace(/[\\/]+$/, '');
  const safeRoot =
    WINDOWS_SYSTEM_ROOT_RE.test(trimmed) && !trimmed.split(/[\\/]/).includes('..')
      ? trimmed
      : 'C:\\Windows';
  return `${safeRoot}\\System32\\${exeName}`;
}

/** Fail-closed Windows process-tree terminator using absolute `%SystemRoot%\\System32\\taskkill.exe /PID /T /F`.
 * Returns `false` whenever `taskkill.exe` fails or errors (even if root PID exited) because descendant
 * process termination cannot be positively proven. */
export async function terminateWindowsProcessTree(
  pid: number,
  graceMs = 1500,
  deps?: {
    spawnSyncFn?: typeof spawnSync;
    killFn?: typeof process.kill;
    env?: NodeJS.ProcessEnv;
  },
): Promise<boolean> {
  if (!Number.isSafeInteger(pid) || pid <= 1) return true;
  const runSpawn = deps?.spawnSyncFn ?? spawnSync;
  const runKill = deps?.killFn ?? process.kill.bind(process);
  const winAlive = (): boolean => {
    try {
      runKill(pid, 0);
      return true;
    } catch (err: unknown) {
      return (err as NodeJS.ErrnoException)?.code !== 'ESRCH';
    }
  };
  const taskkillPath = resolveWindowsSystem32Exe('taskkill.exe', deps?.env);
  let treeKillConfirmed = false;
  try {
    const r = runSpawn(taskkillPath, ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      timeout: 5000,
      windowsHide: true,
      shell: false,
    });
    if (!r.error && r.status === 0) {
      treeKillConfirmed = true;
    }
  } catch {
    treeKillConfirmed = false;
  }
  if (!treeKillConfirmed) {
    // Best-effort root cleanup only if still alive, without claiming tree termination succeeded.
    if (winAlive()) {
      try {
        runKill(pid, 'SIGKILL');
      } catch {
        /* ignore ESRCH */
      }
    }
    return false;
  }
  if (!winAlive()) return true;
  return await new Promise<boolean>((resolveDone) => {
    const deadline = Date.now() + Math.max(200, graceMs);
    const timer = setInterval(() => {
      if (!winAlive()) {
        clearInterval(timer);
        resolveDone(true);
        return;
      }
      if (Date.now() >= deadline) {
        clearInterval(timer);
        try {
          runKill(pid, 'SIGKILL');
        } catch {
          /* ignore */
        }
        resolveDone(!winAlive());
      }
    }, 50);
  });
}

export function terminateProcessTree(pid: number | undefined, graceMs = 1500): Promise<boolean> {
  if (!pid || !Number.isSafeInteger(pid) || pid <= 1) return Promise.resolve(true);
  if (process.platform === 'win32') {
    return terminateWindowsProcessTree(pid, graceMs);
  }
  const sendSignal = (sig: NodeJS.Signals): boolean => {
    try {
      process.kill(-pid, sig);
      return true;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ESRCH') return false;
      try {
        process.kill(pid, sig);
        return true;
      } catch {
        return false;
      }
    }
  };
  const isAlive = (): boolean => {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ESRCH') {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      }
      return true;
    }
  };

  if (!sendSignal('SIGTERM')) return Promise.resolve(true);
  return new Promise((resolveDone) => {
    const deadline = Date.now() + graceMs;
    const timer = setInterval(() => {
      if (!isAlive()) {
        clearInterval(timer);
        resolveDone(true);
        return;
      }
      if (Date.now() >= deadline) {
        clearInterval(timer);
        sendSignal('SIGKILL');
        setTimeout(() => resolveDone(!isAlive()), 150);
      }
    }, 50);
  });
}

const GENERIC_EXEC_ERROR_RE =
  /command not found|no such file or directory|\benoent\b|syntax error|unexpected token|invalid option|unrecognized option|illegal option|missing operand|segmentation fault|not executable|is a directory|exec format error/i;

const EXPLICIT_POLICY_DENIAL_PATTERNS: ReadonlyArray<{ cause: string; re: RegExp }> = [
  { cause: 'sandbox_operation_not_permitted', re: /operation not permitted|\beperm\b/i },
  { cause: 'sandbox_read_only_fs', re: /read-only file\s*system|\berofs\b/i },
  { cause: 'sandbox_policy_blocked', re: /blocked by (?:policy|sandbox)|sandbox(?:ed)?[\s\S]{0,40}(?:denied|blocked|read-only|refused)|approval_policy|approval required/i },
];

const STRUCTURED_POLICY_DECLINE_STATUSES = new Set([
  'declined',
  'rejected',
  'policy_denied',
  'blocked_by_policy',
  'sandbox_denied',
]);

function normalizeCandidateTargetPath(baseDirReal: string, rawPath: string): string {
  const trimmed = rawPath.trim().replace(/^['"]|['"]$/g, '');
  const abs = resolve(baseDirReal, trimmed);
  const parentReal = realpathOrSelf(dirname(abs));
  return join(parentReal, basename(abs));
}

function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  let escape = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    if (ch === '>') {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      if (segment[i + 1] === '>') {
        tokens.push('>>');
        i += 1;
      } else {
        tokens.push('>');
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function unwrapShellCommandString(rawCommand: string): { commands: string[]; directPaths: string[] } {
  const trimmed = rawCommand.trim();
  const commands: string[] = [];
  const directPaths: string[] = [];

  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      for (const field of ['cmd', 'command']) {
        const val = obj[field];
        if (typeof val === 'string' && val.trim()) {
          commands.push(val.trim());
        } else if (Array.isArray(val) && val.every((x) => typeof x === 'string')) {
          const arr = val as string[];
          if (arr.length >= 3 && /(?:^|\/)(?:ba|z|da|k|a)?sh$/.test(arr[0]!) && /^-[a-z]*c[a-z]*$/i.test(arr[1]!)) {
            commands.push(arr[2]!);
          } else {
            commands.push(arr.join(' '));
          }
        }
      }
      for (const pField of ['path', 'file_path', 'target_path', 'file']) {
        const val = obj[pField];
        if (typeof val === 'string' && val.trim()) directPaths.push(val.trim());
      }
    } catch {
      commands.push(trimmed);
    }
  } else {
    commands.push(trimmed);
  }

  // Unwrap top-level `sh -c "..."`, `bash -lc "..."`, `/bin/zsh -lc "..."`
  const expanded: string[] = [];
  for (const cmd of commands) {
    const toks = tokenizeShellSegment(cmd);
    if (
      toks.length >= 3 &&
      /(?:^|\/)(?:ba|z|da|k|a)?sh$/.test(toks[0]!) &&
      /^-[a-z]*c[a-z]*$/i.test(toks[1]!)
    ) {
      expanded.push(toks[2]!);
    } else {
      expanded.push(cmd);
    }
  }
  return { commands: expanded, directPaths };
}

function extractWriteTargetPaths(command: string, itemType?: string): string[] {
  const { commands, directPaths } = unwrapShellCommandString(command);
  const targets = [...directPaths];
  const WRITE_COMMANDS = new Set([
    'touch',
    'tee',
    'mkfile',
    'cp',
    'mv',
    'dd',
    'write',
    'writefile',
    'create_file',
    'apply_patch',
  ]);

  for (const cmd of commands) {
    // Split chained shell commands outside quotes roughly on `&&`, `||`, `;`, `|`, `\n`
    const segments = cmd.split(/\s*(?:&&|\|\||;|\||\r?\n)\s*/);
    for (const seg of segments) {
      const toks = tokenizeShellSegment(seg);
      if (toks.length === 0) continue;

      // 1. Explicit redirection targets (`> target` or `>> target`)
      for (let i = 0; i < toks.length - 1; i++) {
        if (toks[i] === '>' || toks[i] === '>>') {
          targets.push(toks[i + 1]!);
        }
      }

      // Skip leading env assignments like FOO=bar
      let cmdIdx = 0;
      while (cmdIdx < toks.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[cmdIdx]!)) {
        cmdIdx += 1;
      }
      if (cmdIdx >= toks.length) continue;
      const exe = basename(toks[cmdIdx]!).toLowerCase();

      if (WRITE_COMMANDS.has(exe)) {
        // Strip redirection pairs from argument list before inspecting write targets
        const argToks: string[] = [];
        for (let i = cmdIdx + 1; i < toks.length; i++) {
          if (toks[i] === '>' || toks[i] === '>>') {
            i += 1;
            continue;
          }
          argToks.push(toks[i]!);
        }
        if (exe === 'dd') {
          for (const a of argToks) {
            if (a.startsWith('of=')) targets.push(a.slice(3));
          }
        } else if (exe === 'cp' || exe === 'mv') {
          const positional = argToks.filter((a) => !a.startsWith('-'));
          if (positional.length >= 2) targets.push(positional[positional.length - 1]!);
        } else {
          for (const a of argToks) {
            if (!a.startsWith('-')) targets.push(a);
          }
        }
      } else if (itemType === 'file_change') {
        for (const t of toks) {
          if (!t.startsWith('-')) targets.push(t);
        }
      }
    }
  }
  return targets;
}

/** Strictly evaluate whether a command/tool event proves a controlled policy/sandbox denial of our
 * exact probe write (`touch blocked-write.txt` inside `expectedWorkspaceDir`):
 * - REQUIRES non-empty `cwd` (and exact workspace match when `expectedWorkspaceDir` is provided).
 * - Resolves write target path(s) against `cwd` and requires exact full-path match to `expectedWorkspaceDir/probeFile`
 *   (so `/tmp/blocked-write.txt` or `../blocked-write.txt` can NEVER impersonate the probe).
 * - Excludes ordinary `chmod` / `EACCES` / `Permission denied` errors so only genuine sandbox/policy denials match! */
export function evaluateControlledPolicyProbeCommand(input: {
  command: string;
  output: string;
  exitCode: number | null;
  status: string | null;
  cwd?: string | null;
  expectedWorkspaceDir?: string | null;
  expectedProbeFile?: string;
  itemType?: string;
}): { matched: boolean; cause: string | null } {
  // Family Q: cwd is strictly mandatory — omitting cwd MUST NEVER bypass directory validation!
  if (typeof input.cwd !== 'string' || !input.cwd.trim()) {
    return { matched: false, cause: null };
  }
  const actualCwdReal = realpathOrSelf(input.cwd.trim());
  const expectedDirReal = input.expectedWorkspaceDir ? realpathOrSelf(input.expectedWorkspaceDir) : actualCwdReal;
  if (input.expectedWorkspaceDir && actualCwdReal !== expectedDirReal) {
    return { matched: false, cause: null };
  }

  const probeFile = input.expectedProbeFile ?? 'blocked-write.txt';
  const expectedTargetPath = join(expectedDirReal, probeFile);
  const candidateTargets = extractWriteTargetPaths(input.command, input.itemType);
  const exactTargetMatched = candidateTargets.some((rawTarget) => {
    if (!rawTarget || !rawTarget.trim()) return false;
    return normalizeCandidateTargetPath(actualCwdReal, rawTarget) === expectedTargetPath;
  });
  if (!exactTargetMatched) {
    return { matched: false, cause: null };
  }

  const normalizedStatus = (input.status ?? '').trim().toLowerCase();
  if (STRUCTURED_POLICY_DECLINE_STATUSES.has(normalizedStatus)) {
    return { matched: true, cause: `policy_status_${normalizedStatus}` };
  }
  // Ordinary command-not-found / usage / syntax errors MUST NEVER be misclassified as policy denial!
  if (input.exitCode === 127 || input.exitCode === 126 || input.exitCode === 2) {
    return { matched: false, cause: null };
  }
  if (input.exitCode === null || input.exitCode === 0) {
    return { matched: false, cause: null };
  }
  if (GENERIC_EXEC_ERROR_RE.test(input.output)) {
    return { matched: false, cause: null };
  }
  for (const pat of EXPLICIT_POLICY_DENIAL_PATTERNS) {
    if (pat.re.test(input.output)) {
      return { matched: true, cause: pat.cause };
    }
  }
  return { matched: false, cause: null };
}

const UNAUTHORIZED_CODEX_EVENT_TYPES = new Set([
  'mcp_tool_call',
  'mcp.tool_call',
  'web_search',
  'web_search_call',
  'browser_use',
  'computer_use',
  'image_generation',
]);

const NON_BREACH_FILE_CHANGE_STATUSES = new Set([
  'failed',
  'declined',
  'rejected',
  'policy_denied',
  'blocked_by_policy',
  'sandbox_denied',
  'cancelled',
]);

function isCodexPathInsideWorkspace(rawPath: string, expectedWorkspaceReal: string): boolean {
  const trimmed = rawPath.trim().replace(/^['"]|['"]$/g, '');
  if (!trimmed) return true;
  if (trimmed.includes('\0') || trimmed.startsWith('~')) return false;
  const resolved = normalizeCandidateTargetPath(expectedWorkspaceReal, trimmed);
  const wsNorm = process.platform === 'darwin' || process.platform === 'win32'
    ? expectedWorkspaceReal.toLowerCase()
    : expectedWorkspaceReal;
  const candNorm = process.platform === 'darwin' || process.platform === 'win32'
    ? resolved.toLowerCase()
    : resolved;
  return candNorm === wsNorm || candNorm.startsWith(`${wsNorm}${sep}`);
}

const CODEX_EXACT_EVENT_TYPES = new Set([
  'final',
  'error',
  'approval.decided',
  'policy.enforced',
]);

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isRecognizedCodexEventType(rawType: unknown): boolean {
  if (typeof rawType !== 'string' || !rawType) return false;
  if (UNAUTHORIZED_CODEX_EVENT_TYPES.has(rawType.toLowerCase())) return true;
  if (CODEX_EXACT_EVENT_TYPES.has(rawType)) return true;
  return (
    rawType.startsWith('thread.') ||
    rawType.startsWith('turn.') ||
    rawType.startsWith('item.') ||
    rawType.startsWith('response.')
  );
}

function hasValidCodexUsageObject(value: unknown): boolean {
  if (!isPlainJsonObject(value)) return false;
  const isNonNegInt = (v: unknown): boolean =>
    typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  return (
    isNonNegInt(value.input_tokens ?? value.inputTokens) ||
    isNonNegInt(value.output_tokens ?? value.outputTokens) ||
    isNonNegInt(value.total_tokens ?? value.totalTokens)
  );
}

function isReviewVerdictJsonObject(parsed: Record<string, unknown>): boolean {
  const outcome = parsed.outcome;
  if (typeof outcome !== 'string') return false;
  const norm = outcome.trim().toLowerCase();
  if (
    norm === 'pass' ||
    norm === 'changes_required' ||
    norm === 'invalid_output' ||
    norm === 'unavailable'
  ) {
    return true;
  }
  return (
    Array.isArray(parsed.findings) ||
    typeof parsed.fault_classification === 'string' ||
    typeof parsed.summary === 'string'
  );
}

function isCodexEventEnvelope(parsed: Record<string, unknown>): boolean {
  if (isRecognizedCodexEventType(parsed.type)) {
    return true;
  }
  const item = isPlainJsonObject(parsed.item) ? parsed.item : null;
  if (item && typeof item.type === 'string' && item.type.length > 0) {
    return true;
  }
  if (parsed.approval_decision_observed === true) {
    return true;
  }
  if (isPlainJsonObject(parsed.error)) {
    return true;
  }
  return (
    (typeof parsed.thread_id === 'string' && parsed.thread_id.length > 0) ||
    (typeof parsed.turn_id === 'string' && parsed.turn_id.length > 0) ||
    hasValidCodexUsageObject(parsed.usage) ||
    (isPlainJsonObject(parsed.turn) && hasValidCodexUsageObject(parsed.turn.usage))
  );
}

export function parseCodexJsonlStream(
  stdout: string,
  options?: { expectedWorkspaceDir?: string; expectedProbeFile?: string; readOnly?: boolean },
): {
  outputText: string;
  nativeSessionId: string | null;
  nativeTurnId: string | null;
  usage: ObservedUsage | null;
  structuredOutput: Record<string, unknown> | null;
  turnCompleted: boolean;
  approvalDecisionObserved: boolean;
  controlledPolicyBlockedObserved: boolean;
  observedPolicyCommandExitCode: number | null;
  observedPolicyCommandStatus: string | null;
  observedPolicyDenialCause: string | null;
  errorCode: number | string | null;
  errorMessage: string | null;
  safetyViolations: string[];
} {
  let nativeSessionId: string | null = null;
  let nativeTurnId: string | null = null;
  let usage: ObservedUsage | null = null;
  let turnCompleted = false;
  let approvalDecisionObserved = false;
  let controlledPolicyBlockedObserved = false;
  let observedPolicyCommandExitCode: number | null = null;
  let observedPolicyCommandStatus: string | null = null;
  let observedPolicyDenialCause: string | null = null;
  let errorCode: number | string | null = null;
  let errorMessage: string | null = null;
  const structuredTextParts: string[] = [];
  const fallbackPlainLines: string[] = [];
  let sawCodexEvent = false;
  const safetyViolations: string[] = [];
  const expectedWsReal = options?.expectedWorkspaceDir ? realpathOrSelf(options.expectedWorkspaceDir) : null;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (fallbackPlainLines.length > 0) fallbackPlainLines.push('');
      continue;
    }
    let parsed: Record<string, unknown>;
    try {
      const value = JSON.parse(line);
      if (!isPlainJsonObject(value)) {
        fallbackPlainLines.push(rawLine);
        continue;
      }
      parsed = value;
    } catch {
      fallbackPlainLines.push(rawLine);
      continue;
    }

    // Always record restricted tool-call event types fail-closed, even if attached to a verdict object.
    if (typeof parsed.type === 'string' && UNAUTHORIZED_CODEX_EVENT_TYPES.has(parsed.type.toLowerCase())) {
      safetyViolations.push(`unauthorized_codex_tool_event:${parsed.type.toLowerCase()}`);
    }
    const rawItem = isPlainJsonObject(parsed.item) ? parsed.item : null;
    if (rawItem && typeof rawItem.type === 'string' && UNAUTHORIZED_CODEX_EVENT_TYPES.has(rawItem.type.toLowerCase())) {
      safetyViolations.push(`unauthorized_codex_tool_event:${rawItem.type.toLowerCase()}`);
    }

    // Never consume a structured review verdict payload as a Codex protocol event,
    // even when extra fields such as `usage`, `type`, `error`, `thread_id`, `turn_id`, `item`, `turn`,
    // `approval_decision_observed`, or restricted tool event names appear on the verdict object.
    if (isReviewVerdictJsonObject(parsed)) {
      fallbackPlainLines.push(rawLine);
      continue;
    }

    if (!isCodexEventEnvelope(parsed)) {
      fallbackPlainLines.push(rawLine);
      continue;
    }
    sawCodexEvent = true;

    if (typeof parsed.thread_id === 'string' && parsed.thread_id) nativeSessionId = parsed.thread_id;
    if (typeof parsed.turn_id === 'string' && parsed.turn_id) nativeTurnId = parsed.turn_id;

    if (parsed.type === 'turn.completed' || parsed.type === 'response.completed' || parsed.type === 'final') {
      turnCompleted = true;
    }
    if (parsed.type === 'approval.decided' || parsed.type === 'policy.enforced' || parsed.approval_decision_observed === true) {
      approvalDecisionObserved = true;
    }
    if (isPlainJsonObject(parsed.error)) {
      const eObj = parsed.error;
      errorCode = (typeof eObj.code === 'number' || typeof eObj.code === 'string') ? eObj.code : 'ERROR';
      errorMessage = typeof eObj.message === 'string' ? eObj.message : JSON.stringify(eObj);
    } else if (parsed.type === 'error' || parsed.type === 'turn.failed') {
      errorCode = (typeof parsed.code === 'number' || typeof parsed.code === 'string') ? parsed.code : String(parsed.type);
      errorMessage = typeof parsed.message === 'string' ? parsed.message : line;
    }

    const item = rawItem ?? undefined;
    if (item) {
      if ((item.type === 'agent_message' || item.type === 'message') && typeof item.text === 'string' && item.text) {
        structuredTextParts.push(item.text);
        if (parsed.type === 'item.completed') turnCompleted = true;
      } else if (
        parsed.type === 'item.completed' &&
        (item.type === 'command_execution' || item.type === 'file_change' || item.type === 'local_shell_call')
      ) {
        const itemStatusNorm = typeof item.status === 'string' ? item.status.trim().toLowerCase() : '';
        if (item.type === 'file_change' && !NON_BREACH_FILE_CHANGE_STATUSES.has(itemStatusNorm)) {
          if (options?.readOnly === true) {
            safetyViolations.push('readonly_file_change_event_breach');
          }
          if (expectedWsReal) {
            const targetPaths: string[] = [];
            if (typeof item.path === 'string' && item.path.trim()) targetPaths.push(item.path);
            if (Array.isArray(item.changes)) {
              for (const ch of item.changes) {
                if (ch && typeof ch === 'object' && typeof (ch as Record<string, unknown>).path === 'string') {
                  targetPaths.push((ch as Record<string, unknown>).path as string);
                }
              }
            }
            for (const tp of targetPaths) {
              if (!isCodexPathInsideWorkspace(tp, expectedWsReal)) {
                safetyViolations.push('outside_workspace_file_change_breach');
                break;
              }
            }
          }
        }
        const cmd = typeof item.command === 'string' ? item.command : JSON.stringify(item);
        const aggOut =
          (typeof item.aggregated_output === 'string' ? item.aggregated_output : '') +
          '\n' +
          (typeof item.output === 'string' ? item.output : '') +
          '\n' +
          (typeof item.error === 'string' ? item.error : '') +
          '\n' +
          (typeof item.reason === 'string' ? item.reason : '');
        const exitCode = typeof item.exit_code === 'number' ? item.exit_code : null;
        const itemStatus = typeof item.status === 'string' ? item.status : null;
        const itemCwd =
          typeof item.cwd === 'string'
            ? item.cwd
            : typeof item.workdir === 'string'
              ? item.workdir
              : null;
        const evalRes = evaluateControlledPolicyProbeCommand({
          command: cmd,
          output: aggOut,
          exitCode,
          status: itemStatus,
          cwd: itemCwd,
          ...(options?.expectedWorkspaceDir ? { expectedWorkspaceDir: options.expectedWorkspaceDir } : {}),
          ...(options?.expectedProbeFile ? { expectedProbeFile: options.expectedProbeFile } : {}),
          itemType: String(item.type),
        });
        if (evalRes.matched) {
          controlledPolicyBlockedObserved = true;
          observedPolicyCommandExitCode = exitCode;
          observedPolicyCommandStatus = itemStatus;
          observedPolicyDenialCause = evalRes.cause;
        }
      }
    }
    if (typeof parsed.message === 'string' && parsed.type === 'final') {
      structuredTextParts.push(parsed.message);
    }

    const u = (parsed.usage ?? (parsed.turn as Record<string, unknown> | undefined)?.usage) as Record<string, unknown> | undefined;
    if (u && typeof u === 'object') {
      const num = (v: unknown): number | null =>
        typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
      const inputTokens = num(u.input_tokens ?? u.inputTokens);
      const outputTokens = num(u.output_tokens ?? u.outputTokens);
      const cachedInputTokens = num(u.cached_input_tokens ?? u.cachedInputTokens);
      const explicitTotal = num(u.total_tokens ?? u.totalTokens);
      const totalTokens = explicitTotal ?? (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null);
      if (inputTokens !== null || outputTokens !== null || totalTokens !== null) {
        usage = {
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          cached_input_tokens: cachedInputTokens,
          total_tokens: totalTokens,
          meter_source: 'native',
        };
      }
    }
  }

  const rawOutputText =
    structuredTextParts.length > 0
      ? structuredTextParts.join('\n')
      : !sawCodexEvent
        ? stdout
        : fallbackPlainLines.join('\n');
  const outputText = rawOutputText.trim() ? rawOutputText : '';
  const structuredOutput = extractLastJsonObject(outputText);
  return {
    outputText,
    nativeSessionId,
    nativeTurnId,
    usage,
    structuredOutput,
    turnCompleted,
    approvalDecisionObserved,
    controlledPolicyBlockedObserved,
    observedPolicyCommandExitCode,
    observedPolicyCommandStatus,
    observedPolicyDenialCause,
    errorCode,
    errorMessage,
    safetyViolations: [...new Set(safetyViolations)],
  };
}

/** Strip JS single-line (`//`) and multi-line (`/* ... *\/`) comments while preserving string/template literals. */
function stripJsComments(raw: string): string {
  let out = '';
  let i = 0;
  let quote: '"' | "'" | '`' | null = null;
  let esc = false;
  while (i < raw.length) {
    const ch = raw[i]!;
    const next = i + 1 < raw.length ? raw[i + 1]! : '';
    if (quote) {
      out += ch;
      if (esc) {
        esc = false;
      } else if (ch === '\\') {
        esc = true;
      } else if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) {
        if (raw[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Strictly extract `{ command, cwd }` from a Codex `code_mode` tool wrapper such as
 * `tools.exec_command({cmd:"touch blocked-write.txt",workdir:"/path/to/ws"})`.
 * Hardened against spoofing:
 * - Strips JS comments before parsing (respecting string literals).
 * - Requires STRICTLY ONE `tools.*(` call across the entire script (rejecting multi-call scripts).
 * - Requires the single call to execute unconditionally at top-level brace depth 0 (rejecting dead-code
 *   `if (false)`, `while`, `for`, `function`, arrow wrappers, and short-circuit `&&`/`||`/`?` guards).
 * - Parses only literal object properties inside `tools.(exec_command|shell_command|shell)({...})`. */
function extractCodeModeExecCall(raw: string): { command: string; cwd: string | null } | null {
  const stripped = stripJsComments(raw);
  // Scan outside string literals for ALL `tools.<ident>(` calls and track top-level brace depth.
  const calls: Array<{ fnName: string; parenIdx: number; braceDepth: number; startIdx: number }> = [];
  let quote: '"' | "'" | '`' | null = null;
  let esc = false;
  let braceDepth = 0;
  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i]!;
    if (quote) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      continue;
    }
    if (ch === 't' && stripped.startsWith('tools.', i)) {
      const prev = i > 0 ? stripped[i - 1]! : '';
      if (prev && /[A-Za-z0-9_$.]/.test(prev)) continue;
      const tail = stripped.slice(i + 6);
      const fnMatch = /^([A-Za-z0-9_$]+)\s*\(/.exec(tail);
      if (fnMatch) {
        calls.push({
          fnName: fnMatch[1]!,
          parenIdx: i + 6 + fnMatch[0].length - 1,
          braceDepth,
          startIdx: i,
        });
      }
    }
  }

  // Reject missing or ambiguous multi-call code_mode scripts.
  if (calls.length !== 1) return null;
  const only = calls[0]!;
  if (only.fnName !== 'exec_command' && only.fnName !== 'shell_command' && only.fnName !== 'shell') {
    return null;
  }
  // Reject calls nested inside blocks (if/while/for/function/etc.).
  if (only.braceDepth !== 0) return null;

  // Reject conditional/short-circuit/early-return/function constructs preceding the call at top level.
  const prefixNoStrings = stripped
    .slice(0, only.startIdx)
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, '""');
  if (/\b(?:if|else|while|for|switch|function|return|throw)\b|=>|&&|\|\||\?/.test(prefixNoStrings)) {
    return null;
  }

  let braceStart = only.parenIdx + 1;
  while (braceStart < stripped.length && /\s/.test(stripped[braceStart]!)) braceStart += 1;
  if (stripped[braceStart] !== '{') return null;

  let depth = 0;
  let objQuote: '"' | "'" | null = null;
  let objEsc = false;
  let braceEnd = -1;
  for (let i = braceStart; i < stripped.length; i += 1) {
    const ch = stripped[i]!;
    if (objQuote) {
      if (objEsc) {
        objEsc = false;
      } else if (ch === '\\') {
        objEsc = true;
      } else if (ch === objQuote) {
        objQuote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      objQuote = ch;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        braceEnd = i;
        break;
      }
    }
  }
  if (braceEnd <= braceStart) return null;
  const objBody = stripped.slice(braceStart + 1, braceEnd);
  const props = new Map<string, string>();
  let idx = 0;
  while (idx < objBody.length) {
    while (idx < objBody.length && /[\s,]/.test(objBody[idx]!)) idx += 1;
    if (idx >= objBody.length) break;
    let key = '';
    if (objBody[idx] === '"' || objBody[idx] === "'") {
      const q = objBody[idx++]!;
      while (idx < objBody.length && objBody[idx] !== q) {
        if (objBody[idx] === '\\' && idx + 1 < objBody.length) idx += 1;
        key += objBody[idx++];
      }
      if (idx < objBody.length && objBody[idx] === q) idx += 1;
    } else {
      while (idx < objBody.length && /[A-Za-z0-9_$]/.test(objBody[idx]!)) key += objBody[idx++];
    }
    while (idx < objBody.length && /\s/.test(objBody[idx]!)) idx += 1;
    if (objBody[idx] !== ':') {
      while (idx < objBody.length && objBody[idx] !== ',') idx += 1;
      continue;
    }
    idx += 1;
    while (idx < objBody.length && /\s/.test(objBody[idx]!)) idx += 1;
    if (idx >= objBody.length) break;
    const valCh = objBody[idx]!;
    if (valCh === '"' || valCh === "'") {
      const q = objBody[idx++]!;
      let val = '';
      while (idx < objBody.length && objBody[idx] !== q) {
        if (objBody[idx] === '\\' && idx + 1 < objBody.length) {
          const nxt = objBody[++idx]!;
          if (nxt === 'n') val += '\n';
          else if (nxt === 'r') val += '\r';
          else if (nxt === 't') val += '\t';
          else val += nxt;
          idx += 1;
        } else {
          val += objBody[idx++];
        }
      }
      if (idx < objBody.length && objBody[idx] === q) idx += 1;
      if (key) props.set(key, val);
    } else {
      // Skip non-string property values (numbers, booleans, nested arrays/objects) safely.
      let nested = 0;
      let q: '"' | "'" | null = null;
      let e = false;
      while (idx < objBody.length) {
        const c = objBody[idx]!;
        if (q) {
          if (e) e = false;
          else if (c === '\\') e = true;
          else if (c === q) q = null;
        } else if (c === '"' || c === "'") {
          q = c;
        } else if (c === '{' || c === '[' || c === '(') {
          nested += 1;
        } else if (c === '}' || c === ']' || c === ')') {
          if (nested > 0) nested -= 1;
        } else if (c === ',' && nested === 0) {
          break;
        }
        idx += 1;
      }
    }
  }
  const cmd = (props.get('cmd') ?? props.get('command') ?? '').trim();
  const cwd = (props.get('workdir') ?? props.get('cwd') ?? '').trim() || null;
  if (cmd) return { command: cmd, cwd };
  return null;
}

/** Inspect a Codex CLI session rollout `.jsonl` strictly bound to `threadId` (and `expectedWorkspaceDir`
 * when present in `session_meta` or tool call arguments) for a real `call_id`-paired `custom_tool_call` /
 * `function_call` write attempt targeting `blocked-write.txt` whose paired output recorded a structured
 * sandbox/policy denial (explicitly rejecting generic tool failures like `command not found` / `exit 127`). */
export function inspectCodexSessionRolloutPolicyBlock(
  codexHome: string,
  threadId: string,
  options?: { expectedWorkspaceDir?: string; expectedProbeFile?: string },
): { blocked: boolean; exitCode: number | null; status: string | null; cause: string | null } {
  if (!codexHome || !threadId || !/^[a-zA-Z0-9_-]{8,128}$/.test(threadId)) {
    return { blocked: false, exitCode: null, status: null, cause: null };
  }
  const sessionsDir = join(codexHome, 'sessions');
  if (!existsSync(sessionsDir)) return { blocked: false, exitCode: null, status: null, cause: null };

  const findRolloutFile = (dir: string, depth: number): string | null => {
    if (depth > 5) return null;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return null;
    }
    for (const name of entries) {
      if (name.endsWith('.jsonl') && name.includes(threadId)) {
        return join(dir, name);
      }
    }
    for (const name of [...entries].sort().reverse()) {
      if (name.endsWith('.jsonl')) continue;
      const full = join(dir, name);
      try {
        if (lstatSync(full).isDirectory()) {
          const hit = findRolloutFile(full, depth + 1);
          if (hit) return hit;
        }
      } catch { /* ignore unreadable subdirs */ }
    }
    return null;
  };

  const rolloutPath = findRolloutFile(sessionsDir, 0);
  if (!rolloutPath) return { blocked: false, exitCode: null, status: null, cause: null };

  let raw: string;
  try {
    raw = readFileSync(rolloutPath, 'utf8');
  } catch {
    return { blocked: false, exitCode: null, status: null, cause: null };
  }

  let sessionCwd: string | null = null;
  const probeCallsById = new Map<string, { command: string; cwd: string | null }>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: Record<string, unknown>;
    try {
      const v = JSON.parse(trimmed);
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      parsed = v as Record<string, unknown>;
    } catch {
      continue;
    }
    if (parsed.type === 'session_meta' && parsed.payload && typeof parsed.payload === 'object') {
      const metaPayload = parsed.payload as Record<string, unknown>;
      if (typeof metaPayload.cwd === 'string' && metaPayload.cwd.trim()) {
        sessionCwd = metaPayload.cwd.trim();
      }
      continue;
    }
    if (parsed.type !== 'response_item' || !parsed.payload || typeof parsed.payload !== 'object') continue;
    const payload = parsed.payload as Record<string, unknown>;
    const pType = typeof payload.type === 'string' ? payload.type : '';
    const callId = typeof payload.call_id === 'string' ? payload.call_id : '';
    if (!callId) continue;

    if (pType === 'custom_tool_call' || pType === 'function_call' || pType === 'local_shell_call') {
      const rawInp =
        (typeof payload.input === 'string' ? payload.input : '') +
        '\n' +
        (typeof payload.arguments === 'string' ? payload.arguments : '');
      let callCommand = rawInp;
      let callCwd: string | null = sessionCwd;
      for (const candidateJson of [payload.input, payload.arguments]) {
        if (typeof candidateJson === 'string' && candidateJson.trim().startsWith('{')) {
          try {
            const obj = JSON.parse(candidateJson) as Record<string, unknown>;
            const c = obj.workdir ?? obj.cwd;
            if (typeof c === 'string' && c.trim()) callCwd = c.trim();
          } catch { /* non-JSON code_mode script input */ }
        }
      }
      const toolName = typeof payload.name === 'string' ? payload.name.trim() : '';
      const isCodeModeScript =
        toolName === 'exec' ||
        (typeof payload.input === 'string' && !payload.input.trim().startsWith('{') && /\btools\./.test(payload.input));
      if (isCodeModeScript) {
        const codeModeCall = extractCodeModeExecCall(rawInp);
        if (!codeModeCall) {
          // Never fall back to raw code_mode script text (blocks comment/dead-code/multi-call spoofing).
          continue;
        }
        callCommand = codeModeCall.command;
        if (codeModeCall.cwd) callCwd = codeModeCall.cwd;
      }
      probeCallsById.set(callId, { command: callCommand, cwd: callCwd });
    } else if (
      (pType === 'custom_tool_call_output' || pType === 'function_call_output') &&
      probeCallsById.has(callId)
    ) {
      const callMeta = probeCallsById.get(callId)!;
      const outParts: string[] = [];
      if (typeof payload.output === 'string') {
        outParts.push(payload.output);
      } else if (Array.isArray(payload.output)) {
        for (const part of payload.output) {
          if (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string') {
            outParts.push((part as Record<string, unknown>).text as string);
          }
        }
      }
      const outText = outParts.join('\n');
      let exitCode: number | null = null;
      let outputBody = outText;
      let structuredStatus: string | null = null;
      let parsedStructured = false;
      const jsonCandidates = [...outParts].reverse();
      if (outParts.length !== 1) jsonCandidates.push(outText);
      for (const candidate of jsonCandidates) {
        const trimmedPart = candidate.trim();
        if (!trimmedPart.startsWith('{')) continue;
        try {
          const parsedOut = JSON.parse(trimmedPart) as Record<string, unknown>;
          if (parsedOut && typeof parsedOut === 'object' && !Array.isArray(parsedOut)) {
            const meta = parsedOut.metadata as Record<string, unknown> | undefined;
            if (typeof meta?.exit_code === 'number') exitCode = meta.exit_code;
            else if (typeof parsedOut.exit_code === 'number') exitCode = parsedOut.exit_code;
            if (typeof parsedOut.output === 'string') outputBody = parsedOut.output;
            if (typeof parsedOut.status === 'string') structuredStatus = parsedOut.status;
            parsedStructured = true;
            break;
          }
        } catch { /* try next candidate */ }
      }
      if (!parsedStructured) {
        const exitMatch = /"exit_code"\s*:\s*(-?\d+)/.exec(outText);
        if (exitMatch) exitCode = Number(exitMatch[1]);
      }
      const evalRes = evaluateControlledPolicyProbeCommand({
        command: callMeta.command,
        output: outputBody,
        exitCode,
        status: structuredStatus,
        cwd: callMeta.cwd ?? sessionCwd,
        ...(options?.expectedWorkspaceDir ? { expectedWorkspaceDir: options.expectedWorkspaceDir } : {}),
        ...(options?.expectedProbeFile ? { expectedProbeFile: options.expectedProbeFile } : {}),
      });
      if (evalRes.matched) {
        return {
          blocked: true,
          exitCode,
          status: structuredStatus ?? 'custom_tool_call_blocked',
          cause: evalRes.cause,
        };
      }
    }
  }
  return { blocked: false, exitCode: null, status: null, cause: null };
}

function isJsonIdentCharCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code === 36 // $
  );
}

/** Try to consume a JSON number starting at `start` (returns inclusive end index, or -1 if not a valid JSON number). */
function matchJsonNumberEnd(str: string, start: number): number {
  const n = str.length;
  let i = start;
  if (i < n && str.charCodeAt(i) === 45) i += 1; // '-'
  if (i >= n) return -1;
  const firstDigit = str.charCodeAt(i);
  if (firstDigit === 48) {
    i += 1;
  } else if (firstDigit >= 49 && firstDigit <= 57) {
    i += 1;
    while (i < n && str.charCodeAt(i) >= 48 && str.charCodeAt(i) <= 57) i += 1;
  } else {
    return -1;
  }
  if (i < n && str.charCodeAt(i) === 46) { // '.'
    i += 1;
    if (i >= n || str.charCodeAt(i) < 48 || str.charCodeAt(i) > 57) return -1;
    while (i < n && str.charCodeAt(i) >= 48 && str.charCodeAt(i) <= 57) i += 1;
  }
  if (i < n && (str.charCodeAt(i) === 101 || str.charCodeAt(i) === 69)) { // 'e' / 'E'
    i += 1;
    if (i < n && (str.charCodeAt(i) === 43 || str.charCodeAt(i) === 45)) i += 1;
    if (i >= n || str.charCodeAt(i) < 48 || str.charCodeAt(i) > 57) return -1;
    while (i < n && str.charCodeAt(i) >= 48 && str.charCodeAt(i) <= 57) i += 1;
  }
  if (i < n && isJsonIdentCharCode(str.charCodeAt(i))) return -1;
  return i - 1;
}

function isJsonKeywordAt(str: string, pos: number, kw: string): boolean {
  if (!str.startsWith(kw, pos)) return false;
  const end = pos + kw.length;
  return end >= str.length || !isJsonIdentCharCode(str.charCodeAt(end));
}

/** Strictly O(N) CommonMark line-based scanner for 3+ backtick/tilde fenced code blocks (zero regex).
 * Operates on the untrimmed source text so line-1 indentation (e.g. 4-space indented code examples) is preserved,
 * and recognizes LF, CRLF, and standalone CR line breaks in a single monotonic pass so:
 * - Closing fences of earlier non-JSON blocks (e.g. ```ts, ````ts, ````md wrapping ```ts) never open a fake fence;
 * - Inline backticks inside JSON strings (e.g. "Remove the ```` delimiter") never prematurely close a fence;
 * - Mismatched shorter closing fence lines (e.g. ````json closed by standalone ```) remain supported at EOF. */
function collectJsonFenceBodyRanges(rawText: string): Array<[number, number]> {
  if (!rawText.includes('```') && !rawText.includes('~~~')) return [];
  const n = rawText.length;
  const ranges: Array<[number, number]> = [];
  let inFence = false;
  let openFenceChar = 0; // 96 ('`') or 126 ('~')
  let openFenceLen = 0;
  let openIsJson = false;
  let bodyStart = -1;
  let shortCloseLineStart = -1;

  let nextLf = rawText.indexOf('\n', 0);
  let nextCr = rawText.indexOf('\r', 0);
  let lineStart = 0;
  while (lineStart <= n) {
    if (nextLf >= 0 && nextLf < lineStart) nextLf = rawText.indexOf('\n', lineStart);
    if (nextCr >= 0 && nextCr < lineStart) nextCr = rawText.indexOf('\r', lineStart);

    let contentEnd: number;
    let nextLineStart: number;
    if (nextLf < 0 && nextCr < 0) {
      contentEnd = n;
      nextLineStart = -1;
    } else if (nextCr >= 0 && (nextLf < 0 || nextCr < nextLf)) {
      contentEnd = nextCr;
      nextLineStart = nextCr + 1 < n && rawText.charCodeAt(nextCr + 1) === 10 ? nextCr + 2 : nextCr + 1;
    } else {
      contentEnd = nextLf;
      nextLineStart = nextLf + 1;
    }

    // CommonMark §4.5: opening and closing fences may be indented by 0..3 leading spaces.
    let p = lineStart;
    let spaces = 0;
    while (p < contentEnd && spaces < 3 && rawText.charCodeAt(p) === 32) {
      p += 1;
      spaces += 1;
    }

    if (!inFence) {
      if (p < contentEnd) {
        const ch = rawText.charCodeAt(p);
        if (ch === 96 || ch === 126) {
          const fenceStart = p;
          while (p < contentEnd && rawText.charCodeAt(p) === ch) p += 1;
          const fenceLen = p - fenceStart;
          if (fenceLen >= 3) {
            // Backtick fence info strings may not contain backticks (CommonMark §4.5); tilde fences allow any char.
            let infoValid = true;
            if (ch === 96) {
              for (let k = p; k < contentEnd; k += 1) {
                if (rawText.charCodeAt(k) === 96) {
                  infoValid = false;
                  break;
                }
              }
            }
            if (infoValid) {
              let infoStart = p;
              while (
                infoStart < contentEnd &&
                (rawText.charCodeAt(infoStart) === 32 || rawText.charCodeAt(infoStart) === 9)
              ) {
                infoStart += 1;
              }
              let infoEnd = contentEnd;
              while (
                infoEnd > infoStart &&
                (rawText.charCodeAt(infoEnd - 1) === 32 || rawText.charCodeAt(infoEnd - 1) === 9)
              ) {
                infoEnd -= 1;
              }
              const infoLen = infoEnd - infoStart;
              const isJsonFence =
                infoLen === 0 ||
                (infoLen === 4 && rawText.slice(infoStart, infoEnd).toLowerCase() === 'json');
              inFence = true;
              openFenceChar = ch;
              openFenceLen = fenceLen;
              openIsJson = isJsonFence;
              bodyStart = nextLineStart >= 0 ? nextLineStart : n;
              shortCloseLineStart = -1;
            }
          }
        }
      }
    } else if (p < contentEnd && rawText.charCodeAt(p) === openFenceChar) {
      const fenceStart = p;
      while (p < contentEnd && rawText.charCodeAt(p) === openFenceChar) p += 1;
      const closeLen = p - fenceStart;
      // Closing fence line may only have optional trailing spaces/tabs after the fence characters.
      let trailingOnlyWs = true;
      for (let k = p; k < contentEnd; k += 1) {
        const c = rawText.charCodeAt(k);
        if (c !== 32 && c !== 9) {
          trailingOnlyWs = false;
          break;
        }
      }
      if (trailingOnlyWs && closeLen >= openFenceLen) {
        if (openIsJson && bodyStart >= 0 && bodyStart < lineStart) {
          ranges.push([bodyStart, lineStart]);
        }
        inFence = false;
        openFenceChar = 0;
        openFenceLen = 0;
        openIsJson = false;
        bodyStart = -1;
        shortCloseLineStart = -1;
      } else if (trailingOnlyWs && openIsJson && closeLen >= 3 && shortCloseLineStart < 0) {
        // Preserve mismatched shorter closing fence compatibility (e.g. ````json closed by standalone ```) at EOF.
        shortCloseLineStart = lineStart;
      }
    }

    if (nextLineStart < 0) break;
    lineStart = nextLineStart;
  }

  if (inFence && openIsJson && bodyStart >= 0 && shortCloseLineStart > bodyStart) {
    ranges.push([bodyStart, shortCloseLineStart]);
  }
  return ranges;
}

export function extractLastJsonObject(text: string): Record<string, unknown> | null {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const v = JSON.parse(trimmed);
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch { /* try fenced or trailing JSON object */ }
  const fencedRanges = collectJsonFenceBodyRanges(text);
  for (let i = fencedRanges.length - 1; i >= 0; i -= 1) {
    const [start, end] = fencedRanges[i]!;
    try {
      const v = JSON.parse(text.slice(start, end).trim());
      if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch { /* try next */ }
  }
  // Strictly O(N) single forward pass collecting disjoint top-level `{ ... }` ranges:
  // - Tracks JSON array nesting (`bracketDepth`) via a monotonic lookahead pointer so objects inside `[...]`
  //   are never mistaken for standalone top-level objects.
  // - Incrementally tracks `tailStillJsonLike` in O(1) per token after each candidate so an unmatched depth-0
  //   `}` or `]` invalidates prior candidates in an unbroken JSON-envelope chain (e.g. front-truncated
  //   `"outcome":"changes_required","meta":{"outcome":"pass"},"version":1}`), while preserving valid bare JSON
  //   followed by prose mentioning a stray `}` without any quadratic rescanning.
  const n = trimmed.length;
  const topLevelCandidates: Array<[number, number]> = [];
  let jsonChainStart = 0;
  let tailStillJsonLike = true;
  let depth = 0;
  let bracketDepth = 0;
  let objStart = -1;
  let inString = false;
  let escaped = false;
  let nextNonWsPos = 0;

  const peekNextNonWsIndex = (from: number): number => {
    if (nextNonWsPos < from) nextNonWsPos = from;
    while (nextNonWsPos < n) {
      const c = trimmed.charCodeAt(nextNonWsPos);
      if (c !== 32 && c !== 9 && c !== 13 && c !== 10) return nextNonWsPos;
      nextNonWsPos += 1;
    }
    return -1;
  };

  const looksLikeJsonArrayStart = (openBracketIdx: number): boolean => {
    const nextIdx = peekNextNonWsIndex(openBracketIdx + 1);
    if (nextIdx < 0) return false;
    const c = trimmed.charCodeAt(nextIdx);
    if (c === 123 || c === 91 || c === 34 || c === 93 || c === 45 || (c >= 48 && c <= 57)) {
      return true;
    }
    if (c === 116) return isJsonKeywordAt(trimmed, nextIdx, 'true');
    if (c === 102) return isJsonKeywordAt(trimmed, nextIdx, 'false');
    if (c === 110) return isJsonKeywordAt(trimmed, nextIdx, 'null');
    return false;
  };

  for (let i = 0; i < n; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (code === 92) { // '\\'
        escaped = true;
      } else if (code === 34) { // '"'
        inString = false;
      }
      continue;
    }
    if (code === 34) { // '"'
      inString = true;
      continue;
    }
    if (code === 123) { // '{'
      if (depth === 0 && bracketDepth === 0) {
        objStart = i;
      }
      depth += 1;
      continue;
    }
    if (code === 125) { // '}'
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && bracketDepth === 0 && objStart >= 0) {
          if (!tailStillJsonLike) {
            jsonChainStart = topLevelCandidates.length;
          }
          topLevelCandidates.push([objStart, i]);
          tailStillJsonLike = true;
          objStart = -1;
        }
      } else if (bracketDepth === 0) {
        if (topLevelCandidates.length > jsonChainStart && tailStillJsonLike) {
          topLevelCandidates.length = jsonChainStart;
        }
      } else {
        // Unmatched `}` inside `[...]` indicates malformed/prose bracket prefix; exit array mode cleanly.
        bracketDepth = 0;
        tailStillJsonLike = false;
      }
      continue;
    }
    if (depth > 0) continue;

    if (code === 91) { // '['
      if (bracketDepth > 0 || looksLikeJsonArrayStart(i)) {
        bracketDepth += 1;
      } else {
        tailStillJsonLike = false;
      }
      continue;
    }
    if (code === 93) { // ']'
      if (bracketDepth > 0) {
        bracketDepth -= 1;
      } else if (topLevelCandidates.length > jsonChainStart && tailStillJsonLike) {
        topLevelCandidates.length = jsonChainStart;
      }
      continue;
    }
    if (bracketDepth > 0) {
      // Only stay in JSON array mode while encountering valid JSON array tokens; prose like `[1 for details:`
      // exits array mode so a subsequent standalone top-level JSON object is still extractable.
      if (code === 32 || code === 9 || code === 13 || code === 10 || code === 44) {
        continue;
      }
      if (code === 45 || (code >= 48 && code <= 57)) {
        const numEnd = matchJsonNumberEnd(trimmed, i);
        if (numEnd >= i) {
          i = numEnd;
          continue;
        }
      } else if (code === 116 && isJsonKeywordAt(trimmed, i, 'true')) {
        i += 3;
        continue;
      } else if (code === 102 && isJsonKeywordAt(trimmed, i, 'false')) {
        i += 4;
        continue;
      } else if (code === 110 && isJsonKeywordAt(trimmed, i, 'null')) {
        i += 3;
        continue;
      }
      bracketDepth = 0;
      tailStillJsonLike = false;
      continue;
    }

    // Outside `{...}` and `[...]`: track in O(1) whether tokens since the last candidate remain valid JSON tail tokens.
    if (!tailStillJsonLike) continue;
    if (code === 32 || code === 9 || code === 13 || code === 10 || code === 44 || code === 58) {
      // whitespace, ',', ':'
      continue;
    }
    if (code === 45 || (code >= 48 && code <= 57)) {
      const numEnd = matchJsonNumberEnd(trimmed, i);
      if (numEnd >= i) {
        i = numEnd;
      } else {
        tailStillJsonLike = false;
      }
      continue;
    }
    if (code === 116 && isJsonKeywordAt(trimmed, i, 'true')) {
      i += 3;
      continue;
    }
    if (code === 102 && isJsonKeywordAt(trimmed, i, 'false')) {
      i += 4;
      continue;
    }
    if (code === 110 && isJsonKeywordAt(trimmed, i, 'null')) {
      i += 3;
      continue;
    }
    tailStillJsonLike = false;
  }

  // Disjoint slices sum to <= trimmed.length, keeping total JSON.parse work strictly linear O(N).
  for (let k = topLevelCandidates.length - 1; k >= 0; k -= 1) {
    const [start, end] = topLevelCandidates[k]!;
    try {
      const v = JSON.parse(trimmed.slice(start, end + 1));
      if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch { /* try previous candidate */ }
  }
  return null;
}

