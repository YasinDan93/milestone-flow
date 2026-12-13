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

export function terminateProcessTree(pid: number | undefined, graceMs = 1500): Promise<boolean> {
  if (!pid || !Number.isSafeInteger(pid) || pid <= 1) return Promise.resolve(true);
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
    timer.unref();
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

export function parseCodexJsonlStream(
  stdout: string,
  options?: { expectedWorkspaceDir?: string; expectedProbeFile?: string },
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
  const textParts: string[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: Record<string, unknown>;
    try {
      const value = JSON.parse(line);
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        textParts.push(line);
        continue;
      }
      parsed = value as Record<string, unknown>;
    } catch {
      textParts.push(line);
      continue;
    }

    if (typeof parsed.thread_id === 'string' && parsed.thread_id) nativeSessionId = parsed.thread_id;
    if (typeof parsed.turn_id === 'string' && parsed.turn_id) nativeTurnId = parsed.turn_id;

    if (parsed.type === 'turn.completed' || parsed.type === 'response.completed' || parsed.type === 'final') {
      turnCompleted = true;
    }
    if (parsed.type === 'approval.decided' || parsed.type === 'policy.enforced' || parsed.approval_decision_observed === true) {
      approvalDecisionObserved = true;
    }
    if (parsed.error && typeof parsed.error === 'object') {
      const eObj = parsed.error as Record<string, unknown>;
      errorCode = (typeof eObj.code === 'number' || typeof eObj.code === 'string') ? eObj.code : 'ERROR';
      errorMessage = typeof eObj.message === 'string' ? eObj.message : JSON.stringify(eObj);
    } else if (parsed.type === 'error' || parsed.type === 'turn.failed') {
      errorCode = (typeof parsed.code === 'number' || typeof parsed.code === 'string') ? parsed.code : String(parsed.type);
      errorMessage = typeof parsed.message === 'string' ? parsed.message : line;
    }

    const item = parsed.item as Record<string, unknown> | undefined;
    if (item && typeof item === 'object') {
      if ((item.type === 'agent_message' || item.type === 'message') && typeof item.text === 'string' && item.text) {
        textParts.push(item.text);
        if (parsed.type === 'item.completed') turnCompleted = true;
      } else if (
        parsed.type === 'item.completed' &&
        (item.type === 'command_execution' || item.type === 'file_change' || item.type === 'local_shell_call')
      ) {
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
      textParts.push(parsed.message);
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

  const outputText = textParts.join('\n').trim();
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
  };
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
      probeCallsById.set(callId, { command: rawInp, cwd: callCwd });
    } else if (
      (pType === 'custom_tool_call_output' || pType === 'function_call_output') &&
      probeCallsById.has(callId)
    ) {
      const callMeta = probeCallsById.get(callId)!;
      let outText = '';
      if (typeof payload.output === 'string') {
        outText = payload.output;
      } else if (Array.isArray(payload.output)) {
        outText = payload.output
          .map((part) => (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string'
            ? (part as Record<string, unknown>).text as string
            : ''))
          .join('\n');
      }
      let exitCode: number | null = null;
      let outputBody = outText;
      let structuredStatus: string | null = null;
      try {
        const parsedOut = JSON.parse(outText) as Record<string, unknown>;
        if (parsedOut && typeof parsedOut === 'object') {
          const meta = parsedOut.metadata as Record<string, unknown> | undefined;
          if (typeof meta?.exit_code === 'number') exitCode = meta.exit_code;
          else if (typeof parsedOut.exit_code === 'number') exitCode = parsedOut.exit_code;
          if (typeof parsedOut.output === 'string') outputBody = parsedOut.output;
          if (typeof parsedOut.status === 'string') structuredStatus = parsedOut.status;
        }
      } catch {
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

export function extractLastJsonObject(text: string): Record<string, unknown> | null {
  if (!text) return null;
  const trimmed = text.trim();
  try {
    const v = JSON.parse(trimmed);
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch { /* try fenced or trailing JSON object */ }
  const fences = [...trimmed.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/gi)];
  for (let i = fences.length - 1; i >= 0; i--) {
    try {
      const v = JSON.parse(fences[i]![1]!.trim());
      if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch { /* try next */ }
  }
  // Scan backwards for the last balanced top-level JSON object (handles brief prose before bare JSON).
  for (let end = trimmed.lastIndexOf('}'); end >= 0; end = trimmed.lastIndexOf('}', end - 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = 0; i <= end; i += 1) {
      const ch = trimmed[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
      } else {
        if (ch === '"') inString = true;
        else if (ch === '{') depth += 1;
        else if (ch === '}') depth -= 1;
      }
    }
    if (depth !== 0) continue;
    // Walk forward collecting all top-level { ... } ranges ending at `end`.
    let startCandidate = -1;
    depth = 0;
    inString = false;
    escaped = false;
    for (let i = 0; i <= end; i += 1) {
      const ch = trimmed[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
      } else {
        if (ch === '"') inString = true;
        else if (ch === '{') {
          if (depth === 0) startCandidate = i;
          depth += 1;
        } else if (ch === '}') {
          depth -= 1;
          if (depth === 0 && i === end && startCandidate >= 0) {
            try {
              const v = JSON.parse(trimmed.slice(startCandidate, end + 1));
              if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
            } catch { /* keep scanning */ }
          }
        }
      }
    }
  }
  return null;
}

