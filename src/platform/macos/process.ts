import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimeJsExecEnv, runtimeJsExecPrefixArgs, type NativeProcessIdentity } from '../contracts/process.ts';
import { privateDirectory, readPrivate, writeDurable } from './files.ts';

interface BuildManifest { version: number; platform: string; architecture: string; source_sha256: string; executable_sha256: string }
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
/** Source builds are scoped to this installation; packaging installs these same verified bytes. */
export function supervisorExecutable(controlRoot: string, allowBuild = false): string {
  privateDirectory(controlRoot);
  if (process.platform !== 'darwin') throw new Error('Native supervision unavailable');
  const nativeRoot = join(controlRoot, 'native');
  if (!existsSync(nativeRoot)) {
    if (!allowBuild) throw new Error('Native supervisor is not installed');
    mkdirSync(nativeRoot, { mode: 0o700 });
  }
  privateDirectory(nativeRoot);
  const executable = join(nativeRoot, 'attempt-supervisor');
  if (!existsSync(executable)) {
    if (!allowBuild) throw new Error('Native supervisor is not installed');
    execFileSync(process.execPath, [
      ...runtimeJsExecPrefixArgs(),
      fileURLToPath(new URL('../../../scripts/build-macos-supervisor.mjs', import.meta.url)), '--output', executable,
    ], { env: runtimeJsExecEnv(), stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 });
  }
  privateDirectory(join(controlRoot, 'native'));
  const stat = lstatSync(executable);
  const manifest = readPrivate<BuildManifest>(executable + '.manifest.json');
  const source = fileURLToPath(new URL('../../../src/platform/macos/attempt-supervisor.c', import.meta.url));
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) ||
      manifest.version !== 1 || manifest.platform !== 'darwin' || manifest.architecture !== process.arch ||
      manifest.source_sha256 !== hash(readFileSync(source)) || manifest.executable_sha256 !== hash(readFileSync(executable))) {
    throw new Error('Supervisor source/executable attestation mismatch');
  }
  return executable;
}

/** Source-attested Darwin Node-API in-process kernel process inspector (`proc-inspector.node`).
 * MUST ONLY be built/resolved OUTSIDE any SQLite write lock; once loaded via `process.dlopen`,
 * subsequent in-process `proc_pidinfo` calls inside `BEGIN IMMEDIATE` spawn zero subprocesses. */
export function procInspectorAddonPath(controlRoot: string, allowBuild = false): string {
  privateDirectory(controlRoot);
  if (process.platform !== 'darwin') throw new Error('Native proc inspector unavailable');
  const nativeRoot = join(controlRoot, 'native');
  if (!existsSync(nativeRoot)) {
    if (!allowBuild) throw new Error('Native proc inspector is not installed');
    mkdirSync(nativeRoot, { mode: 0o700 });
  }
  privateDirectory(nativeRoot);
  const source = fileURLToPath(new URL('../../../src/platform/macos/proc-inspector-napi.c', import.meta.url));
  if (!existsSync(source)) {
    throw new Error('Native proc inspector C source is unavailable');
  }
  const expectedSourceHash = hash(readFileSync(source));
  const addonPath = join(nativeRoot, 'proc-inspector.node');
  const manifestPath = addonPath + '.manifest.json';

  const verifyAttestation = (): string => {
    privateDirectory(nativeRoot);
    const st = lstatSync(addonPath);
    const manifest = readPrivate<BuildManifest>(manifestPath);
    if (
      !st.isFile() ||
      st.isSymbolicLink() ||
      st.uid !== process.getuid?.() ||
      (st.mode & 0o077) !== 0 ||
      manifest.version !== 1 ||
      manifest.platform !== 'darwin' ||
      manifest.architecture !== process.arch ||
      manifest.source_sha256 !== expectedSourceHash ||
      manifest.executable_sha256 !== hash(readFileSync(addonPath))
    ) {
      throw new Error('Proc inspector source/executable attestation mismatch');
    }
    return addonPath;
  };

  try {
    if (existsSync(addonPath) && existsSync(manifestPath)) {
      return verifyAttestation();
    }
  } catch (err) {
    if (!allowBuild) throw err;
  }

  if (!allowBuild) {
    throw new Error('Native proc inspector is not installed');
  }

  const lockPath = join(nativeRoot, '.proc-inspector-build.lock');
  let lockFd: number | null = null;
  for (let wait = 0; wait < 200; wait++) {
    try {
      lockFd = openSync(lockPath, 'wx', 0o600);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code !== 'EEXIST') throw err;
      const arr = new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(arr, 0, 0, 25);
    }
  }
  if (lockFd === null) {
    throw new Error('Timed out waiting for proc inspector build lock');
  }

  const stageDir = join(nativeRoot, `.tmp-proc-insp-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    try {
      if (existsSync(addonPath) && existsSync(manifestPath)) {
        return verifyAttestation();
      }
    } catch {
      // Stale or mismatched build from an older source hash: rebuild cleanly under exclusive lock.
    }
    mkdirSync(stageDir, { mode: 0o700 });
    const stagedBin = join(stageDir, 'proc-inspector.node');
    const stagedManifest = stagedBin + '.manifest.json';
    const buildScript = fileURLToPath(new URL('../../../scripts/build-macos-supervisor.mjs', import.meta.url));
    if (existsSync(buildScript)) {
      execFileSync(process.execPath, [...runtimeJsExecPrefixArgs(), buildScript, '--inspector-output', stagedBin], {
        env: runtimeJsExecEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60000,
      });
    } else {
      execFileSync(
        '/usr/bin/clang',
        [
          '-std=c11',
          '-O2',
          '-Wall',
          '-Wextra',
          '-Werror',
          '-D_DARWIN_C_SOURCE',
          '-fPIC',
          '-shared',
          '-undefined',
          'dynamic_lookup',
          source,
          '-lproc',
          '-o',
          stagedBin,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 },
      );
      chmodSync(stagedBin, 0o700);
      const stagedSha = hash(readFileSync(stagedBin));
      const mfd = openSync(stagedManifest, 'w', 0o600);
      try {
        writeFileSync(
          mfd,
          JSON.stringify({
            version: 1,
            platform: 'darwin',
            architecture: process.arch,
            source_sha256: expectedSourceHash,
            executable_sha256: stagedSha,
          }) + '\n',
        );
        fsyncSync(mfd);
      } finally {
        closeSync(mfd);
      }
    }
    renameSync(stagedBin, addonPath);
    renameSync(stagedManifest, manifestPath);
    const dirFd = openSync(nativeRoot, 'r');
    try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
    return verifyAttestation();
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
    try { closeSync(lockFd); } catch { /* ignore */ }
    rmSync(lockPath, { force: true });
  }
}
/** Small private originals, never returned in health, discovery or a model response. */
export function launchDiagnostic(root: string, instance: string, source: string, stage: string,
  details: unknown): void {
  if (!/^[0-9a-f-]{36}$/.test(instance) || !/^[a-z-]{1,40}$/.test(source)) throw new Error('Invalid diagnostic identity');
  privateDirectory(root);
  const path = join(root, 'service-launch-' + instance + '.' + source + '.json');
  // Each source has one immutable record per launch. Never replace an earlier cause.
  if (existsSync(path)) return;
  const encoded = Buffer.from(JSON.stringify(details ?? null));
  const retained = encoded.length <= 16384 ? details : {
    truncated: true, original_bytes: encoded.length, original_prefix: encoded.subarray(0, 16384).toString('utf8'),
  };
  try {
    writeDurable(path, { version: 1, instance_id: instance, observer_pid: process.pid,
      stage: stage.slice(0, 128), observed_at: new Date().toISOString(), details: retained }, true);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
}
export function errorEvidence(error: unknown) {
  const e = error as { message?: unknown; code?: unknown; errno?: unknown; syscall?: unknown;
    status?: unknown; signal?: unknown; stdout?: unknown; stderr?: unknown } | null;
  const bounded = (value: unknown) => value === undefined || value === null ? null : String(value).slice(0, 2048);
  return { message: bounded(e?.message ?? error), code: bounded(e?.code), errno: bounded(e?.errno),
    syscall: bounded(e?.syscall), exit_code: typeof e?.status === 'number' ? e.status : null,
    signal: bounded(e?.signal), stdout: bounded(e?.stdout), stderr: bounded(e?.stderr) };
}

export interface ProcessInspection {
  identity: NativeProcessIdentity | null;
  failure: ReturnType<typeof errorEvidence> | null;
  absent: boolean;
}
export interface IdentityReader {
  ready: Promise<void>;
  inspect(pid: number, timeoutMs: number): Promise<ProcessInspection>;
  isOpen(): boolean;
  close(): Promise<void>;
}
/** One private native reader per cold launch, including its sole permitted reread.
 * Readiness and all requests consume the caller's original monotonic deadline.
 * A late response is consumed only under its original request ID; it cannot
 * answer a newer request. Neither EOF nor a partial identity proves ownership. */
export function prepareIdentityReader(executable: string, deadline: number): IdentityReader {
  if (!Number.isFinite(deadline) || deadline <= performance.now()) throw new Error('Identity reader deadline expired');
  const nonce = randomBytes(32).toString('hex');
  const child = spawn(executable, ['--identity-reader', nonce], { stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '', stderr = '', boot: string | undefined;
  let closed = false, closing = false, fatal: unknown, target: number | undefined, sequence = 0;
  let expired: number | undefined;
  let pending: { id: number; pid: number; until: number; timer: ReturnType<typeof setTimeout>;
    resolve: (value: ProcessInspection) => void } | undefined;
  let readyDone = false;
  let readyResolve!: () => void, readyReject!: (error: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  let reaped!: () => void;
  const exit = new Promise<void>(resolve => { reaped = resolve; });
  const failure = (error: unknown): ProcessInspection => ({
    identity: null, absent: false,
    failure: errorEvidence(Object.assign(new Error(String((error as Error)?.message ?? error)), error,
      { stdout: buffer, stderr, status: child.exitCode, signal: child.signalCode })),
  });
  const finish = (value: ProcessInspection) => {
    const request = pending;
    pending = undefined;
    if (request) { clearTimeout(request.timer); request.resolve(value); }
  };
  const breakReader = (error: unknown) => {
    fatal ??= error;
    if (!readyDone) { readyDone = true; clearTimeout(readyTimer); readyReject(Object.assign(new Error(String((error as Error)?.message ?? error)), error,
      { stdout: buffer, stderr })); }
    finish(failure(fatal));
  };
  const readyTimer = setTimeout(() => breakReader(Object.assign(
    new Error('Identity reader readiness deadline expired'), { code: 'ETIMEDOUT' })),
  Math.max(1, Math.floor(deadline - performance.now())));
  const validIdentity = (value: NativeProcessIdentity | null, pid: number): value is NativeProcessIdentity =>
    !!value && value.pid === pid && value.boot_id === boot &&
    Number.isSafeInteger(value.ppid) && value.ppid >= 0 &&
    Number.isSafeInteger(value.pgid) && value.pgid > 1 &&
    typeof value.start_sec === 'string' && /^[0-9]+$/.test(value.start_sec) && BigInt(value.start_sec) > 0n &&
    typeof value.start_usec === 'string' && /^[0-9]+$/.test(value.start_usec) && BigInt(value.start_usec) < 1000000n;
  child.once('error', breakReader);
  child.stdin.on('error', breakReader);
  child.stdout.on('error', breakReader);
  child.stderr.on('error', breakReader);
  child.once('close', () => {
    closed = true;
    if (!closing) breakReader(new Error('Identity reader exited before close'));
    reaped();
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(0, 8192);
    breakReader(new Error('Identity reader diagnostic output'));
  });
  child.stdout.on('data', (chunk: string) => {
    if (closing || fatal) return;
    buffer += chunk;
    if (Buffer.byteLength(buffer) > 8192) { breakReader(new Error('Identity reader output bound')); return; }
    for (;;) {
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      // Preserve a malformed or uncorrelated original in the failure evidence.
      const line = buffer.slice(0, end);
      try {
        const reply = JSON.parse(line);
        if (!reply || reply.version !== 1 || reply.nonce !== nonce || reply.reader_pid !== child.pid ||
            !Number.isSafeInteger(child.pid) || child.pid! <= 1) throw new Error('Uncorrelated identity reader response');
        if (!readyDone) {
          if (reply.kind !== 'ready' || typeof reply.boot_id !== 'string' ||
              !/^[a-f0-9-]{36}$/.test(reply.boot_id) || performance.now() >= deadline) {
            throw new Error('Invalid identity reader readiness');
          }
          boot = reply.boot_id;
          readyDone = true; clearTimeout(readyTimer); readyResolve();
        } else {
          if (!boot || reply.kind !== 'identity' || reply.pid !== target ||
              !Number.isSafeInteger(reply.request_id) ||
              !(reply.errno === 0 ? validIdentity(reply.identity, reply.pid) :
                Number.isSafeInteger(reply.errno) && reply.errno > 0 && reply.identity === null)) {
            throw new Error('Invalid identity reader observation');
          }
          if (reply.request_id === expired) {
            expired = undefined; // Late original, never permission for the reread.
          } else if (pending && reply.request_id === pending.id && reply.pid === pending.pid) {
            if (performance.now() >= pending.until) {
              expired = pending.id;
              finish(failure(Object.assign(new Error('Identity read deadline expired'), { code: 'ETIMEDOUT' })));
            } else if (reply.errno === 0) {
              finish({ identity: reply.identity, failure: null, absent: false });
            } else {
              finish({ identity: null, absent: reply.errno === 3,
                failure: errorEvidence({ message: 'Native identity inspection failed', errno: reply.errno, stdout: line }) });
            }
          } else throw new Error('Unexpected identity reader request ID');
        }
        buffer = buffer.slice(end + 1);
      } catch (error) { breakReader(error); return; }
    }
  });
  return {
    ready,
    async inspect(pid, timeoutMs) {
      await ready;
      if (fatal || closing || closed) return failure(fatal ?? new Error('Identity reader closed'));
      if (pending || sequence >= 2 || !Number.isSafeInteger(pid) || pid <= 1 ||
          (target !== undefined && target !== pid) || !Number.isSafeInteger(timeoutMs) ||
          timeoutMs <= 0 || timeoutMs > 1500) return failure(new Error('Invalid identity reader request'));
      const remaining = Math.min(timeoutMs, Math.floor(deadline - performance.now()));
      if (remaining <= 0) return failure(Object.assign(new Error('Identity reader deadline expired'), { code: 'ETIMEDOUT' }));
      target = pid;
      const id = ++sequence;
      return new Promise<ProcessInspection>(resolve => {
        const until = Math.min(deadline, performance.now() + remaining);
        const timer = setTimeout(() => {
          expired = id;
          finish(failure(Object.assign(new Error('Identity read timed out'), { code: 'ETIMEDOUT' })));
          // A partial original cannot be silently completed by a second read.
          if (buffer || stderr) fatal = new Error('Incomplete identity reader observation');
        }, remaining);
        pending = { id, pid, until, timer, resolve };
        child.stdin.write(id + ' ' + pid + '\n', error => { if (error) breakReader(error); });
      });
    },
    isOpen() { return !!boot && !fatal && !closing && !closed && !buffer && !stderr &&
      child.exitCode === null && child.signalCode === null && !child.killed; },
    async close() {
      if (!closing) {
        closing = true;
        breakReader(new Error('Identity reader closed'));
        child.stdin.destroy();
        // This child is our unreaped reader, never a discovered PID. SIGKILL
        // also bounds cleanup when a native inspection or protocol read stalls.
        if (!closed) child.kill('SIGKILL');
        child.stdout.destroy(); child.stderr.destroy();
      }
      await exit; // No outcome leaves a reader or unreaped child behind.
    },
  };
}

export function inspectProcessEvidence(executable: string, pid: number, timeoutMs = 1500): {
  identity: NativeProcessIdentity | null; failure: ReturnType<typeof errorEvidence> | null; absent: boolean;
} {
  try {
    if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('Invalid process ID');
    // Callers may shorten a read to fit an existing deadline, never extend it.
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 1500) throw new Error('Invalid inspection timeout');
    const value = JSON.parse(execFileSync(executable, ['--inspect', String(pid)], {
      encoding: 'utf8', timeout: timeoutMs, maxBuffer: 8192, stdio: ['ignore', 'pipe', 'pipe'],
    })) as NativeProcessIdentity;
    if (value.pid !== pid || !Number.isSafeInteger(value.ppid) || !Number.isSafeInteger(value.pgid) ||
        value.ppid < 0 || value.pgid <= 1 || typeof value.boot_id !== 'string' || !value.boot_id ||
        typeof value.start_sec !== 'string' || typeof value.start_usec !== 'string' ||
        !/^[0-9]+$/.test(value.start_sec) || !/^[0-9]+$/.test(value.start_usec)) {
      throw new Error('Invalid native process identity');
    }
    return { identity: value, failure: null, absent: false };
  } catch (error) {
    const failure = errorEvidence(error);
    // The source-verified Darwin helper reports ESRCH (3) for an absent or
    // zombie process. Generic exit failures, EPERM, partial output and timeouts
    // cannot establish absence and must not release an existing service lease.
    const absent = failure.code === null && failure.exit_code === 1 && failure.signal === null &&
      failure.stdout === '' && failure.stderr === 'process birth inspection failed: pid=' + pid + ' errno=3\n';
    return { identity: null, failure, absent };
  }
}
export function inspectProcess(executable: string, pid: number): NativeProcessIdentity | null {
  return inspectProcessEvidence(executable, pid).identity;
}
export function sameProcess(left: NativeProcessIdentity | null, right: Pick<NativeProcessIdentity, 'pid' | 'boot_id' | 'start_sec' | 'start_usec'>): boolean {
  return !!left && left.pid === right.pid && left.boot_id === right.boot_id &&
    left.start_sec === right.start_sec && left.start_usec === right.start_usec;
}
export function nativeClock(executable: string): { boot_id: string; ticks: string; numer: number; denom: number } {
  return JSON.parse(execFileSync(executable, ['--clock'], { encoding: 'utf8', timeout: 1500 }));
}
