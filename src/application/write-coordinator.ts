// Shared single-writer coordination lock across the formal daemon, recovery reconcilers,
// service-lifecycle transitions, and local stdio MCP server using `BEGIN IMMEDIATE` on
// `<controlRoot>/service-state.sqlite`.
// Fixed deadlock-free lock order across all writers:
//   1. service-state.sqlite (BEGIN IMMEDIATE)
//   2. project state.sqlite (BEGIN IMMEDIATE)
//   3. control control.sqlite (BEGIN IMMEDIATE)
// Uses AsyncLocalStorage with revocable active-lease tokens so ONLY live nested calls inside
// an active lock execution context reenter (delayed descendants spawned inside a lock see
// `lease.active === false` after lock release and MUST re-acquire the lock via FIFO!).
// Unrelated concurrent async tasks in the same process serialize strictly in FIFO order, and
// unrelated synchronous callers contending with an active in-process async lock fail fast with
// `CONFLICT / IN_PROCESS_WRITE_LOCK_CONTENDED` instead of stalling the single-threaded event loop
// until SQLite `busyTimeoutMs` throws `database is locked`.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { resolveExistingPathPosixOrder } from '../host/shared/trusted-paths.ts';
import { ProtocolError } from '../protocol/errors.ts';
import { openCompatSqlite } from '../storage/sqlite-compat.ts';

export interface VerifiedControlPlaneFence {
  readonly serviceInstanceId: string;
  readonly leaseKey: string;
}

interface ActiveControlPlaneLease {
  active: boolean;
  verifiedFence?: VerifiedControlPlaneFence;
}

const heldLocksStorage = new AsyncLocalStorage<ReadonlyMap<string, ActiveControlPlaneLease>>();
const inProcessQueueTail = new Map<string, Promise<void>>();
const inProcessAsyncLockCount = new Map<string, number>();

export interface WriteCoordinatorOptions {
  readonly busyTimeoutMs?: number;
}

export function isControlPlaneLockHeldInCurrentContext(realSvcPath: string): boolean {
  const lease = heldLocksStorage.getStore()?.get(realSvcPath);
  return lease !== undefined && lease.active === true;
}

export function isAnyControlPlaneLockHeldInCurrentContext(): boolean {
  const store = heldLocksStorage.getStore();
  if (store === undefined) return false;
  for (const lease of store.values()) {
    if (lease.active === true) {
      return true;
    }
  }
  return false;
}

export function getVerifiedControlPlaneFenceInCurrentContext(
  realSvcPath: string,
): VerifiedControlPlaneFence | null {
  const lease = heldLocksStorage.getStore()?.get(realSvcPath);
  if (lease === undefined || lease.active !== true || lease.verifiedFence === undefined) {
    return null;
  }
  return lease.verifiedFence;
}

function isHeldInCurrentContext(realSvcPath: string): boolean {
  return isControlPlaneLockHeldInCurrentContext(realSvcPath);
}

function childContextMap(
  realSvcPath: string,
  lease: ActiveControlPlaneLease,
): ReadonlyMap<string, ActiveControlPlaneLease> {
  const prev = heldLocksStorage.getStore();
  const next = new Map<string, ActiveControlPlaneLease>();
  if (prev !== undefined) {
    for (const [k, existingLease] of prev.entries()) {
      if (existingLease.active) {
        next.set(k, existingLease);
      }
    }
  }
  next.set(realSvcPath, lease);
  return next;
}

function incrementAsyncLockCount(realSvcPath: string): void {
  inProcessAsyncLockCount.set(realSvcPath, (inProcessAsyncLockCount.get(realSvcPath) ?? 0) + 1);
}

function decrementAsyncLockCount(realSvcPath: string): void {
  const next = (inProcessAsyncLockCount.get(realSvcPath) ?? 1) - 1;
  if (next <= 0) {
    inProcessAsyncLockCount.delete(realSvcPath);
  } else {
    inProcessAsyncLockCount.set(realSvcPath, next);
  }
}

/** Serialize unrelated concurrent async tasks within the same process in strict FIFO order
 * so a yielded async lock holder NEVER shares reentrancy with an unrelated concurrent task. */
export async function withInProcessControlPlaneSlot<T>(
  realSvcPath: string,
  fn: () => Promise<T>,
): Promise<T> {
  if (isHeldInCurrentContext(realSvcPath)) {
    return await fn();
  }
  const prior = inProcessQueueTail.get(realSvcPath) ?? Promise.resolve();
  let releaseSlot!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseSlot = resolve;
  });
  const chained = prior.then(() => current);
  inProcessQueueTail.set(realSvcPath, chained);
  await prior;
  try {
    return await fn();
  } finally {
    releaseSlot();
    if (inProcessQueueTail.get(realSvcPath) === chained) {
      inProcessQueueTail.delete(realSvcPath);
    }
  }
}

/** Internal helper for callers (such as `withFormalServiceWriteFence`) that already hold
 * `BEGIN IMMEDIATE` on `realSvcPath` so nested calls to `withControlPlaneWriteLock` on the
 * SAME active async execution context remain cleanly reentrant while revoking the lease
 * deterministically in `finally` before transaction rollback/close. */
export async function runWithMarkedControlPlaneLock<T>(
  realSvcPath: string,
  fn: () => Promise<T>,
  options?: { readonly verifiedFence?: VerifiedControlPlaneFence },
): Promise<T> {
  if (isHeldInCurrentContext(realSvcPath)) {
    return await fn();
  }
  const lease: ActiveControlPlaneLease =
    options?.verifiedFence !== undefined
      ? { active: true, verifiedFence: options.verifiedFence }
      : { active: true };
  incrementAsyncLockCount(realSvcPath);
  try {
    return await heldLocksStorage.run(childContextMap(realSvcPath, lease), fn);
  } finally {
    lease.active = false;
    decrementAsyncLockCount(realSvcPath);
  }
}

function resolveServiceStatePath(controlRoot: string | null | undefined): string | null {
  if (!controlRoot || !controlRoot.trim()) return null;
  const svcPath = join(controlRoot, 'service-state.sqlite');
  if (!existsSync(svcPath)) return null;
  const st = lstatSync(svcPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new ProtocolError(
      'PROJECT_UNAVAILABLE',
      'Refusing symlinked or non-regular service-state.sqlite for write coordination.',
      'SERVICE_STATE_INVALID',
    );
  }
  return resolveExistingPathPosixOrder(svcPath);
}

/** Acquire the shared `service-state.sqlite` `BEGIN IMMEDIATE` coordination lock around a
 * synchronous control-plane / dual-DB write critical section. Reentrant ONLY within an active
 * `AsyncLocalStorage` lease on the same execution context; fails fast if an unrelated async
 * task in the same process currently holds `BEGIN IMMEDIATE`. */
export function withControlPlaneWriteLock<T>(
  controlRoot: string | null | undefined,
  fn: () => T,
  opts?: WriteCoordinatorOptions,
): T {
  const realSvcPath = resolveServiceStatePath(controlRoot);
  if (realSvcPath === null) {
    return fn();
  }
  if (isHeldInCurrentContext(realSvcPath)) {
    return fn();
  }
  if ((inProcessAsyncLockCount.get(realSvcPath) ?? 0) > 0) {
    throw new ProtocolError(
      'CONFLICT',
      'Control-plane write lock is held by another active async task in this process; use withControlPlaneWriteLockAsync to serialize via the FIFO queue.',
      'IN_PROCESS_WRITE_LOCK_CONTENDED',
    );
  }

  let svcDb: Database.Database | null = null;
  let txOpen = false;
  const lease: ActiveControlPlaneLease = { active: true };
  try {
    svcDb = openCompatSqlite(realSvcPath, {
      readonly: false,
      busyTimeoutMs: opts?.busyTimeoutMs ?? 3000,
    });
    svcDb.exec('BEGIN IMMEDIATE');
    txOpen = true;
    return heldLocksStorage.run(childContextMap(realSvcPath, lease), fn);
  } finally {
    lease.active = false;
    if (txOpen) {
      try {
        svcDb?.exec('ROLLBACK');
      } catch {
        // Ignore rollback errors on closed handle.
      }
    }
    if (svcDb !== null) {
      try {
        svcDb.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
}

/** Acquire the shared `service-state.sqlite` `BEGIN IMMEDIATE` coordination lock around a short
 * async control-plane / dual-DB write critical section (NEVER hold across subprocess/network waits!).
 * Reentrant ONLY within an active `AsyncLocalStorage` lease; unrelated concurrent async tasks in
 * the same process serialize strictly via the per-path FIFO queue. */
export async function withControlPlaneWriteLockAsync<T>(
  controlRoot: string | null | undefined,
  fn: () => Promise<T>,
  opts?: WriteCoordinatorOptions,
): Promise<T> {
  const realSvcPath = resolveServiceStatePath(controlRoot);
  if (realSvcPath === null) {
    return await fn();
  }
  if (isHeldInCurrentContext(realSvcPath)) {
    return await fn();
  }

  return await withInProcessControlPlaneSlot(realSvcPath, async () => {
    let svcDb: Database.Database | null = null;
    let txOpen = false;
    const lease: ActiveControlPlaneLease = { active: true };
    incrementAsyncLockCount(realSvcPath);
    try {
      svcDb = openCompatSqlite(realSvcPath, {
        readonly: false,
        busyTimeoutMs: opts?.busyTimeoutMs ?? 3000,
      });
      svcDb.exec('BEGIN IMMEDIATE');
      txOpen = true;
      return await heldLocksStorage.run(childContextMap(realSvcPath, lease), fn);
    } finally {
      lease.active = false;
      if (txOpen) {
        try {
          svcDb?.exec('ROLLBACK');
        } catch {
          // Ignore rollback errors on closed handle.
        }
      }
      if (svcDb !== null) {
        try {
          svcDb.close();
        } catch {
          // Ignore close errors.
        }
      }
      decrementAsyncLockCount(realSvcPath);
    }
  });
}
