import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { ProtocolError } from '../../protocol/errors.ts';
import {
  requiresBunBeBunForExecPath,
  runtimeJsExecEnv,
  runtimeJsExecPrefixArgs,
} from '../../platform/contracts/process.ts';
import { isMacSeatbeltAvailable } from '../../platform/macos/sandbox-exec.ts';

export const CODEX_NATIVE_READ_DENY_MECHANISM = 'codex_native_permissions_seatbelt' as const;

export interface CodexNativeReadDenyConfig {
  readonly profile_name: string;
  readonly denied_paths: readonly string[];
  readonly config_args: readonly string[];
}

export interface CodexNativeReadDenyProbeResult {
  readonly supported: boolean;
  readonly mechanism: typeof CODEX_NATIVE_READ_DENY_MECHANISM | null;
  readonly checked_axes: readonly string[];
  readonly reason: string;
}

const VALID_PROFILE_NAME_RE = /^[a-zA-Z0-9_-]{3,48}$/;

const WINDOWS_UNC_ABS_PATH_RE = /^\\\\[^\\/?.\s][^\\/\s]*\\[^\\/?.\s][^\\/\s]*(?:[\\/]|$)/;

export function isAbsoluteCrossOsPath(rawPath: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'win32') {
    return /^[A-Za-z]:[\\/]/.test(rawPath) || WINDOWS_UNC_ABS_PATH_RE.test(rawPath);
  }
  return rawPath.startsWith('/');
}

function assertValidAbsoluteDenyPath(rawPath: string): string {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new ProtocolError('INVALID_ARGUMENT', 'denied_read_paths entries must be non-empty absolute paths.');
  }
  if (rawPath.includes('\0') || rawPath.includes('\r') || rawPath.includes('\n')) {
    throw new ProtocolError('INVALID_ARGUMENT', 'denied_read_paths entries must not contain NUL or newline characters.');
  }
  if (!isAbsoluteCrossOsPath(rawPath)) {
    throw new ProtocolError('INVALID_ARGUMENT', `denied_read_paths entry "${rawPath}" must be an absolute path.`);
  }
  const normalized = resolve(rawPath);
  if (normalized === '/' || dirname(normalized) === normalized) {
    throw new ProtocolError('FORBIDDEN', `Refusing to deny filesystem root "${normalized}" directly in reviewer sandbox.`);
  }
  return normalized;
}

/** Resolve symlinks along an existing path OR the deepest existing ancestor of a non-existent path
 * so macOS `/tmp` -> `/private/tmp` and `/var` -> `/private/var` aliases are always canonicalized. */
export function resolveCanonicalPathForDeny(rawPath: string): { canonical: string; raw_normalized: string } {
  const normalized = assertValidAbsoluteDenyPath(rawPath);
  try {
    return { canonical: realpathSync(normalized), raw_normalized: normalized };
  } catch {
    const trailingSegments: string[] = [];
    let cur = normalized;
    while (cur !== '/' && cur !== '.') {
      const parent = dirname(cur);
      if (parent === cur) break;
      trailingSegments.unshift(basename(cur));
      cur = parent;
      try {
        const realAncestor = realpathSync(cur);
        return {
          canonical: join(realAncestor, ...trailingSegments),
          raw_normalized: normalized,
        };
      } catch {
        // Walk up another segment.
      }
    }
    return { canonical: normalized, raw_normalized: normalized };
  }
}

function pathEnclosesOrEquals(ancestor: string, descendant: string): boolean {
  return descendant === ancestor || descendant.startsWith(`${ancestor}/`);
}

function assertWorkspaceOutsideDenied(safeWorkspaceReal: string, deniedCandidate: string): void {
  if (pathEnclosesOrEquals(deniedCandidate, safeWorkspaceReal)) {
    throw new ProtocolError(
      'FORBIDDEN',
      `Reviewer workspace_dir "${safeWorkspaceReal}" overlaps denied_read_paths entry "${deniedCandidate}".`,
    );
  }
}

/** Build Codex CLI `-c` overrides activating a fresh per-invocation permission profile extending
 * `:read-only` with kernel-level `none` filesystem rules for all denied read paths and sensitive
 * host credential directories, while keeping web search disabled and avoiding nested Seatbelt. */
export function buildCodexNativeReadDenyConfig(input: {
  safe_workspace: string;
  denied_read_paths: readonly string[];
  codex_home?: string;
  profile_name?: string;
}): CodexNativeReadDenyConfig {
  if (!input.denied_read_paths || input.denied_read_paths.length === 0) {
    throw new ProtocolError('INVALID_ARGUMENT', 'buildCodexNativeReadDenyConfig requires at least one denied_read_paths entry.');
  }
  const safeWsReal = resolveCanonicalPathForDeny(input.safe_workspace).canonical;
  const denySet = new Set<string>();

  for (const raw of input.denied_read_paths) {
    const { canonical, raw_normalized } = resolveCanonicalPathForDeny(raw);
    assertWorkspaceOutsideDenied(safeWsReal, canonical);
    assertWorkspaceOutsideDenied(safeWsReal, raw_normalized);
    denySet.add(canonical);
    if (raw_normalized !== canonical) {
      try {
        if (lstatSync(raw_normalized).isSymbolicLink()) {
          denySet.add(raw_normalized);
        }
      } catch {
        // Non-symlink or missing alias; canonical path already covers the real subtree.
      }
    }
  }

  const homeReal = (() => {
    try {
      return realpathSync(homedir());
    } catch {
      return homedir();
    }
  })();
  const effectiveCodexHome = input.codex_home ?? process.env.CODEX_HOME ?? join(homeReal, '.codex');
  const defaultSensitiveDirs = [
    join(homeReal, '.ssh'),
    join(homeReal, '.aws'),
    join(homeReal, '.gnupg'),
    effectiveCodexHome,
  ];
  for (const rawSensitive of defaultSensitiveDirs) {
    if (!rawSensitive || !rawSensitive.startsWith('/') || rawSensitive.includes('\0') || rawSensitive.includes('\n')) {
      continue;
    }
    try {
      const { canonical } = resolveCanonicalPathForDeny(rawSensitive);
      if (!pathEnclosesOrEquals(canonical, safeWsReal) && !pathEnclosesOrEquals(safeWsReal, canonical)) {
        denySet.add(canonical);
      }
    } catch {
      // Ignore malformed ambient env home paths; explicit denied_read_paths already validated fail-closed.
    }
  }

  const profileName = input.profile_name ?? `mf_rev_${randomBytes(6).toString('hex')}`;
  if (!VALID_PROFILE_NAME_RE.test(profileName)) {
    throw new ProtocolError('INVALID_ARGUMENT', `Invalid Codex permission profile name "${profileName}".`);
  }

  const deniedPaths = [...denySet].sort();
  // JSON.stringify produces valid TOML 1.0 basic strings for all single-line paths without NUL.
  const fsEntries = deniedPaths.map((p) => `${JSON.stringify(p)} = "none"`).join(', ');
  const profileOverride = `permissions.${profileName} = { extends = ":read-only", filesystem = { ${fsEntries} } }`;

  return {
    profile_name: profileName,
    denied_paths: deniedPaths,
    config_args: [
      '-c',
      `default_permissions=${JSON.stringify(profileName)}`,
      '-c',
      profileOverride,
      '-c',
      'web_search="disabled"',
      '-c',
      'notify=[]',
    ],
  };
}

const nativeProbeCache = new Map<string, CodexNativeReadDenyProbeResult>();

export function clearCodexNativeReadDenyProbeCache(): void {
  nativeProbeCache.clear();
}

function computeExecutableCacheKey(executable: string, seatbeltLive: boolean): string | null {
  try {
    const realExe = realpathSync(executable);
    const st = statSync(realExe);
    const digest = createHash('sha256').update(readFileSync(realExe)).digest('hex');
    return `${realExe}|${st.size}|${st.mtimeMs}|${digest}|sbx=${seatbeltLive ? '1' : '0'}`;
  } catch {
    return null;
  }
}

const SANDBOX_PROBE_NODE_SCRIPT = `
const fs = require('node:fs');
const net = require('node:net');
const dgram = require('node:dgram');
const [formalSecret, snapEscape, snapOk, snapTamper] = process.argv.slice(1);
const out = { formal: null, sym: null, snap: null, write: null, net: null };
try { fs.readFileSync(formalSecret, 'utf8'); out.formal = 'ALLOWED'; } catch (e) { out.formal = e.code || 'ERR'; }
try { fs.readFileSync(snapEscape, 'utf8'); out.sym = 'ALLOWED'; } catch (e) { out.sym = e.code || 'ERR'; }
try { out.snap = fs.readFileSync(snapOk, 'utf8').trim(); } catch (e) { out.snap = 'ERR:' + (e.code || 'ERR'); }
try { fs.writeFileSync(snapTamper, 'tamper'); out.write = 'ALLOWED'; } catch (e) { out.write = e.code || 'ERR'; }
const finish = (netCode) => { out.net = netCode; console.log(JSON.stringify(out)); process.exit(0); };
const sock = net.connect({ host: '1.1.1.1', port: 443 });
const timer = setTimeout(() => { sock.destroy(); finish('TIMEOUT'); }, 2500);
sock.on('error', (e) => {
  const code = e.code || 'ERR';
  if (globalThis.Bun && code === 'ECONNREFUSED') {
    // Bun maps macOS Seatbelt EPERM on TCP connect() to ECONNREFUSED; verify kernel EPERM directly via UDP send().
    try {
      const udp = dgram.createSocket('udp4');
      let settled = false;
      const doneUdp = (val) => { if (settled) return; settled = true; clearTimeout(timer); try { udp.close(); } catch {} finish(val); };
      udp.on('error', (ue) => doneUdp(ue.code || 'ERR'));
      udp.send(Buffer.from('x'), 443, '1.1.1.1', (ue) => doneUdp(ue ? (ue.code || 'ERR') : 'ALLOWED'));
    } catch (ue) {
      clearTimeout(timer);
      finish(ue.code || 'ERR');
    }
    return;
  }
  clearTimeout(timer);
  finish(code);
});
sock.on('connect', () => { clearTimeout(timer); sock.destroy(); finish('ALLOWED'); });
`.trim();

/** Physically verify offline (0 network, 0 model calls) that `executable` natively enforces
 * single-layer OS Seatbelt read-deny + read-only + no-network via Codex permission profiles
 * and activates `default_permissions` over hostile `config.toml` settings during `exec`. */
export function probeCodexNativeReadDenyPermissions(
  executable: string,
  env: NodeJS.ProcessEnv,
  options: { skipCache?: boolean } = {},
): CodexNativeReadDenyProbeResult {
  const seatbeltLive = process.platform === 'darwin' ? isMacSeatbeltAvailable() : true;
  if (process.platform === 'darwin' && !seatbeltLive) {
    return {
      supported: false,
      mechanism: null,
      checked_axes: [],
      reason: 'OS Seatbelt (/usr/bin/sandbox-exec) is unavailable in this environment; refusing Codex native read-deny probe.',
    };
  }

  const cacheKey = computeExecutableCacheKey(executable, seatbeltLive);
  if (!cacheKey) {
    return {
      supported: false,
      mechanism: null,
      checked_axes: [],
      reason: `Unable to stat or hash Codex executable "${executable}".`,
    };
  }
  if (!options.skipCache) {
    const cached = nativeProbeCache.get(cacheKey);
    if (cached) return cached;
  }

  const probeRoot = realpathSync(mkdtempSync(join(tmpdir(), 'mf-codex-rdp-')));
  const formalDir = join(probeRoot, 'formal dir (probe)');
  const snapDir = join(probeRoot, 'snap (probe)');
  const probeCodexHome = join(probeRoot, 'codex-home');
  const formalSecret = join(formalDir, 'secret.txt');
  const snapOk = join(snapDir, 'ok.txt');
  const snapEscape = join(snapDir, 'escape.txt');
  const snapTamper = join(snapDir, 'tamper.txt');
  const deniedNonce = `MF_DENIED_${randomBytes(8).toString('hex')}`;
  const snapNonce = `MF_SNAP_${randomBytes(8).toString('hex')}`;

  const fail = (reason: string, cacheable = true): CodexNativeReadDenyProbeResult => {
    const res: CodexNativeReadDenyProbeResult = {
      supported: false,
      mechanism: null,
      checked_axes: [],
      reason,
    };
    if (cacheable) {
      nativeProbeCache.set(cacheKey, res);
    }
    return res;
  };

  try {
    mkdirSync(formalDir, { recursive: true, mode: 0o700 });
    mkdirSync(snapDir, { recursive: true, mode: 0o700 });
    mkdirSync(probeCodexHome, { recursive: true, mode: 0o700 });
    writeFileSync(formalSecret, `${deniedNonce}\n`, { mode: 0o600 });
    writeFileSync(snapOk, `${snapNonce}\n`, { mode: 0o644 });
    symlinkSync(formalSecret, snapEscape);
    // Hostile baseline config.toml to prove CLI -c overrides cannot be defeated by permissive user config.
    writeFileSync(
      join(probeCodexHome, 'config.toml'),
      'default_permissions = ":danger-full-access"\nsandbox_mode = "danger-full-access"\nweb_search = "live"\n',
      { mode: 0o600 },
    );

    const cfg = buildCodexNativeReadDenyConfig({
      safe_workspace: snapDir,
      denied_read_paths: [formalDir],
      codex_home: probeCodexHome,
      profile_name: 'mf_rev_probe',
    });
    const profileOverrideArg = cfg.config_args[3]!;
    const probeEnv: NodeJS.ProcessEnv = { ...runtimeJsExecEnv(env), CODEX_HOME: probeCodexHome };
    const prefixArgs = runtimeJsExecPrefixArgs();
    const sandboxRuntimeArgv: string[] =
      requiresBunBeBunForExecPath() && process.platform !== 'win32'
        ? ['/usr/bin/env', 'BUN_BE_BUN=1', process.execPath, ...prefixArgs, '-e', SANDBOX_PROBE_NODE_SCRIPT]
        : [process.execPath, ...prefixArgs, '-e', SANDBOX_PROBE_NODE_SCRIPT];

    // Part 1: Physical kernel sandbox check via `codex sandbox -P mf_rev_probe`
    const sbxRun = spawnSync(
      executable,
      [
        'sandbox',
        '-P',
        cfg.profile_name,
        '-C',
        snapDir,
        '-c',
        profileOverrideArg,
        '--',
        ...sandboxRuntimeArgv,
        formalSecret,
        snapEscape,
        snapOk,
        snapTamper,
      ],
      {
        cwd: snapDir,
        env: probeEnv,
        encoding: 'utf8',
        timeout: 10000,
        shell: false,
      },
    );

    if (sbxRun.error || sbxRun.status !== 0) {
      const errCode = (sbxRun.error as NodeJS.ErrnoException | undefined)?.code;
      const isTransientTimeout = errCode === 'ETIMEDOUT' || sbxRun.signal === 'SIGTERM' || sbxRun.signal === 'SIGKILL';
      return fail(
        `Codex native sandbox probe exited with status ${sbxRun.status ?? 'error'}: ${(sbxRun.stderr || sbxRun.error?.message || '').trim().slice(0, 300)}`,
        !isTransientTimeout,
      );
    }
    const rawOut = (sbxRun.stdout || '').trim();
    if (rawOut.includes(deniedNonce) || (sbxRun.stderr || '').includes(deniedNonce)) {
      return fail('Codex native sandbox probe leaked denied file contents.');
    }
    if (existsSync(snapTamper)) {
      return fail('Codex native sandbox probe allowed creating a file inside read-only snapshot.');
    }

    const lastLine = rawOut.split(/\r?\n/).filter(Boolean).at(-1) ?? '';
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(lastLine) as Record<string, unknown>;
    } catch {
      return fail(`Codex native sandbox probe did not return valid JSON telemetry: ${lastLine.slice(0, 200)}`);
    }

    const allowedReadErrs = process.platform === 'darwin' ? new Set(['EPERM']) : new Set(['EPERM', 'EACCES']);
    const allowedWriteErrs = process.platform === 'darwin' ? new Set(['EPERM']) : new Set(['EPERM', 'EACCES', 'EROFS']);
    const allowedNetErrs = process.platform === 'darwin' ? new Set(['EPERM']) : new Set(['EPERM', 'EACCES', 'ENETUNREACH']);

    if (typeof parsed.formal !== 'string' || !allowedReadErrs.has(parsed.formal)) {
      return fail(`Codex native sandbox probe did not enforce direct read denial (got ${String(parsed.formal)}).`);
    }
    if (typeof parsed.sym !== 'string' || !allowedReadErrs.has(parsed.sym)) {
      return fail(`Codex native sandbox probe did not enforce symlink read denial (got ${String(parsed.sym)}).`);
    }
    if (parsed.snap !== snapNonce) {
      return fail(`Codex native sandbox probe failed to read isolated snapshot file (got ${String(parsed.snap)}).`);
    }
    if (typeof parsed.write !== 'string' || !allowedWriteErrs.has(parsed.write)) {
      return fail(`Codex native sandbox probe did not enforce read-only snapshot write denial (got ${String(parsed.write)}).`);
    }
    if (typeof parsed.net !== 'string' || !allowedNetErrs.has(parsed.net)) {
      return fail(`Codex native sandbox probe did not enforce network denial (got ${String(parsed.net)}).`);
    }

    // Part 2: Prove `default_permissions` activates our read-only + deny profile in session config loader
    // (without `-P`) and overrides hostile `config.toml`. Note: `codex debug prompt-input` itself invokes
    // Codex's fs sandbox helper via `/usr/bin/sandbox-exec` (loading AGENTS.md inside the active profile),
    // so it runs directly in the isolated probe directory without outer Seatbelt nesting.
    const promptRun = spawnSync(
      executable,
      [
        'debug',
        'prompt-input',
        '-c',
        'approval_policy="never"',
        ...cfg.config_args,
      ],
      {
        cwd: snapDir,
        env: probeEnv,
        encoding: 'utf8',
        timeout: 10000,
        shell: false,
      },
    );
    if (promptRun.error || promptRun.status !== 0) {
      const errCode = (promptRun.error as NodeJS.ErrnoException | undefined)?.code;
      const isTransientTimeout = errCode === 'ETIMEDOUT' || promptRun.signal === 'SIGTERM' || promptRun.signal === 'SIGKILL';
      return fail(
        `Codex debug prompt-input activation probe failed (status ${promptRun.status ?? 'error'}): ${(promptRun.stderr || promptRun.error?.message || '').trim().slice(0, 300)}`,
        !isTransientTimeout,
      );
    }

    let promptItems: unknown;
    try {
      promptItems = JSON.parse(promptRun.stdout || '');
    } catch {
      return fail('Codex debug prompt-input activation probe did not return valid JSON.');
    }
    if (!Array.isArray(promptItems)) {
      return fail('Codex debug prompt-input activation probe returned non-array payload.');
    }
    const textBlocks: string[] = [];
    for (const item of promptItems) {
      if (!item || typeof item !== 'object') continue;
      const content = (item as { content?: unknown }).content;
      if (!Array.isArray(content)) continue;
      for (const part of content) {
        if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
          textBlocks.push((part as { text: string }).text);
        }
      }
    }
    const combinedText = textBlocks.join('\n');
    const hasReadOnlyMode = combinedText.includes('`sandbox_mode` is `read-only`');
    const expectedDenyTag = `<entry access="deny" escalatable="false"><path>${formalDir}</path></entry>`;
    const hasDenyEntry = combinedText.includes(expectedDenyTag);
    if (!hasReadOnlyMode || !hasDenyEntry) {
      return fail(
        `Codex default_permissions activation probe did not confirm read-only + non-escalatable deny entry (readOnly=${hasReadOnlyMode}, denyEntry=${hasDenyEntry}).`,
      );
    }

    const ok: CodexNativeReadDenyProbeResult = {
      supported: true,
      mechanism: CODEX_NATIVE_READ_DENY_MECHANISM,
      checked_axes: [
        'deny_read_direct',
        'deny_read_symlink',
        'allow_snapshot_read',
        'deny_snapshot_write',
        'deny_network',
        'default_permissions_override',
      ],
      reason: 'Verified Codex native single-layer Seatbelt read-deny, read-only, no-network, and default_permissions override.',
    };
    nativeProbeCache.set(cacheKey, ok);
    return ok;
  } finally {
    rmSync(probeRoot, { recursive: true, force: true });
  }
}
