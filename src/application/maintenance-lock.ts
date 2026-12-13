import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveExistingPathPosixOrder } from '../host/shared/trusted-paths.ts';
import { ProtocolError } from '../protocol/errors.ts';
import {
  inspectProcessBirth,
  isPersistedOwnerPotentiallyAlive,
  isValidPersistedProcessIdentity,
  type PersistedProcessIdentity,
} from './process-identity.ts';

export const RESTORE_MAINTENANCE_LOCK_FILENAME = '.restore-maintenance.lock';
export const PROJECT_RESTORE_LOCK_FILENAME = '.milestone-flow.restore-maintenance.lock';

export interface RestoreMaintenanceLockRecord {
  version: 1;
  operation: 'offline_restore';
  restore_id: string;
  pid: number;
  process_identity: PersistedProcessIdentity | null;
  acquired_at: string;
  control_root: string | null;
  project_roots: string[];
}

export interface RestoreMaintenanceLockHandle {
  lock_path: string;
  restore_id: string;
  release: () => void;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === 'EPERM';
  }
}

function sleepSyncMs(ms: number): void {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

/** Verify whether the process described by a persisted maintenance lock/guard record is still the
 * exact same live process (reusing upgrade lock's process birth identity + recycled-PID guard). */
export function isLockRecordOwnerAlive(
  record: { pid?: unknown; process_identity?: unknown; acquired_at?: unknown; started_at?: unknown } | null | undefined,
  controlRoot: string | null = null,
): boolean {
  if (!record || typeof record !== 'object') return false;
  const pid = record.pid;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 1) return false;
  if (pid === process.pid) return true;

  if (isValidPersistedProcessIdentity(record.process_identity)) {
    const obs = inspectProcessBirth(record.process_identity.pid, controlRoot);
    if (obs.absent) return false;
    if (obs.unverified) return isPidAlive(record.process_identity.pid);
    return Boolean(obs.identity && isPersistedOwnerPotentiallyAlive(obs.identity, record.process_identity));
  }

  const obs = inspectProcessBirth(pid, controlRoot);
  if (obs.absent) return false;
  if (obs.identity) {
    const recordedTs = record.acquired_at ?? record.started_at ?? null;
    const recordedMs = typeof recordedTs === 'string' ? Date.parse(recordedTs) : Number.NaN;
    if (Number.isFinite(recordedMs)) {
      const procStartMs =
        Number(obs.identity.start_sec) * 1000 + Math.floor(Number(obs.identity.start_usec) / 1000);
      if (Number.isFinite(procStartMs) && procStartMs > recordedMs + 2000) {
        return false;
      }
    }
    return true;
  }
  return isPidAlive(pid);
}

export function restoreMaintenanceLockPath(
  controlRoot: string | null | undefined,
  projectRoot?: string | null,
): string | null {
  if (controlRoot && existsSync(controlRoot)) {
    return join(resolveExistingPathPosixOrder(controlRoot), RESTORE_MAINTENANCE_LOCK_FILENAME);
  }
  if (projectRoot && existsSync(projectRoot)) {
    return join(resolveExistingPathPosixOrder(projectRoot), PROJECT_RESTORE_LOCK_FILENAME);
  }
  return null;
}

function readLockRecordWithSettle(lockPath: string): RestoreMaintenanceLockRecord | null {
  if (!existsSync(lockPath)) return null;
  for (let probe = 0; probe < 4; probe++) {
    try {
      const raw = readFileSync(lockPath, 'utf8');
      if (raw.trim().length > 0) {
        const parsed = JSON.parse(raw) as RestoreMaintenanceLockRecord;
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch {
      /* brief settle retry */
    }
    if (probe < 3) sleepSyncMs(25);
  }
  return null;
}

function tryReclaimStaleLock(lockPath: string, controlRoot: string | null): boolean {
  let observedIno: number | null = null;
  try {
    observedIno = lstatSync(lockPath).ino;
  } catch {
    return true;
  }

  const selfIdentity = inspectProcessBirth(process.pid, controlRoot).identity;
  const reclaimGuard = `${lockPath}.reclaiming`;
  let acquiredGuard = false;
  try {
    try {
      const gfd = openSync(reclaimGuard, 'wx', 0o600);
      try {
        writeFileSync(
          gfd,
          JSON.stringify({
            pid: process.pid,
            process_identity: selfIdentity,
            acquired_at: new Date().toISOString(),
          }) + '\n',
        );
        fsyncSync(gfd);
      } finally {
        closeSync(gfd);
      }
      acquiredGuard = true;
    } catch (gerr) {
      if ((gerr as NodeJS.ErrnoException | null)?.code !== 'EEXIST') throw gerr;
      // Check if existing reclaim guard belongs to a dead process
      let guardAlive = true;
      try {
        const gRec = JSON.parse(readFileSync(reclaimGuard, 'utf8')) as Record<string, unknown>;
        if (!isLockRecordOwnerAlive(gRec, controlRoot)) guardAlive = false;
      } catch {
        guardAlive = false;
      }
      if (guardAlive) return false;
      try {
        rmSync(reclaimGuard, { force: true });
      } catch { /* ignore */ }
      return false;
    }

    let currentIno: number | null = null;
    try {
      currentIno = lstatSync(lockPath).ino;
    } catch {
      return true;
    }
    if (currentIno !== observedIno) return false;

    const owner = readLockRecordWithSettle(lockPath);
    if (owner && isLockRecordOwnerAlive(owner, controlRoot)) {
      return false;
    }
    const staleTmp = `${lockPath}.stale-${process.pid}-${randomUUID().slice(0, 8)}`;
    try {
      renameSync(lockPath, staleTmp);
      rmSync(staleTmp, { force: true });
    } catch {
      try {
        rmSync(lockPath, { force: true });
      } catch { /* ignore */ }
    }
    return true;
  } finally {
    if (acquiredGuard) {
      try {
        rmSync(reclaimGuard, { force: true });
      } catch { /* ignore */ }
    }
  }
}

/** Acquire exclusive installation-level restore maintenance lock via atomic tmp + fsync + link(2).
 * Rejects immediately with `MAINTENANCE_ACTIVE` if another live process holds the lock; reclaims
 * stale locks left by crashed/SIGKILLed processes cleanly. */
export function acquireRestoreMaintenanceLock(input: {
  controlRoot: string | null;
  primaryProjectRoot: string;
  projectRoots: readonly string[];
  restoreId: string;
}): RestoreMaintenanceLockHandle {
  const targetDir = input.controlRoot ?? input.primaryProjectRoot;
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const lockPath = restoreMaintenanceLockPath(input.controlRoot, input.primaryProjectRoot);
  if (!lockPath) {
    throw new ProtocolError('PROJECT_UNAVAILABLE', 'Unable to resolve maintenance lock path.');
  }

  const selfIdentity = inspectProcessBirth(process.pid, input.controlRoot).identity;
  const record: RestoreMaintenanceLockRecord = {
    version: 1,
    operation: 'offline_restore',
    restore_id: input.restoreId,
    pid: process.pid,
    process_identity: selfIdentity,
    acquired_at: new Date().toISOString(),
    control_root: input.controlRoot ? resolveExistingPathPosixOrder(input.controlRoot) : null,
    project_roots: input.projectRoots.map((p) => (existsSync(p) ? resolveExistingPathPosixOrder(p) : p)),
  };
  const payload = JSON.stringify(record, null, 2) + '\n';

  for (let attempt = 0; attempt < 4; attempt++) {
    const tmpLock = `${lockPath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
    try {
      const fd = openSync(tmpLock, 'wx', 0o600);
      try {
        writeFileSync(fd, payload);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      linkSync(tmpLock, lockPath);
      rmSync(tmpLock, { force: true });
      const dirFd = openSync(dirname(lockPath), 'r');
      try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
      let released = false;
      return {
        lock_path: lockPath,
        restore_id: input.restoreId,
        release: () => {
          if (released) return;
          released = true;
          try {
            const current = readLockRecordWithSettle(lockPath);
            if (!current || current.restore_id === input.restoreId) {
              rmSync(lockPath, { force: true });
              const dfd = openSync(dirname(lockPath), 'r');
              try { fsyncSync(dfd); } finally { closeSync(dfd); }
            }
          } catch { /* best-effort */ }
        },
      };
    } catch (err) {
      rmSync(tmpLock, { force: true });
      if ((err as NodeJS.ErrnoException | null)?.code !== 'EEXIST') throw err;

      const existing = readLockRecordWithSettle(lockPath);
      if (existing && isLockRecordOwnerAlive(existing, input.controlRoot)) {
        throw new ProtocolError(
          'MAINTENANCE_ACTIVE',
          `Offline restore maintenance lock is currently held by live process pid=${existing.pid} (restore_id=${existing.restore_id}).`,
          'RESTORE_MAINTENANCE_ACTIVE',
        );
      }
      tryReclaimStaleLock(lockPath, input.controlRoot);
    }
  }

  throw new ProtocolError(
    'MAINTENANCE_ACTIVE',
    'Unable to acquire offline restore maintenance lock after contention.',
    'RESTORE_MAINTENANCE_ACTIVE',
  );
}

/** Subprocess-free restore maintenance lock presence check safe for execution INSIDE an active
 * SQLite write lock (`BEGIN IMMEDIATE` / `withFormalServiceWriteFence`). NEVER spawns
 * `attempt-supervisor --inspect` or `ps`, NEVER sleeps, and NEVER reclaims stale lock files.
 * Throws `ProtocolError('FORBIDDEN')` on symlink (including dangling symlink) and
 * `ProtocolError('MAINTENANCE_ACTIVE')` if any restore maintenance lock file exists. */
export function assertNoRestoreMaintenanceLockFilePresentSync(
  controlRoot: string | null | undefined,
  projectRoot?: string | null,
): void {
  const candidates = new Set<string>();
  if (controlRoot && existsSync(controlRoot)) {
    candidates.add(join(resolveExistingPathPosixOrder(controlRoot), RESTORE_MAINTENANCE_LOCK_FILENAME));
  }
  if (projectRoot && existsSync(projectRoot)) {
    candidates.add(join(resolveExistingPathPosixOrder(projectRoot), PROJECT_RESTORE_LOCK_FILENAME));
  }

  for (const lockPath of candidates) {
    let st;
    try {
      st = lstatSync(lockPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        continue;
      }
      throw new ProtocolError(
        'MAINTENANCE_ACTIVE',
        `Unable to inspect restore maintenance lock file: ${err instanceof Error ? err.message : String(err)}`,
        'RESTORE_MAINTENANCE_ACTIVE',
      );
    }
    if (st.isSymbolicLink()) {
      throw new ProtocolError('FORBIDDEN', 'restore_maintenance_lock_symlink_rejected');
    }
    throw new ProtocolError(
      'MAINTENANCE_ACTIVE',
      'Offline restore maintenance lock file is present while holding control-plane write lock; retry outside lock.',
      'RESTORE_MAINTENANCE_ACTIVE',
    );
  }
}

/** Check whether any installation-level or project-level restore maintenance lock is currently held
 * by a live process. Throws `ProtocolError('MAINTENANCE_ACTIVE')` when held by a live holder;
 * cleans up dead-holder stale locks cleanly so callers can safely run recovery/openStores/startService. */
export function assertNoLiveRestoreMaintenanceLock(
  controlRoot: string | null | undefined,
  projectRoot?: string | null,
  options?: { activeRestoreId?: string | null },
): void {
  const candidates = new Set<string>();
  if (controlRoot && existsSync(controlRoot)) {
    candidates.add(join(resolveExistingPathPosixOrder(controlRoot), RESTORE_MAINTENANCE_LOCK_FILENAME));
  }
  if (projectRoot && existsSync(projectRoot)) {
    candidates.add(join(resolveExistingPathPosixOrder(projectRoot), PROJECT_RESTORE_LOCK_FILENAME));
  }

  for (const lockPath of candidates) {
    if (!existsSync(lockPath)) continue;
    if (lstatSync(lockPath).isSymbolicLink()) {
      throw new ProtocolError('FORBIDDEN', 'restore_maintenance_lock_symlink_rejected');
    }
    const rec = readLockRecordWithSettle(lockPath);
    if (rec && options?.activeRestoreId && rec.restore_id === options.activeRestoreId && rec.pid === process.pid) {
      continue;
    }
    if (rec && isLockRecordOwnerAlive(rec, controlRoot ?? null)) {
      throw new ProtocolError(
        'MAINTENANCE_ACTIVE',
        `Offline restore maintenance lock is active (pid=${rec.pid}, restore_id=${rec.restore_id}); wait for restore to finish.`,
        'RESTORE_MAINTENANCE_ACTIVE',
      );
    }
    // Holder has exited (e.g. crashed or SIGKILLed) -> safely reclaim stale lock so recovery can proceed!
    tryReclaimStaleLock(lockPath, controlRoot ?? null);
  }
}
