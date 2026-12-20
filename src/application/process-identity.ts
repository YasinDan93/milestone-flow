import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  inspectProcessEvidence,
  procInspectorAddonPath,
  sameProcess,
  supervisorExecutable,
} from '../platform/macos/process.ts';

export interface PersistedProcessIdentity {
  pid: number;
  ppid: number;
  pgid: number;
  boot_id: string;
  start_sec: string;
  start_usec: string;
  /** Raw kernel start ticks from Linux `/proc/<pid>/stat` (field 22) when `source === 'linux_proc_stat'`.
   * Preserved verbatim so two processes sharing a PID within the same second cannot collide. */
  start_ticks?: string;
  source: 'attempt_supervisor' | 'linux_proc_stat' | 'ps_lstart';
}

export interface ProcessBirthInspection {
  identity: PersistedProcessIdentity | null;
  absent: boolean;
  unverified: boolean;
}

interface NativeProcInspectorExports {
  inspectPid: (pid: number) => {
    status?: unknown;
    errno_code?: unknown;
    pid?: unknown;
    ppid?: unknown;
    pgid?: unknown;
    boot_id?: unknown;
    start_sec?: unknown;
    start_usec?: unknown;
  };
}

let cachedFallbackSupervisor: string | null = null;
let cachedBootId: string | null | undefined;
let cachedInProcessAddon: NativeProcInspectorExports | null = null;
let cachedLinuxBootTimeSec: number | null | undefined;

function resolveNativeInspector(controlRoot?: string | null): string | null {
  if (process.platform !== 'darwin') return null;
  if (controlRoot) {
    try {
      return supervisorExecutable(controlRoot, false);
    } catch {
      // Control root does not have a pre-installed supervisor yet; prefer the source-verified
      // per-UID cached supervisor (already warmed by macOS AMFI/syspolicyd) before compiling
      // a fresh binary into a transient controlRoot.
    }
  }
  if (cachedFallbackSupervisor) {
    try {
      const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
      const cacheRoot = join(tmpdir(), `mf-proc-inspector-${uid}`);
      if (cachedFallbackSupervisor.startsWith(cacheRoot)) {
        return supervisorExecutable(cacheRoot, false);
      }
    } catch {
      cachedFallbackSupervisor = null;
    }
  }
  try {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
    const cacheRoot = join(tmpdir(), `mf-proc-inspector-${uid}`);
    if (!existsSync(cacheRoot)) mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
    try {
      cachedFallbackSupervisor = supervisorExecutable(cacheRoot, false);
      return cachedFallbackSupervisor;
    } catch {
      cachedFallbackSupervisor = supervisorExecutable(cacheRoot, true);
      return cachedFallbackSupervisor;
    }
  } catch {
    // Concurrent build race on shared cacheRoot or unusable tmpdir: fall back to controlRoot.
  }
  if (controlRoot) {
    try {
      return supervisorExecutable(controlRoot, true);
    } catch {
      // Fall through to ps fallback.
    }
  }
  return null;
}

function readBootId(): string | null {
  if (cachedBootId !== undefined) return cachedBootId;
  if (process.platform === 'linux') {
    try {
      const linuxBoot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim().toLowerCase();
      if (linuxBoot) {
        cachedBootId = linuxBoot;
        return cachedBootId;
      }
    } catch {
      // Fall through.
    }
  }
  try {
    const out = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim().toLowerCase();
    cachedBootId = out || null;
    return cachedBootId;
  } catch {
    cachedBootId = null;
    return null;
  }
}

export function inspectProcessBirthViaPs(pid: number): ProcessBirthInspection {
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    return { identity: null, absent: false, unverified: true };
  }
  return inspectViaPs(pid);
}

function inspectViaPs(pid: number): ProcessBirthInspection {
  const bootId = readBootId();
  if (!bootId) return { identity: null, absent: false, unverified: true };
  try {
    const out = execFileSync('/bin/ps', ['-o', 'pid=,ppid=,pgid=,stat=,lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 1500,
      env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (!out) return { identity: null, absent: true, unverified: false };
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(out);
    if (!m) return { identity: null, absent: false, unverified: true };
    const parsedPid = Number(m[1]);
    const ppid = Number(m[2]);
    const pgid = Number(m[3]);
    const stat = m[4]!;
    if (stat.startsWith('Z') || stat.startsWith('X')) {
      return { identity: null, absent: true, unverified: false };
    }
    const ms = Date.parse(`${m[5]!.trim()} UTC`);
    if (parsedPid !== pid || !Number.isFinite(ms)) return { identity: null, absent: false, unverified: true };
    return {
      identity: {
        pid: parsedPid,
        ppid,
        pgid,
        boot_id: bootId,
        start_sec: String(Math.floor(ms / 1000)),
        start_usec: '0',
        source: 'ps_lstart',
      },
      absent: false,
      unverified: false,
    };
  } catch (err) {
    const e = err as { status?: number; code?: string; stdout?: string } | null;
    if (e && e.status === 1 && (!e.stdout || !String(e.stdout).trim())) {
      return { identity: null, absent: true, unverified: false };
    }
    return { identity: null, absent: false, unverified: true };
  }
}

function resolveAttestedInProcessAddon(controlRoot?: string | null): string | null {
  if (process.platform !== 'darwin') return null;
  if (controlRoot) {
    try {
      return procInspectorAddonPath(controlRoot, false);
    } catch {
      // Fall through to per-UID attested cache.
    }
  }
  try {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
    const cacheRoot = join(tmpdir(), `mf-proc-inspector-${uid}`);
    if (!existsSync(cacheRoot)) mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
    try {
      return procInspectorAddonPath(cacheRoot, false);
    } catch {
      return procInspectorAddonPath(cacheRoot, true);
    }
  } catch {
    // Fall through to controlRoot build.
  }
  if (controlRoot) {
    try {
      return procInspectorAddonPath(controlRoot, true);
    } catch {
      return null;
    }
  }
  return null;
}

function readLinuxBootTimeSec(): number | null {
  if (cachedLinuxBootTimeSec !== undefined) return cachedLinuxBootTimeSec;
  try {
    const statText = readFileSync('/proc/stat', 'utf8');
    for (const line of statText.split('\n')) {
      if (line.startsWith('btime ')) {
        const val = Number(line.slice(6).trim());
        if (Number.isSafeInteger(val) && val > 0) {
          cachedLinuxBootTimeSec = val;
          return val;
        }
      }
    }
  } catch {
    // Ignore read errors.
  }
  cachedLinuxBootTimeSec = null;
  return null;
}

/** Parse a Linux `/proc/<pid>/stat` line into a kernel-precision `PersistedProcessIdentity`,
 * preserving exact raw kernel `starttime` ticks (`start_ticks`) and rejecting `Z`/`X` zombie states. */
export function parseLinuxProcStatIdentity(
  pid: number,
  rawStat: string,
  bootId: string | null,
  btimeSec: number | null,
): ProcessBirthInspection {
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    return { identity: null, absent: false, unverified: true };
  }
  const closeParen = rawStat.lastIndexOf(')');
  if (closeParen < 0 || closeParen + 2 >= rawStat.length) {
    return { identity: null, absent: false, unverified: true };
  }
  const fields = rawStat.slice(closeParen + 2).trim().split(/\s+/);
  const state = fields[0] ?? '';
  if (state === 'Z' || state === 'X' || state === 'x') {
    return { identity: null, absent: true, unverified: false };
  }
  const ppid = Number(fields[1]);
  const pgid = Number(fields[2]);
  const rawStartTicks = fields[19] ?? '';
  if (
    !bootId ||
    bootId.trim().length === 0 ||
    btimeSec === null ||
    !Number.isSafeInteger(btimeSec) ||
    btimeSec <= 0 ||
    !Number.isSafeInteger(ppid) ||
    ppid < 0 ||
    !Number.isSafeInteger(pgid) ||
    pgid <= 0 ||
    !/^[0-9]+$/.test(rawStartTicks)
  ) {
    return { identity: null, absent: false, unverified: true };
  }
  const startSec = (BigInt(btimeSec) + BigInt(rawStartTicks) / 100n).toString();
  return {
    identity: {
      pid,
      ppid,
      pgid,
      boot_id: bootId.trim().toLowerCase(),
      start_sec: startSec,
      start_usec: '0',
      start_ticks: rawStartTicks,
      source: 'linux_proc_stat',
    },
    absent: false,
    unverified: false,
  };
}

function inspectLinuxProcInProcess(pid: number): ProcessBirthInspection {
  let raw: string;
  try {
    raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ESRCH') {
      return { identity: null, absent: true, unverified: false };
    }
    return { identity: null, absent: false, unverified: true };
  }
  return parseLinuxProcStatIdentity(pid, raw, readBootId(), readLinuxBootTimeSec());
}

/** Pre-warm / attest / load the zero-subprocess in-process kernel process birth inspector.
 * MUST ONLY be called OUTSIDE any SQLite write lock (`BEGIN IMMEDIATE`)! Once loaded,
 * `inspectProcessBirthInProcessSync` runs purely in-process (~3 us) with zero subprocesses. */
export function prepareInProcessProcessBirthInspector(controlRoot?: string | null): boolean {
  if (process.platform === 'linux') {
    return readBootId() !== null && readLinuxBootTimeSec() !== null;
  }
  if (process.platform !== 'darwin') {
    return false;
  }
  if (cachedInProcessAddon !== null) {
    return true;
  }
  const addonPath = resolveAttestedInProcessAddon(controlRoot);
  if (!addonPath) {
    return false;
  }
  try {
    const mod: { exports: Partial<NativeProcInspectorExports> } = { exports: {} };
    process.dlopen(mod, addonPath);
    if (typeof mod.exports.inspectPid !== 'function') {
      return false;
    }
    cachedInProcessAddon = { inspectPid: mod.exports.inspectPid };
    return true;
  } catch {
    return false;
  }
}

/** Pure in-process kernel process birth & zombie (`SZOMB` / `Z`) inspector safe for execution
 * INSIDE SQLite `BEGIN IMMEDIATE`. NEVER spawns subprocesses, NEVER compiles, NEVER calls `dlopen`.
 * Returns `null` ONLY if no in-process inspector was prepared for this runtime/platform. */
export function inspectProcessBirthInProcessSync(pid: number): ProcessBirthInspection | null {
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    return { identity: null, absent: false, unverified: true };
  }
  if (process.platform === 'linux') {
    return inspectLinuxProcInProcess(pid);
  }
  if (process.platform !== 'darwin' || cachedInProcessAddon === null) {
    return null;
  }
  try {
    const raw = cachedInProcessAddon.inspectPid(pid);
    if (!raw || typeof raw !== 'object') {
      return { identity: null, absent: false, unverified: true };
    }
    if (raw.status === 'absent') {
      return { identity: null, absent: true, unverified: false };
    }
    if (
      raw.status === 'ok' &&
      raw.pid === pid &&
      typeof raw.ppid === 'number' &&
      Number.isSafeInteger(raw.ppid) &&
      raw.ppid >= 0 &&
      typeof raw.pgid === 'number' &&
      Number.isSafeInteger(raw.pgid) &&
      raw.pgid > 0 &&
      typeof raw.boot_id === 'string' &&
      raw.boot_id.trim().length > 0 &&
      typeof raw.start_sec === 'string' &&
      /^[0-9]+$/.test(raw.start_sec) &&
      typeof raw.start_usec === 'string' &&
      /^[0-9]+$/.test(raw.start_usec)
    ) {
      return {
        identity: {
          pid: raw.pid,
          ppid: raw.ppid,
          pgid: raw.pgid,
          boot_id: raw.boot_id,
          start_sec: raw.start_sec,
          start_usec: raw.start_usec,
          source: 'attempt_supervisor',
        },
        absent: false,
        unverified: false,
      };
    }
    return { identity: null, absent: false, unverified: true };
  } catch {
    return { identity: null, absent: false, unverified: true };
  }
}

export function isKernelPrecisionProcessIdentity(
  identity: PersistedProcessIdentity | null | undefined,
): boolean {
  if (!identity) return false;
  if (identity.source === 'attempt_supervisor') {
    return /^[0-9]+$/.test(identity.start_sec) && /^[0-9]+$/.test(identity.start_usec);
  }
  if (identity.source === 'linux_proc_stat') {
    return typeof identity.start_ticks === 'string' && /^[0-9]+$/.test(identity.start_ticks);
  }
  return false;
}

export function isValidPersistedProcessIdentity(value: unknown): value is PersistedProcessIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const baseValid =
    typeof v.pid === 'number' &&
    Number.isSafeInteger(v.pid) &&
    v.pid > 1 &&
    typeof v.ppid === 'number' &&
    Number.isSafeInteger(v.ppid) &&
    v.ppid >= 0 &&
    typeof v.pgid === 'number' &&
    Number.isSafeInteger(v.pgid) &&
    v.pgid > 0 &&
    typeof v.boot_id === 'string' &&
    v.boot_id.trim().length > 0 &&
    typeof v.start_sec === 'string' &&
    /^[0-9]+$/.test(v.start_sec) &&
    typeof v.start_usec === 'string' &&
    /^[0-9]+$/.test(v.start_usec);
  if (!baseValid) return false;
  if (v.source === 'linux_proc_stat') {
    return typeof v.start_ticks === 'string' && /^[0-9]+$/.test(v.start_ticks);
  }
  return true;
}

/** Inspect the real OS birth identity for `pid` (preferring Darwin kernel `attempt-supervisor --inspect`,
 * with fail-closed semantics: inspection errors NEVER masquerade as process absence!). */
export function inspectProcessBirth(pid: number, controlRoot?: string | null): ProcessBirthInspection {
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    return { identity: null, absent: false, unverified: true };
  }
  const native = resolveNativeInspector(controlRoot);
  if (native) {
    let ev = inspectProcessEvidence(native, pid);
    if (!ev.identity && !ev.absent && ev.failure?.code === 'ETIMEDOUT') {
      // Newly compiled ad-hoc signed Mach-O binaries on macOS can exceed 1500ms on first
      // exec while syspolicyd/AMFI validates the binary; retry once now that it is warmed.
      ev = inspectProcessEvidence(native, pid);
    }
    if (ev.identity) {
      return {
        identity: {
          pid: ev.identity.pid,
          ppid: ev.identity.ppid,
          pgid: ev.identity.pgid,
          boot_id: ev.identity.boot_id,
          start_sec: ev.identity.start_sec,
          start_usec: ev.identity.start_usec,
          source: 'attempt_supervisor',
        },
        absent: false,
        unverified: false,
      };
    }
    if (ev.absent) {
      return { identity: null, absent: true, unverified: false };
    }
    return { identity: null, absent: false, unverified: true };
  }
  if (prepareInProcessProcessBirthInspector(controlRoot)) {
    const inProc = inspectProcessBirthInProcessSync(pid);
    if (inProc !== null) {
      return inProc;
    }
  }
  return inspectViaPs(pid);
}

export function matchesPersistedProcessIdentity(
  observed: PersistedProcessIdentity | null,
  saved: PersistedProcessIdentity,
): boolean {
  if (!observed) return false;
  // Never downgrade cross-source comparisons (e.g. kernel birth identity vs second-only ps_lstart).
  if (observed.source !== saved.source) return false;
  if (observed.source === 'attempt_supervisor') {
    return sameProcess(observed, saved);
  }
  if (observed.source === 'linux_proc_stat') {
    if (
      typeof observed.start_ticks !== 'string' ||
      typeof saved.start_ticks !== 'string' ||
      !/^[0-9]+$/.test(observed.start_ticks) ||
      !/^[0-9]+$/.test(saved.start_ticks)
    ) {
      return false;
    }
    return (
      observed.pid === saved.pid &&
      observed.boot_id.toLowerCase() === saved.boot_id.toLowerCase() &&
      observed.start_ticks === saved.start_ticks
    );
  }
  return (
    observed.pid === saved.pid &&
    observed.boot_id.toLowerCase() === saved.boot_id.toLowerCase() &&
    observed.start_sec === saved.start_sec &&
    observed.start_usec === saved.start_usec
  );
}

/** Conservative owner-liveness check strictly for anti-reclaim / anti-interrupt guards
 * (`isLockRecordOwnerAlive`, `isQualificationOwnerAlive`, `isUpgradeRecordOwnerAlive`) — NEVER for formal write-fence lease admission!
 * - When `observed.source === saved.source`: uses exact `matchesPersistedProcessIdentity`.
 * - When `observed.source !== saved.source` (e.g. a legacy restore/qualification process persisted
 *   `ps_lstart` while the current binary observes `linux_proc_stat` or `attempt_supervisor` on the
 *   same live PID): returns `false` if `pid` or `boot_id` differs OR `|observed.start_sec - saved.start_sec| > 5s`,
 *   and conservatively returns `true` on the same live PID + boot session within `<= 5s` so an active lock is NEVER reclaimed! */
export function isPersistedOwnerPotentiallyAlive(
  observed: PersistedProcessIdentity | null,
  saved: PersistedProcessIdentity,
): boolean {
  if (!observed) return false;
  if (observed.pid !== saved.pid) return false;
  if (observed.boot_id.toLowerCase() !== saved.boot_id.toLowerCase()) return false;
  if (observed.source === saved.source) {
    return matchesPersistedProcessIdentity(observed, saved);
  }
  if (/^[0-9]+$/.test(observed.start_sec) && /^[0-9]+$/.test(saved.start_sec)) {
    const obsSec = BigInt(observed.start_sec);
    const savedSec = BigInt(saved.start_sec);
    const diff = obsSec >= savedSec ? obsSec - savedSec : savedSec - obsSec;
    // Across distinct OS inspection sources (e.g. attempt_supervisor vs ps_lstart or linux_proc_stat
    // vs ps_lstart), the same process's start_sec agrees within <=1-2s. A gap >5s proves PID reuse
    // while keeping close timings conservatively fail-closed.
    if (diff > 5n) return false;
  }
  return true;
}

export function isProcessGroupAlive(pgid: number): boolean {
  if (!Number.isSafeInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return Boolean(err && typeof err === 'object' && 'code' in err && (err as { code?: string }).code === 'EPERM');
  }
}
