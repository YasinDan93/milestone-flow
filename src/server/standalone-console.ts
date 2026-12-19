// Cross-OS, zero-native standalone Web UI console & autonomous delivery service for Milestone Flow.
// Runs on Node >=22.18, Bun >=1.3.14, and 5-target Bun single-file compiled binaries using
// built-in node:http (http-compat.ts) and built-in SQLite (sqlite-compat.ts) — zero native addons.
// Purely erasable TypeScript.

import { spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type Database from 'better-sqlite3';
import { AutonomousDeliveryRunner, ensureAutonomousDeliverySchema } from '../application/autonomous-runner.ts';
import {
  decideProjectConfigProposal,
  hasProjectCustomSettings,
  markProjectRemovedFromConsole,
  proposeProjectDefaultConfig,
  readPersistedLocale,
  readProjectConfigProposal,
  readProjectDisplayNames,
  readProjectDisplayOrder,
  readRemovedProjectIds,
  readRuntimeMachineSettings,
  readRuntimeProjectSettings,
  resetProjectOverrideSetting,
  resetProjectReviewSeatOverride,
  restoreProjectToConsole,
  updateMachineDefaultSetting,
  updateMachineReviewSeats,
  updateProjectOverrideSetting,
  updateProjectReviewSeatOverride,
  validateSafeWorkspacePathForRegistration,
  writePersistedLocale,
  writeProjectDisplayOrder,
} from '../application/runtime-settings.ts';
import {
  isProjectDbManualMode,
  isWorkspaceManualModeReadOnly,
  isWorkspaceManualOccupiedReadOnly,
} from '../application/workspace-occupancy.ts';
import { MILESTONE_FLOW_CLI_VERSION } from '../cli/version.ts';
import { defaultMilestoneFlowHome } from '../host/shared/storage-locator.ts';
import { ProtocolError, protocolFailure } from '../protocol/errors.ts';
import { openCompatSqlite } from '../storage/sqlite-compat.ts';
import { authenticate, isLoopback, UI_SESSION_COOKIE_NAME, type Credential } from './auth.ts';
import { createStandaloneHttpApp, type StandaloneHttpApp } from './http-compat.ts';
import { createMultiProjectHub, mountMultiProjectRoutes, type MultiProjectHub } from './multi-project.ts';
import { DELEGABLE_UI_SCOPES } from './multi-project-hub.ts';
import { mountBuiltInWebUi } from './web-ui.ts';

export const STANDALONE_DEFAULT_PORT = 55556;

const STANDALONE_CONTROL_SCOPES: readonly string[] = [
  ...DELEGABLE_UI_SCOPES,
  'project.register',
];

interface StandaloneAuthFile {
  readonly version: 1;
  readonly created_at: string;
  readonly userInstallations: Record<string, Credential>;
}

export interface StandaloneStateFile {
  readonly version: 1;
  readonly instance_id: string;
  readonly pid: number;
  readonly endpoint: string;
  readonly data_dir: string;
  readonly started_at: string;
}

interface StandaloneLockFile {
  readonly version: 1;
  readonly pid: number;
  readonly instance_id: string;
  readonly created_at: string;
}

const ACTIVE_IN_PROCESS_DATA_DIRS = new Map<string, string>();

export function defaultStandaloneDataDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const override = env.MILESTONE_FLOW_STANDALONE_DIR?.trim();
  if (override) return resolve(override);
  return join(resolve(defaultMilestoneFlowHome(env).trim()), 'standalone');
}

function isLowercaseHex(raw: string, minLen: number, maxLen: number): boolean {
  if (raw.length < minLen || raw.length > maxLen) return false;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    const isDigit = code >= 0x30 && code <= 0x39;
    const isHexLower = code >= 0x61 && code <= 0x66;
    if (!isDigit && !isHexLower) return false;
  }
  return true;
}

function computeStandaloneServerProof(
  controlToken: string,
  instanceId: string,
  origin: string,
  challenge: string,
): string {
  return createHmac('sha256', controlToken)
    .update(`milestone-flow:standalone-server-proof:v1:${instanceId}:${origin}:${challenge}`, 'utf8')
    .digest('hex');
}

function equalHexDigest(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function isPidAliveCrossOs(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: string }).code : undefined;
    if (code === 'ESRCH') return false;
    // EPERM or other non-ESRCH error means process exists (or cannot be proven dead) -> fail closed as alive
    return true;
  }
}

function tryCreateExclusiveFileNoFollow(filePath: string, content: string, mode: number): boolean {
  assertNotSymlink(filePath);
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(filePath, flags, mode);
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: string }).code : undefined;
    if (code === 'EEXIST') return false;
    throw err;
  }
  try {
    writeFileSync(fd, content, 'utf8');
  } finally {
    closeSync(fd);
  }
  try { chmodSync(filePath, mode); } catch { /* Windows ignores POSIX mode bits */ }
  return true;
}

function releaseOwnedLockFile(filePath: string, instanceId: string): void {
  try {
    const existing = readJsonNoSymlink<StandaloneLockFile>(filePath);
    if (existing && existing.instance_id === instanceId) {
      unlinkSync(filePath);
    }
  } catch { /* ignore cleanup error */ }
}

function acquireStandaloneConsoleLock(
  dataDir: string,
  instanceId: string,
): { readonly canonicalDataDir: string; readonly lockPath: string } {
  assertNotSymlink(dataDir);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const canonicalDataDir = realpathSync(dataDir);
  const lockPath = join(canonicalDataDir, 'console.lock');
  const reclaimPath = join(canonicalDataDir, 'console.lock.reclaim');
  const alreadyRunningMessage =
    `Another standalone Milestone Flow console is already running for data directory "${canonicalDataDir}" ` +
    `(lock file: "${lockPath}"). If no Milestone Flow process is running, remove "${lockPath}" (and "${reclaimPath}" if present) and retry.`;

  const existingInProcess = ACTIVE_IN_PROCESS_DATA_DIRS.get(canonicalDataDir);
  if (existingInProcess && existingInProcess !== instanceId) {
    throw new ProtocolError('CONFLICT', alreadyRunningMessage, 'CONSOLE_ALREADY_RUNNING');
  }

  const lockPayload = JSON.stringify(
    {
      version: 1,
      pid: process.pid,
      instance_id: instanceId,
      created_at: new Date().toISOString(),
    } satisfies StandaloneLockFile,
    null,
    2,
  ) + '\n';

  if (!tryCreateExclusiveFileNoFollow(lockPath, lockPayload, 0o600)) {
    // Serialize stale-lock inspection & reclamation behind an exclusive reclaim guard file so
    // two concurrent starters can NEVER both unlink a freshly acquired live console.lock.
    if (!tryCreateExclusiveFileNoFollow(reclaimPath, lockPayload, 0o600)) {
      throw new ProtocolError('CONFLICT', alreadyRunningMessage, 'CONSOLE_ALREADY_RUNNING');
    }
    try {
      let stBefore: ReturnType<typeof lstatSync> | null = null;
      try {
        stBefore = lstatSync(lockPath, { bigint: true });
      } catch (err) {
        const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: string }).code : undefined;
        if (code !== 'ENOENT') {
          throw new ProtocolError('CONFLICT', alreadyRunningMessage, 'CONSOLE_ALREADY_RUNNING');
        }
      }

      if (stBefore !== null) {
        if (stBefore.isSymbolicLink() || !stBefore.isFile()) {
          throw new ProtocolError('FORBIDDEN', `Refusing to use symlink or non-file console lock: ${lockPath}`);
        }
        const existing = readJsonNoSymlink<StandaloneLockFile>(lockPath);
        if (
          !existing ||
          existing.version !== 1 ||
          typeof existing.pid !== 'number' ||
          !Number.isSafeInteger(existing.pid) ||
          existing.pid <= 0 ||
          typeof existing.instance_id !== 'string' ||
          existing.instance_id.length === 0 ||
          isPidAliveCrossOs(existing.pid)
        ) {
          throw new ProtocolError('CONFLICT', alreadyRunningMessage, 'CONSOLE_ALREADY_RUNNING');
        }
        try {
          unlinkSync(lockPath);
        } catch (err) {
          const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: string }).code : undefined;
          if (code !== 'ENOENT') {
            throw new ProtocolError('CONFLICT', alreadyRunningMessage, 'CONSOLE_ALREADY_RUNNING');
          }
        }
      }

      // Create the new live lock BEFORE releasing console.lock.reclaim.
      // If a brand-new starter grabbed console.lock in the gap, we fail closed without touching its lock.
      if (!tryCreateExclusiveFileNoFollow(lockPath, lockPayload, 0o600)) {
        throw new ProtocolError('CONFLICT', alreadyRunningMessage, 'CONSOLE_ALREADY_RUNNING');
      }
    } finally {
      releaseOwnedLockFile(reclaimPath, instanceId);
    }
  }

  ACTIVE_IN_PROCESS_DATA_DIRS.set(canonicalDataDir, instanceId);
  return { canonicalDataDir, lockPath };
}

function releaseStandaloneConsoleLock(
  lockInfo: { readonly canonicalDataDir: string; readonly lockPath: string } | null,
  instanceId: string,
): void {
  if (!lockInfo) return;
  releaseOwnedLockFile(lockInfo.lockPath, instanceId);
  if (ACTIVE_IN_PROCESS_DATA_DIRS.get(lockInfo.canonicalDataDir) === instanceId) {
    ACTIVE_IN_PROCESS_DATA_DIRS.delete(lockInfo.canonicalDataDir);
  }
}

function lstatOrNull(targetPath: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && (err as { code?: string }).code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

function assertNotSymlink(targetPath: string): void {
  const st = lstatOrNull(targetPath);
  if (st && st.isSymbolicLink()) {
    throw new ProtocolError('FORBIDDEN', `Refusing to access symlink path: ${targetPath}`);
  }
}

function writeFileNoFollowAtomic(targetPath: string, content: string, mode: number): void {
  assertNotSymlink(targetPath);
  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW ?? 0);
  let createdTmp = false;
  try {
    const fd = openSync(tmpPath, flags, mode);
    createdTmp = true;
    try {
      writeFileSync(fd, content, 'utf8');
    } finally {
      closeSync(fd);
    }
    try { chmodSync(tmpPath, mode); } catch { /* Windows ignores POSIX mode bits */ }
    renameSync(tmpPath, targetPath);
    createdTmp = false;
  } finally {
    if (createdTmp) {
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
    }
  }
}

function writeFileNoFollowDirect(targetPath: string, content: string, mode: number): void {
  assertNotSymlink(targetPath);
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_TRUNC |
    (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(targetPath, flags, mode);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && (err as { code?: string }).code === 'ELOOP') {
      throw new ProtocolError('FORBIDDEN', `Refusing to write launcher through symlink: ${targetPath}`);
    }
    throw err;
  }
  try {
    writeFileSync(fd, content, 'utf8');
  } finally {
    closeSync(fd);
  }
  try { chmodSync(targetPath, mode); } catch { /* Windows ignores POSIX mode bits */ }
}

function readJsonNoSymlink<T>(filePath: string): T | null {
  const st = lstatOrNull(filePath);
  if (!st || st.isSymbolicLink() || !st.isFile()) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function ensureStandaloneAuthFile(dataDir: string, instanceId: string): string {
  assertNotSymlink(dataDir);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const authPath = join(dataDir, 'console-auth.json');
  assertNotSymlink(authPath);
  const existing = readJsonNoSymlink<StandaloneAuthFile>(authPath);
  if (existing && existing.userInstallations && Object.keys(existing.userInstallations).length > 0) {
    return authPath;
  }
  const controlToken = `mf-standalone-${randomUUID()}-${randomUUID()}`;
  const doc: StandaloneAuthFile = {
    version: 1,
    created_at: new Date().toISOString(),
    userInstallations: {
      [controlToken]: {
        actor_kind: 'control',
        scopes: [...STANDALONE_CONTROL_SCOPES],
        actor: {
          actor_ref: `standalone-owner-${randomUUID().slice(0, 8)}`,
          installation_ref: instanceId,
          control_session_ref: `standalone-ctrl-${randomUUID().slice(0, 8)}`,
          execution_session_ref: null,
          permissions: [...STANDALONE_CONTROL_SCOPES],
        },
      },
    },
  };
  writeFileNoFollowAtomic(authPath, JSON.stringify(doc, null, 2) + '\n', 0o600);
  return authPath;
}

function ensureStandaloneControlRegistrySchema(controlDb: Database.Database): void {
  controlDb.exec(`
    CREATE TABLE IF NOT EXISTS project_registry (
      project_id TEXT PRIMARY KEY,
      canonical_root TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      availability TEXT NOT NULL DEFAULT 'available',
      created_at TEXT NOT NULL
    );
  `);
}

function createStandaloneProjectId(canonicalRoot: string): string {
  const hex = sha256Hex(`milestone-flow:standalone-project:${canonicalRoot}`);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export interface StandaloneConsoleOptions {
  readonly dataDir?: string;
  readonly port?: number;
  readonly workspaces?: readonly string[];
  readonly startRunner?: boolean;
  readonly probeAdaptersOnStart?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface StandaloneConsoleHandle {
  readonly app: StandaloneHttpApp;
  readonly hub: MultiProjectHub;
  readonly dataDir: string;
  readonly instanceId: string;
  endpoint(): string | null;
  start(): Promise<{ readonly endpoint: string; readonly instance_id: string; readonly data_dir: string }>;
  stop(): Promise<void>;
}

export function createStandaloneConsoleServer(options: StandaloneConsoleOptions = {}): StandaloneConsoleHandle {
  const dataDir = resolve(options.dataDir ?? defaultStandaloneDataDir(options.env));
  const instanceId = randomUUID();
  const port = options.port ?? STANDALONE_DEFAULT_PORT;
  const authPath = join(dataDir, 'console-auth.json');
  const controlDbPath = join(dataDir, 'control.sqlite');

  let controlDb: Database.Database | null = null;
  let heldLock: { readonly canonicalDataDir: string; readonly lockPath: string } | null = null;
  const openedProjectDbs = new Set<Database.Database>();
  let desiredService: 'running' | 'stopped' = 'running';
  let boundEndpoint: string | null = null;
  let boundOrigin: string | undefined = port > 0 ? `http://127.0.0.1:${port}` : undefined;
  let autonomousRunner: AutonomousDeliveryRunner | null = null;
  let initialProbeTimer: ReturnType<typeof setTimeout> | null = null;

  let cachedAuthVer = '';
  let cachedCreds: Record<string, Credential> = {};
  let cachedControlHashes = new Set<string>();

  const readLiveCredentials = (): Record<string, Credential> => {
    try {
      const st = lstatSync(authPath, { bigint: true });
      if (st.isSymbolicLink() || !st.isFile()) {
        cachedCreds = {};
        cachedControlHashes = new Set();
        return cachedCreds;
      }
      const ver = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
      if (ver !== cachedAuthVer) {
        const parsed = JSON.parse(readFileSync(authPath, 'utf8')) as StandaloneAuthFile;
        cachedCreds = parsed?.userInstallations ?? {};
        cachedControlHashes = new Set(
          Object.entries(cachedCreds)
            .filter(([, cred]) => cred && cred.actor_kind === 'control')
            .map(([tok]) => sha256Hex(tok)),
        );
        cachedAuthVer = ver;
      }
      return cachedCreds;
    } catch {
      cachedCreds = {};
      cachedControlHashes = new Set();
      return cachedCreds;
    }
  };

  const isLiveControlHashActive = (hash: string): boolean => {
    readLiveCredentials();
    return cachedControlHashes.has(hash);
  };

  const preValidateWorkspaceReadOnly = (workspacePath: string): string => {
    const canonicalRoot = validateSafeWorkspacePathForRegistration(workspacePath, dataDir);
    if (isWorkspaceManualModeReadOnly(canonicalRoot) || isWorkspaceManualOccupiedReadOnly(canonicalRoot)) {
      throw new ProtocolError(
        'FORBIDDEN',
        'Manual-mode workspace cannot be opened by the standalone background console.',
        'MANUAL_PROJECT_NOT_MANAGEABLE',
      );
    }
    const mfDir = join(canonicalRoot, '.milestone-flow');
    assertNotSymlink(mfDir);
    const stateDbPath = join(mfDir, 'state.sqlite');
    assertNotSymlink(stateDbPath);
    if (existsSync(stateDbPath)) {
      const probeDb = openCompatSqlite(stateDbPath, { busyTimeoutMs: 2000 });
      try {
        if (isProjectDbManualMode(probeDb)) {
          throw new ProtocolError(
            'FORBIDDEN',
            'Manual-mode workspace cannot be opened by the standalone background console.',
            'MANUAL_PROJECT_NOT_MANAGEABLE',
          );
        }
      } finally {
        if (probeDb.open) probeDb.close();
      }
    }
    return canonicalRoot;
  };

  const attachWorkspace = (workspacePath: string, displayName?: string | null): {
    project_id: string;
    project_root: string;
    title: string;
    restored: boolean;
  } => {
    if (!controlDb || !controlDb.open) {
      throw new ProtocolError('PROJECT_UNAVAILABLE', 'Standalone console control store is not open.');
    }
    const canonicalRoot = preValidateWorkspaceReadOnly(workspacePath);

    const existingRow = controlDb
      .prepare("SELECT project_id, canonical_root, title FROM project_registry WHERE canonical_root=? LIMIT 1")
      .get(canonicalRoot) as { project_id: string; canonical_root: string; title: string } | undefined;

    const projectId = existingRow?.project_id ?? createStandaloneProjectId(canonicalRoot);
    const title = (typeof displayName === 'string' && displayName.trim() ? displayName.trim().slice(0, 120) : null)
      ?? existingRow?.title
      ?? basename(canonicalRoot);

    const mfDir = join(canonicalRoot, '.milestone-flow');
    assertNotSymlink(mfDir);
    mkdirSync(mfDir, { recursive: true, mode: 0o700 });
    const stateDbPath = join(mfDir, 'state.sqlite');
    assertNotSymlink(stateDbPath);
    const pDb = openCompatSqlite(stateDbPath, { busyTimeoutMs: 3000 });
    try {
      if (isProjectDbManualMode(pDb)) {
        pDb.close();
        throw new ProtocolError(
          'FORBIDDEN',
          'Manual-mode workspace cannot be opened by the standalone background console.',
          'MANUAL_PROJECT_NOT_MANAGEABLE',
        );
      }
      ensureAutonomousDeliverySchema(pDb, controlDb);
    } catch (err) {
      if (pDb.open) pDb.close();
      throw err;
    }

    if (!existingRow) {
      controlDb
        .prepare("INSERT INTO project_registry (project_id, canonical_root, title, availability, created_at) VALUES (?, ?, ?, 'available', ?)")
        .run(projectId, canonicalRoot, title, new Date().toISOString());
    } else {
      controlDb
        .prepare("UPDATE project_registry SET availability='available', title=? WHERE project_id=?")
        .run(title, projectId);
    }

    restoreProjectToConsole(dataDir, projectId, typeof displayName === 'string' && displayName.trim() ? displayName.trim().slice(0, 120) : null);
    const prev = hub.getProject(projectId);
    if (!prev) {
      openedProjectDbs.add(pDb);
      hub.registerProject({ project_id: projectId, project_root: canonicalRoot, project_db: pDb });
    } else {
      pDb.close();
    }

    return {
      project_id: projectId,
      project_root: canonicalRoot,
      title,
      restored: Boolean(existingRow),
    };
  };

  const attachRegisteredFromDb = (): void => {
    if (!controlDb || !controlDb.open) return;
    const removedSet = new Set(readRemovedProjectIds(dataDir));
    const rows = controlDb
      .prepare("SELECT project_id, canonical_root FROM project_registry WHERE availability='available'")
      .all() as Array<{ project_id: string; canonical_root: string }>;
    for (const row of rows) {
      if (removedSet.has(row.project_id)) continue;
      if (hub.getProject(row.project_id)) continue;
      if (!existsSync(row.canonical_root)) continue;
      if (isWorkspaceManualModeReadOnly(row.canonical_root) || isWorkspaceManualOccupiedReadOnly(row.canonical_root)) {
        continue;
      }
      const pDbPath = join(row.canonical_root, '.milestone-flow', 'state.sqlite');
      if (!existsSync(pDbPath)) continue;
      try {
        assertNotSymlink(pDbPath);
        const pDb = openCompatSqlite(pDbPath, { busyTimeoutMs: 2000 });
        if (isProjectDbManualMode(pDb)) {
          pDb.close();
          continue;
        }
        ensureAutonomousDeliverySchema(pDb, controlDb);
        openedProjectDbs.add(pDb);
        hub.registerProject({ project_id: row.project_id, project_root: row.canonical_root, project_db: pDb });
      } catch {
        /* skip unreadable project */
      }
    }
  };

  const persistedLocale = readPersistedLocale(dataDir);
  const hub = createMultiProjectHub({
    control_root: dataDir,
    getAllowedOrigin: () => boundOrigin,
    isIssuerTokenActive: isLiveControlHashActive,
    initial_locale: persistedLocale ?? 'zh-CN',
    hasPersistedLocale: () => readPersistedLocale(dataDir) !== null,
    onLocaleChange: (loc) => { writePersistedLocale(dataDir, loc); },
    getMachineSettings: () => readRuntimeMachineSettings(dataDir),
    getSettings: (pid) => readRuntimeProjectSettings(dataDir, pid, hub.getProject(pid)?.project_db ?? null),
    onUpdateMachineSetting: (key, val) => { updateMachineDefaultSetting(dataDir, key, val); },
    onUpdateProjectOverride: (pid, key, val) => { updateProjectOverrideSetting(dataDir, pid, key, val); },
    onResetOverride: (pid, key) => { resetProjectOverrideSetting(dataDir, pid, key); },
    onUpdateReviewSeats: (input) => {
      if (input.scope === 'machine') {
        updateMachineReviewSeats(dataDir, {
          ...(input.role_seats !== undefined ? { role_seats: input.role_seats } : {}),
          ...(input.internal_review_seat !== undefined ? { internal_review_seat: input.internal_review_seat } : {}),
          ...(input.external_reviewer_pool !== undefined ? { external_reviewer_pool: input.external_reviewer_pool } : {}),
          ...(input.review_pool_policy !== undefined ? { review_pool_policy: input.review_pool_policy } : {}),
        });
      } else if (input.project_id) {
        updateProjectReviewSeatOverride(dataDir, input.project_id, {
          ...(input.role_seats !== undefined ? { role_seats: input.role_seats } : {}),
          ...(input.internal_review_seat !== undefined ? { internal_review_seat: input.internal_review_seat } : {}),
          ...(input.external_reviewer_pool !== undefined ? { external_reviewer_pool: input.external_reviewer_pool } : {}),
          ...(input.review_pool_policy !== undefined ? { review_pool_policy: input.review_pool_policy } : {}),
        });
      }
    },
    onResetReviewSeatOverride: (pid, target) => { resetProjectReviewSeatOverride(dataDir, pid, target); },
    onRunApproved: () => { void autonomousRunner?.tick(); },
    getCapabilityReports: () => autonomousRunner?.getCapabilityReports() ?? [],
    onProbeAdapters: (adapterId, probeOpts) =>
      autonomousRunner ? autonomousRunner.probeAllAdapters(adapterId, probeOpts) : Promise.resolve([]),
    getControlContext: () => ({ control_root: dataDir, control_db: controlDb, instance_id: instanceId }),
    onRefreshProjects: () => { attachRegisteredFromDb(); },
    getProjectDisplayOrder: () => readProjectDisplayOrder(dataDir),
    onUpdateProjectDisplayOrder: (projectIds) => writeProjectDisplayOrder(dataDir, projectIds),
    getProjectDisplayNames: () => readProjectDisplayNames(dataDir),
    getActiveTaskCount: (pid) => autonomousRunner?.getActiveTaskCount(pid) ?? 0,
    hasProjectCustomSettings: (pid) => hasProjectCustomSettings(dataDir, pid, hub.getProject(pid)?.project_db ?? null),
    getProjectConfigProposal: (pid) => readProjectConfigProposal(dataDir, pid),
    onProposeProjectConfig: (pid, input) => proposeProjectDefaultConfig(dataDir, pid, input, hub.getProject(pid)?.project_db ?? null),
    onDecideProjectConfigProposal: (pid, proposalId, decision) =>
      decideProjectConfigProposal(dataDir, pid, proposalId, decision, hub.getProject(pid)?.project_db ?? null),
    onRegisterProjectFromUi: async (input) => attachWorkspace(input.workspace_path, input.display_name),
    onRemoveProjectFromUi: async (projectId) => {
      const activeTasks = autonomousRunner?.getActiveTaskCount(projectId) ?? 0;
      if (activeTasks > 0) {
        throw new ProtocolError('CONFLICT', `Cannot remove project while ${activeTasks} task(s) are actively running.`);
      }
      const handle = hub.getProject(projectId);
      if (handle) {
        try {
          const hasRuns = Boolean(handle.project_db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runs'").get());
          if (hasRuns) {
            const runningCnt = (handle.project_db.prepare("SELECT COUNT(*) AS cnt FROM runs WHERE status='running'").get() as { cnt: number } | undefined)?.cnt ?? 0;
            if (runningCnt > 0) {
              throw new ProtocolError('CONFLICT', 'Cannot remove project while a milestone run is active.');
            }
          }
        } catch (err) {
          if (err instanceof ProtocolError) throw err;
        }
      }
      markProjectRemovedFromConsole(dataDir, projectId);
      hub.unregisterProject(projectId);
      if (handle && openedProjectDbs.has(handle.project_db)) {
        openedProjectDbs.delete(handle.project_db);
        try { if (handle.project_db.open) handle.project_db.close(); } catch { /* ignore */ }
      }
      return { project_id: projectId, removed: true };
    },
    serviceStatus: () => ({ desired_service: desiredService }),
    authorizeProject: (projectId, cred, operation) => {
      if (Array.isArray(cred.authorized_project_ids) && !cred.authorized_project_ids.includes(projectId)) {
        return false;
      }
      if (cred.project_scopes && !cred.project_scopes[projectId]?.includes(operation)) {
        return false;
      }
      return cred.actor_kind === 'browser' || cred.actor_kind === 'control';
    },
  });

  const app = createStandaloneHttpApp({ bodyLimit: 262144 });
  const authenticated = new WeakMap<object, Credential>();

  const baseResolveCredential = (token: string): Credential | null => {
    const live = readLiveCredentials();
    return Object.hasOwn(live, token) ? live[token]! : null;
  };

  const effectiveAuth = {
    async resolveCredential(token: string): Promise<Credential | null> {
      const fromBase = baseResolveCredential(token);
      if (fromBase) return fromBase;
      return await hub.resolvePairedCredential(token);
    },
    async resolveCookieCredential(
      cookieToken: string,
      originKey: string,
      onRenewed?: (maxAgeSeconds: number) => void,
    ): Promise<Credential | null> {
      return await hub.resolveCookieCredential(cookieToken, originKey, onRenewed);
    },
  };

  app.addHook('onRequest', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (!isLoopback(request.socket.remoteAddress)) {
      throw new ProtocolError('FORBIDDEN', 'Loopback required.');
    }
    const routeUrl = request.routeOptions.url ?? '';
    if (
      routeUrl === '/api/v1/health' ||
      routeUrl === '/api/v1/host/server-proof' ||
      routeUrl === '/' ||
      routeUrl === '/assets/app.js' ||
      routeUrl === '/assets/styles.css' ||
      routeUrl === '/api/v1/ui/session/pair'
    ) {
      return;
    }
    authenticated.set(
      request,
      await authenticate(request, effectiveAuth, (cookieToken, maxAgeSeconds) => {
        reply.header(
          'set-cookie',
          `${UI_SESSION_COOKIE_NAME}=${encodeURIComponent(cookieToken)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}`,
        );
      }),
    );
  });

  app.setErrorHandler((error, _request, reply) => {
    const failure = protocolFailure(
      error instanceof ProtocolError ? error : new ProtocolError('INVALID_ARGUMENT', 'Request rejected.'),
    );
    const status =
      failure.code === 'FORBIDDEN'
        ? 403
        : failure.reason_code === 'SESSION_PERSISTENCE_FAILED'
          ? 500
          : failure.code === 'CURSOR_EXPIRED' || failure.code === 'IDEMPOTENCY_CONFLICT' || String(failure.code) === 'CONFLICT'
            ? 409
            : 400;
    reply.code(status).send(failure);
  });

  app.get('/api/v1/health', async () => ({
    application: 'milestone-flow',
    protocol_version: '1.0',
    mode: 'standalone',
    version: MILESTONE_FLOW_CLI_VERSION,
    instance_id: instanceId,
  }));

  // Zero-secret HMAC-SHA256 challenge-response so `milestone-flow open` proves this loopback port
  // belongs to the live standalone console holding console-auth.json BEFORE sending any Bearer token.
  app.post('/api/v1/host/server-proof', async (request) => {
    const body = (request.body ?? {}) as { challenge?: unknown; key_id?: unknown };
    const challenge = typeof body.challenge === 'string' ? body.challenge : '';
    const keyId = typeof body.key_id === 'string' ? body.key_id : '';
    if (!isLowercaseHex(challenge, 32, 128) || !isLowercaseHex(keyId, 16, 16)) {
      throw new ProtocolError('INVALID_ARGUMENT', 'Valid hex challenge and key_id are required.');
    }
    if (!boundOrigin) {
      throw new ProtocolError('PROJECT_UNAVAILABLE', 'Standalone console origin is not bound.');
    }
    const live = readLiveCredentials();
    const matched = Object.entries(live).find(
      ([tok, cred]) => cred && cred.actor_kind === 'control' && sha256Hex(tok).slice(0, 16) === keyId,
    );
    if (!matched) {
      throw new ProtocolError('FORBIDDEN', 'Control key identifier is not active on this server.');
    }
    return {
      ok: true,
      instance_id: instanceId,
      proof: computeStandaloneServerProof(matched[0], instanceId, boundOrigin, challenge),
    };
  });

  // Provide lightweight CLI inventory fallback for Global Settings on standalone OSS installs
  app.get('/api/v1/settings/cli-inventory', async (request) => {
    const cred = authenticated.get(request);
    if (!cred || cred.actor_kind !== 'browser' || !cred.scopes.includes('settings.read')) {
      throw new ProtocolError('FORBIDDEN', 'Browser installation settings authority is required.');
    }
    return { status: 'available', observations: [] };
  });

  const isControlTokenActive = async (token: string): Promise<boolean> =>
    baseResolveCredential(token)?.actor_kind === 'control';

  mountMultiProjectRoutes(app, hub, (req) => authenticated.get(req), isControlTokenActive);
  mountBuiltInWebUi(app, hub);

  const stateFilePath = join(dataDir, 'console-state.json');

  const closeAllHandles = (): void => {
    for (const db of openedProjectDbs) {
      try { if (db.open) db.close(); } catch { /* ignore */ }
    }
    openedProjectDbs.clear();
    if (controlDb) {
      const closingControl = controlDb;
      controlDb = null;
      try { if (closingControl.open) closingControl.close(); } catch { /* ignore */ }
    }
  };

  const stopInternal = async (): Promise<void> => {
    desiredService = 'stopped';
    if (initialProbeTimer) {
      clearTimeout(initialProbeTimer);
      initialProbeTimer = null;
    }
    try {
      await autonomousRunner?.stop();
    } finally {
      autonomousRunner = null;
      try {
        await app.close();
      } finally {
        boundEndpoint = null;
        closeAllHandles();
        try {
          const currentState = readJsonNoSymlink<StandaloneStateFile>(stateFilePath);
          if (currentState && currentState.instance_id === instanceId) {
            unlinkSync(stateFilePath);
          }
        } catch { /* ignore */ }
        const lockToRelease = heldLock;
        heldLock = null;
        releaseStandaloneConsoleLock(lockToRelease, instanceId);
      }
    }
  };

  return {
    app,
    hub,
    dataDir,
    instanceId,
    endpoint() {
      return boundEndpoint;
    },
    async start() {
      if (boundEndpoint && heldLock) {
        return { endpoint: boundEndpoint, instance_id: instanceId, data_dir: dataDir };
      }
      desiredService = 'running';
      // 1. Acquire exclusive single-instance lock BEFORE touching DB or binding port.
      heldLock = acquireStandaloneConsoleLock(dataDir, instanceId);
      try {
        // 2. Bind loopback HTTP port BEFORE mutating control.sqlite or registering workspaces.
        boundEndpoint = await app.listen({ host: '127.0.0.1', port });
        boundOrigin = boundEndpoint;

        // 3. Pre-validate all explicit CLI --workspace arguments read-only before creating any DB state.
        const initialWorkspaces = options.workspaces ?? [];
        for (const ws of initialWorkspaces) {
          preValidateWorkspaceReadOnly(ws);
        }

        // 4. Initialize auth, control DB, registered projects, and autonomous runner.
        ensureStandaloneAuthFile(dataDir, instanceId);
        readLiveCredentials();
        assertNotSymlink(controlDbPath);
        controlDb = openCompatSqlite(controlDbPath, { busyTimeoutMs: 3000 });
        ensureStandaloneControlRegistrySchema(controlDb);

        attachRegisteredFromDb();
        for (const ws of initialWorkspaces) {
          attachWorkspace(ws);
        }

        autonomousRunner = new AutonomousDeliveryRunner({
          instance_id: instanceId,
          control_root: dataDir,
          getControlDb: () => controlDb!,
          getProjects: () => {
            attachRegisteredFromDb();
            return hub.listProjects();
          },
          isServiceActive: () => desiredService === 'running',
        });

        const stateDoc: StandaloneStateFile = {
          version: 1,
          instance_id: instanceId,
          pid: process.pid,
          endpoint: boundEndpoint,
          data_dir: dataDir,
          started_at: new Date().toISOString(),
        };
        writeFileNoFollowAtomic(stateFilePath, JSON.stringify(stateDoc, null, 2) + '\n', 0o600);
        if (options.startRunner !== false) {
          autonomousRunner.start();
        }
        if (options.probeAdaptersOnStart !== false) {
          initialProbeTimer = setTimeout(() => {
            initialProbeTimer = null;
            if (desiredService === 'running') {
              void autonomousRunner?.probeAllAdapters().catch(() => {});
            }
          }, 50);
          if (typeof initialProbeTimer.unref === 'function') {
            initialProbeTimer.unref();
          }
        }
        return { endpoint: boundEndpoint, instance_id: instanceId, data_dir: dataDir };
      } catch (err) {
        await stopInternal();
        throw err;
      }
    },
    async stop() {
      await stopInternal();
    },
  };
}

// =========================================================================
// Cross-OS Zero-Argv Browser Opener & Desktop Launcher Installer
// =========================================================================

export type StandaloneSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnSyncOptionsWithStringEncoding,
) => Pick<SpawnSyncReturns<string>, 'status' | 'stderr' | 'error'>;

function assertValidLoopbackPairingUrl(rawUrl: string, expectedOrigin: string): string {
  for (let i = 0; i < rawUrl.length; i += 1) {
    const ch = rawUrl[i]!;
    if (ch === '\0' || ch === '\r' || ch === '\n' || ch === '"' || ch === '\\') {
      throw new ProtocolError('FORBIDDEN', 'Refusing to open malformed pairing URL.');
    }
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ProtocolError('FORBIDDEN', 'Refusing to open unparseable pairing URL.');
  }
  const expected = new URL(expectedOrigin);
  if (
    parsed.protocol !== 'http:' ||
    parsed.origin !== expected.origin ||
    (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost' && parsed.hostname !== '[::1]') ||
    !parsed.hash.startsWith('#pair=') ||
    parsed.hash.length <= '#pair='.length
  ) {
    throw new ProtocolError('FORBIDDEN', 'Refusing to open non-loopback or invalid pairing URL.');
  }
  return rawUrl;
}

function htmlEscapeAttr(val: string): string {
  return val
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function createCrossOsRedirectTrampoline(dataDir: string, pairingUrl: string): string {
  const trampolineDir = join(dataDir, 'tmp-open-console');
  assertNotSymlink(trampolineDir);
  mkdirSync(trampolineDir, { recursive: true, mode: 0o700 });
  const now = Date.now();
  try {
    for (const name of readdirSync(trampolineDir)) {
      if (!name.startsWith('open-') || !name.endsWith('.html')) continue;
      const full = join(trampolineDir, name);
      const st = lstatOrNull(full);
      if (st && !st.isSymbolicLink() && st.isFile() && now - Number(st.mtimeMs) > 120_000) {
        try { unlinkSync(full); } catch { /* ignore */ }
      }
    }
  } catch { /* non-fatal */ }

  const htmlPath = join(trampolineDir, `open-${randomUUID()}.html`);
  const safeAttrUrl = htmlEscapeAttr(pairingUrl);
  const safeJsUrl = JSON.stringify(pairingUrl).replaceAll('<', '\\u003c');
  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta http-equiv="refresh" content="0;url=${safeAttrUrl}">
<title>Opening Milestone Flow…</title>
</head>
<body>
<script>window.location.replace(${safeJsUrl});</script>
</body>
</html>
`;
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(htmlPath, flags, 0o600);
  try {
    writeFileSync(fd, html, 'utf8');
  } finally {
    closeSync(fd);
  }
  return htmlPath;
}

export function launchBrowserPairingUrlZeroArgv(
  pairingUrl: string,
  options: { readonly dataDir: string; readonly platform?: NodeJS.Platform; readonly spawnFn?: StandaloneSpawnFn },
): { readonly ok: boolean; readonly error?: string } {
  const plat = options.platform ?? process.platform;
  const runSpawn: StandaloneSpawnFn = options.spawnFn ?? ((cmd, args, spOpts) => spawnSync(cmd, [...args], spOpts));
  let res: Pick<SpawnSyncReturns<string>, 'status' | 'stderr' | 'error'>;
  if (plat === 'darwin') {
    res = runSpawn('/usr/bin/osascript', ['-'], {
      input: `open location "${pairingUrl}"\n`,
      encoding: 'utf8',
    });
  } else {
    const trampolinePath = createCrossOsRedirectTrampoline(options.dataDir, pairingUrl);
    if (plat === 'win32') {
      res = runSpawn('cmd', ['/d', '/c', 'start "" "%MF_OPEN_URL_FILE%"'], {
        encoding: 'utf8',
        windowsVerbatimArguments: true,
        env: { ...process.env, MF_OPEN_URL_FILE: trampolinePath },
      });
    } else {
      res = runSpawn('xdg-open', [trampolinePath], { encoding: 'utf8' });
    }
  }
  if (res.error) return { ok: false, error: res.error.message };
  if (res.status !== 0) return { ok: false, error: (res.stderr || `exit ${res.status}`).trim() };
  return { ok: true };
}

interface DirectLoopbackResponse {
  readonly status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

function decodeChunkedBody(raw: Buffer): Buffer {
  const out: Buffer[] = [];
  let offset = 0;
  while (offset < raw.length) {
    const crlf = raw.indexOf('\r\n', offset, 'latin1');
    if (crlf < 0) break;
    const sizeLine = raw.subarray(offset, crlf).toString('latin1').split(';')[0]!.trim();
    const chunkSize = Number.parseInt(sizeLine, 16);
    if (!Number.isSafeInteger(chunkSize) || chunkSize < 0) {
      throw new Error('Malformed chunked loopback response.');
    }
    offset = crlf + 2;
    if (chunkSize === 0) break;
    if (offset + chunkSize > raw.length) {
      throw new Error('Truncated chunked loopback response.');
    }
    out.push(raw.subarray(offset, offset + chunkSize));
    offset += chunkSize + 2;
  }
  return Buffer.concat(out);
}

function directLoopbackHttpFetch(
  rawUrl: string,
  init: { readonly method?: string; readonly headers?: Record<string, string>; readonly body?: string } = {},
): Promise<DirectLoopbackResponse> {
  return new Promise((resolveRes, rejectRes) => {
    const parsed = new URL(rawUrl);
    if (
      parsed.protocol !== 'http:' ||
      (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost' && parsed.hostname !== '[::1]')
    ) {
      rejectRes(new ProtocolError('FORBIDDEN', 'Direct loopback client refuses non-loopback URLs.'));
      return;
    }
    const hostname =
      parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
        ? parsed.hostname.slice(1, -1)
        : parsed.hostname;
    const port = parsed.port ? Number(parsed.port) : 80;
    const method = (init.method ?? 'GET').toUpperCase();
    const path = `${parsed.pathname}${parsed.search}`;
    const bodyBuf = Buffer.from(typeof init.body === 'string' ? init.body : '', 'utf8');

    const headerLines: string[] = [
      `${method} ${path} HTTP/1.1`,
      `Host: ${parsed.host}`,
      'Connection: close',
    ];
    let hasContentLength = false;
    for (const [k, v] of Object.entries(init.headers ?? {})) {
      if (k.includes('\r') || k.includes('\n') || v.includes('\r') || v.includes('\n')) {
        rejectRes(new ProtocolError('INVALID_ARGUMENT', 'Invalid loopback request header.'));
        return;
      }
      const lower = k.toLowerCase();
      if (lower === 'host' || lower === 'connection') continue;
      if (lower === 'content-length') hasContentLength = true;
      headerLines.push(`${k}: ${v}`);
    }
    if (bodyBuf.length > 0 && !hasContentLength) {
      headerLines.push(`Content-Length: ${bodyBuf.length}`);
    }
    const reqBuf = Buffer.concat([Buffer.from(`${headerLines.join('\r\n')}\r\n\r\n`, 'latin1'), bodyBuf]);

    // Raw TCP loopback socket via node:net completely bypasses HTTP_PROXY / ALL_PROXY in both Node & Bun!
    const socket = createConnection({ host: hostname, port });
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const maxRespBytes = 262144;

    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      rejectRes(err);
    };

    socket.setTimeout(10_000, () => {
      fail(new Error('Loopback request timed out.'));
    });
    socket.on('error', fail);
    socket.on('connect', () => {
      socket.write(reqBuf);
    });
    socket.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      total += buf.length;
      if (total > maxRespBytes) {
        fail(new Error('Loopback response exceeded size limit.'));
        return;
      }
      chunks.push(buf);
    });
    socket.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const rawAll = Buffer.concat(chunks);
        const sepIdx = rawAll.indexOf('\r\n\r\n', 0, 'latin1');
        if (sepIdx < 0) {
          rejectRes(new Error('Malformed HTTP response from loopback endpoint.'));
          return;
        }
        const headText = rawAll.subarray(0, sepIdx).toString('latin1');
        const headLines = headText.split('\r\n');
        const statusParts = (headLines[0] ?? '').split(' ');
        const status = Number(statusParts[1] ?? '0');
        let isChunked = false;
        for (let i = 1; i < headLines.length; i += 1) {
          const line = headLines[i]!;
          const colon = line.indexOf(':');
          if (colon > 0) {
            const name = line.slice(0, colon).trim().toLowerCase();
            const val = line.slice(colon + 1).trim().toLowerCase();
            if (name === 'transfer-encoding' && val.includes('chunked')) {
              isChunked = true;
            }
          }
        }
        const rawBody = rawAll.subarray(sepIdx + 4);
        const bodyText = (isChunked ? decodeChunkedBody(rawBody) : rawBody).toString('utf8');
        resolveRes({
          status: Number.isFinite(status) ? status : 0,
          async json() {
            return JSON.parse(bodyText);
          },
          async text() {
            return bodyText;
          },
        });
      } catch (err) {
        rejectRes(err);
      }
    });
  });
}

export interface OpenStandaloneConsoleOptions {
  readonly dataDir?: string;
  readonly endpoint?: string;
  readonly noOpen?: boolean;
  readonly fetchFn?: typeof fetch;
  readonly spawnFn?: StandaloneSpawnFn;
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface OpenStandaloneConsoleResult {
  readonly ok: true;
  readonly endpoint: string;
  readonly opened: boolean;
  readonly expires_at: string;
  readonly delegated_scopes_count: number;
}

export async function openStandaloneConsole(
  options: OpenStandaloneConsoleOptions = {},
): Promise<OpenStandaloneConsoleResult> {
  const dataDir = resolve(options.dataDir ?? defaultStandaloneDataDir(options.env));
  const authPath = join(dataDir, 'console-auth.json');
  assertNotSymlink(authPath);
  const authDoc = readJsonNoSymlink<StandaloneAuthFile>(authPath);
  if (!authDoc || !authDoc.userInstallations) {
    throw new ProtocolError(
      'FORBIDDEN',
      `No standalone console auth found at ${authPath}. Start the console first with "milestone-flow serve".`,
    );
  }

  let endpoint = options.endpoint?.trim();
  let expectedInstanceId: string | null = null;
  if (!endpoint) {
    const statePath = join(dataDir, 'console-state.json');
    assertNotSymlink(statePath);
    const stateDoc = readJsonNoSymlink<StandaloneStateFile>(statePath);
    if (!stateDoc?.endpoint) {
      throw new ProtocolError(
        'PROJECT_UNAVAILABLE',
        'Standalone Milestone Flow console is not running. Start it with "milestone-flow serve".',
      );
    }
    endpoint = stateDoc.endpoint;
    expectedInstanceId = typeof stateDoc.instance_id === 'string' && stateDoc.instance_id.length > 0
      ? stateDoc.instance_id
      : null;
  }
  while (endpoint.endsWith('/')) {
    endpoint = endpoint.slice(0, -1);
  }
  const parsedEp = new URL(endpoint);
  if (
    parsedEp.protocol !== 'http:' ||
    (parsedEp.hostname !== '127.0.0.1' && parsedEp.hostname !== 'localhost' && parsedEp.hostname !== '[::1]')
  ) {
    throw new ProtocolError('FORBIDDEN', 'Standalone console endpoint must be loopback HTTP.');
  }

  const controlEntries = Object.entries(authDoc.userInstallations)
    .filter((entry): entry is [string, Credential] => Boolean(entry[1] && entry[1].actor_kind === 'control'))
    .sort((a, b) => (b[1].scopes?.length ?? 0) - (a[1].scopes?.length ?? 0));
  if (controlEntries.length === 0) {
    throw new ProtocolError('FORBIDDEN', 'No control credential configured in console-auth.json.');
  }

  const fetchFn: (
    url: string,
    init?: { readonly method?: string; readonly headers?: Record<string, string>; readonly body?: string },
  ) => Promise<DirectLoopbackResponse> = options.fetchFn
    ? (url, init) => options.fetchFn!(url, init)
    : directLoopbackHttpFetch;
  let pairData: { url: string; expires_at: string; delegated_scopes?: unknown[] } | null = null;
  let lastStatus = 0;
  let serverProofVerified = false;
  for (const [ctrlToken] of controlEntries) {
    // Cryptographically prove the target loopback endpoint holds our control secret BEFORE sending Bearer token.
    const challenge = randomBytes(32).toString('hex');
    const keyId = sha256Hex(ctrlToken).slice(0, 16);
    const proofRes = await fetchFn(`${endpoint}/api/v1/host/server-proof`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challenge, key_id: keyId }),
    });
    lastStatus = proofRes.status;
    if (proofRes.status !== 200) continue;
    let proofParsed: { ok?: unknown; instance_id?: unknown; proof?: unknown };
    try {
      proofParsed = (await proofRes.json()) as { ok?: unknown; instance_id?: unknown; proof?: unknown };
    } catch {
      continue;
    }
    if (
      proofParsed.ok !== true ||
      typeof proofParsed.instance_id !== 'string' ||
      proofParsed.instance_id.length === 0 ||
      typeof proofParsed.proof !== 'string' ||
      !isLowercaseHex(proofParsed.proof, 64, 64)
    ) {
      continue;
    }
    if (expectedInstanceId !== null && proofParsed.instance_id !== expectedInstanceId) {
      continue;
    }
    const expectedProof = computeStandaloneServerProof(ctrlToken, proofParsed.instance_id, endpoint, challenge);
    if (!equalHexDigest(expectedProof, proofParsed.proof)) {
      continue;
    }
    serverProofVerified = true;

    const res = await fetchFn(`${endpoint}/api/v1/host/ui-pairing-code`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ctrlToken}`,
        'content-type': 'application/json',
      },
      body: '{}',
    });
    lastStatus = res.status;
    if (res.status === 200) {
      const parsed = (await res.json()) as { url?: unknown; expires_at?: unknown; delegated_scopes?: unknown[] };
      if (typeof parsed.url === 'string' && parsed.url.startsWith(`${endpoint}/#pair=`)) {
        pairData = {
          url: assertValidLoopbackPairingUrl(parsed.url, endpoint),
          expires_at: typeof parsed.expires_at === 'string' ? parsed.expires_at : '',
          ...(Array.isArray(parsed.delegated_scopes) ? { delegated_scopes: parsed.delegated_scopes } : {}),
        };
        break;
      }
    }
  }
  if (!serverProofVerified) {
    throw new ProtocolError(
      'FORBIDDEN',
      `Target endpoint ${endpoint} failed Milestone Flow server identity verification; refusing to send control credentials.`,
      'SERVER_IDENTITY_MISMATCH',
    );
  }
  if (!pairData) {
    throw new ProtocolError('FORBIDDEN', `Failed to issue console pairing URL (HTTP ${lastStatus || 403}).`);
  }

  let opened = false;
  if (!options.noOpen) {
    const launched = launchBrowserPairingUrlZeroArgv(pairData.url, {
      dataDir,
      ...(options.platform ? { platform: options.platform } : {}),
      ...(options.spawnFn ? { spawnFn: options.spawnFn } : {}),
    });
    if (!launched.ok) {
      throw new ProtocolError('INVALID_ARGUMENT', `Failed to open browser: ${launched.error ?? 'unknown error'}`);
    }
    opened = true;
  }

  return {
    ok: true,
    endpoint,
    opened,
    expires_at: pairData.expires_at,
    delegated_scopes_count: Array.isArray(pairData.delegated_scopes) ? pairData.delegated_scopes.length : 0,
  };
}

function shSingleQuote(val: string): string {
  return `'${val.replaceAll("'", "'\\''")}'`;
}

function cmdDoubleQuoteArg(val: string): string {
  return `"${val.replaceAll('"', '').replaceAll('%', '%%')}"`;
}

function desktopExecQuoteArg(val: string): string {
  return `"${val.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('$', '\\$').replaceAll('`', '\\`').replaceAll('%', '%%')}"`;
}

function assertNoDanglingSymlinkAncestors(targetPath: string): void {
  let cur = dirname(targetPath);
  while (true) {
    const st = lstatOrNull(cur);
    if (st && st.isSymbolicLink() && !existsSync(cur)) {
      throw new ProtocolError('FORBIDDEN', `Refusing to write launcher under dangling symlink ancestor: ${cur}`);
    }
    const next = dirname(cur);
    if (next === cur) break;
    cur = next;
  }
}

export interface InstallStandaloneLauncherOptions {
  readonly appDir?: string;
  readonly binPath?: string;
  readonly dataDir?: string;
  readonly apply?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface InstallStandaloneLauncherResult {
  readonly ok: true;
  readonly dry_run: boolean;
  readonly platform: NodeJS.Platform;
  readonly target_path: string;
  readonly executable_path: string;
  readonly bin_path: string;
}

export function installStandaloneDesktopLauncher(
  options: InstallStandaloneLauncherOptions = {},
): InstallStandaloneLauncherResult {
  const plat = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  const mfHome = resolve(defaultMilestoneFlowHome(env).trim());
  const binPath = resolve(
    options.binPath ?? join(mfHome, 'bin', plat === 'win32' ? 'milestone-flow.exe' : 'milestone-flow'),
  );
  const dataDir = options.dataDir ? resolve(options.dataDir) : null;
  const apply = options.apply === true;

  for (const val of [binPath, options.appDir ?? '', dataDir ?? '']) {
    if (val.includes('\0') || val.includes('\r') || val.includes('\n')) {
      throw new ProtocolError('INVALID_ARGUMENT', 'Launcher path must not contain NUL or newline characters.');
    }
  }

  if (plat === 'darwin') {
    const appPath = resolve(options.appDir ?? join(home, 'Applications', 'Milestone Flow.app'));
    const contentsDir = join(appPath, 'Contents');
    const macOsDir = join(contentsDir, 'MacOS');
    const plistPath = join(contentsDir, 'Info.plist');
    const execPath = join(macOsDir, 'milestone-flow-launcher');

    assertNoDanglingSymlinkAncestors(appPath);
    assertNotSymlink(appPath);
    assertNotSymlink(contentsDir);
    assertNotSymlink(macOsDir);
    assertNotSymlink(plistPath);
    assertNotSymlink(execPath);

    if (apply) {
      mkdirSync(macOsDir, { recursive: true, mode: 0o755 });
      assertNotSymlink(appPath);
      assertNotSymlink(contentsDir);
      assertNotSymlink(macOsDir);
      const dataArg = dataDir ? ` --data-dir ${shSingleQuote(dataDir)}` : '';
      const infoPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>Milestone Flow</string>
  <key>CFBundleDisplayName</key>
  <string>Milestone Flow</string>
  <key>CFBundleIdentifier</key>
  <string>io.milestoneflow.console</string>
  <key>CFBundleVersion</key>
  <string>${MILESTONE_FLOW_CLI_VERSION}</string>
  <key>CFBundleShortVersionString</key>
  <string>${MILESTONE_FLOW_CLI_VERSION}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleExecutable</key>
  <string>milestone-flow-launcher</string>
  <key>LSUIElement</key>
  <true/>
</dict>
</plist>
`;
      const launcherScript = `#!/bin/sh
set -u
ERR_OUTPUT=$(${shSingleQuote(binPath)} open${dataArg} 2>&1 >/dev/null)
STATUS=$?
if [ "$STATUS" -ne 0 ]; then
  SAFE_MSG=$(printf '%s' "$ERR_OUTPUT" | head -c 400 | tr '\\r\\n' '  ')
  if [ -z "$SAFE_MSG" ]; then
    SAFE_MSG="milestone-flow open exited with code $STATUS"
  fi
  /usr/bin/osascript - "$SAFE_MSG" <<'APPLESCRIPT' >/dev/null 2>&1 || true
on run argv
  display alert "Milestone Flow" message (item 1 of argv) as critical
end run
APPLESCRIPT
  exit "$STATUS"
fi
exit 0
`;
      writeFileNoFollowDirect(plistPath, infoPlist, 0o644);
      writeFileNoFollowDirect(execPath, launcherScript, 0o755);
    }
    return {
      ok: true,
      dry_run: !apply,
      platform: plat,
      target_path: appPath,
      executable_path: execPath,
      bin_path: binPath,
    };
  }

  if (plat === 'win32') {
    const baseDir = resolve(options.appDir ?? join(env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local'), 'MilestoneFlow'));
    const cmdPath = join(baseDir, 'Milestone Flow.cmd');
    assertNoDanglingSymlinkAncestors(cmdPath);
    assertNotSymlink(baseDir);
    assertNotSymlink(cmdPath);
    if (apply) {
      mkdirSync(baseDir, { recursive: true, mode: 0o755 });
      assertNotSymlink(baseDir);
      const dataArg = dataDir ? ` --data-dir ${cmdDoubleQuoteArg(dataDir)}` : '';
      const cmdScript = `@echo off\r\nchcp 65001 >nul\r\n${cmdDoubleQuoteArg(binPath)} open${dataArg}\r\nif errorlevel 1 pause\r\n`;
      writeFileNoFollowDirect(cmdPath, cmdScript, 0o755);
    }
    return {
      ok: true,
      dry_run: !apply,
      platform: plat,
      target_path: cmdPath,
      executable_path: cmdPath,
      bin_path: binPath,
    };
  }

  // Linux XDG desktop entry
  const desktopPath = resolve(
    options.appDir ?? join(home, '.local', 'share', 'applications', 'milestone-flow.desktop'),
  );
  assertNoDanglingSymlinkAncestors(desktopPath);
  assertNotSymlink(desktopPath);
  if (apply) {
    mkdirSync(dirname(desktopPath), { recursive: true, mode: 0o755 });
    const dataArg = dataDir ? ` --data-dir ${desktopExecQuoteArg(dataDir)}` : '';
    const desktopEntry = `[Desktop Entry]
Type=Application
Name=Milestone Flow
Comment=Local-first AI-native SDLC console
Exec=${desktopExecQuoteArg(binPath)} open${dataArg}
Terminal=false
Categories=Development;
`;
    writeFileNoFollowDirect(desktopPath, desktopEntry, 0o644);
  }
  return {
    ok: true,
    dry_run: !apply,
    platform: plat,
    target_path: desktopPath,
    executable_path: desktopPath,
    bin_path: binPath,
  };
}
