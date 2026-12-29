import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type Database from 'better-sqlite3';
import type { Locale } from '../locales/messages.ts';
import { ProtocolError } from '../protocol/errors.ts';
import { equalSecret, type Credential, type RequestSessionDescriptor } from './auth.ts';
import type { ProjectHierarchyDefinition } from '../application/progress.ts';
import type { ReasoningEffort } from '../domain/execution/adapters.ts';
import {
  readEffectiveAdapterModelCatalog,
  type AdapterCatalogEntry,
} from '../application/runtime-settings.ts';

export type PrimaryHostId = 'codex' | 'claude' | 'agy' | 'opencode' | 'grokbuild';

export interface RoleSeatProjection {
  label: string;
  adapter_id: string;
  model_id: string | null;
  reasoning_effort: ReasoningEffort | null;
  enabled: boolean;
}

export interface RoleSeatMatrixProjection {
  primary_host: PrimaryHostId;
  origin?: 'inherited' | 'project_override';
  seats: {
    coordinator: RoleSeatProjection;
    implementation: RoleSeatProjection;
    repair: RoleSeatProjection;
    complex_repair: RoleSeatProjection;
    internal_review: RoleSeatProjection;
  };
}

export interface InternalReviewSeatProjection {
  label: string;
  model_id: string | null;
  enabled: boolean;
  adapter_id?: string | null;
  reasoning_effort?: ReasoningEffort | null;
  origin?: 'inherited' | 'project_override';
}

export interface ReviewPoolTagDefinition {
  tag_id: string;
  name: string;
  priority: number;
  description: string;
}

export interface ReviewPoolPolicyProjection {
  strategy: 'priority' | 'round_robin';
  tags: ReviewPoolTagDefinition[];
  origin?: 'inherited' | 'project_override';
}

export interface ExternalReviewerSeatProjection {
  seat_id?: string;
  adapter_id: string;
  label: string;
  enabled: boolean;
  status: string;
  model_id?: string | null;
  reasoning_effort?: ReasoningEffort | null;
  priority?: number;
  purposes?: string[];
  tags?: string[];
  observed_version?: string | null;
}

export interface ProjectSettingsProjection {
  machine_defaults: Record<string, unknown>;
  project_overrides: Record<string, unknown>;
  role_seats?: RoleSeatMatrixProjection;
  internal_review_seat: InternalReviewSeatProjection;
  external_reviewer_pool: ExternalReviewerSeatProjection[];
  external_reviewer_pool_origin?: 'inherited' | 'project_override';
  review_pool_policy?: ReviewPoolPolicyProjection;
}

export interface ManagedProjectHandle {
  project_id: string;
  project_root: string;
  project_db: Database.Database;
  hierarchy?: ProjectHierarchyDefinition;
  settings?: ProjectSettingsProjection;
}

export interface PairingTicket {
  code: string;
  expires_at_ms: number;
  consumed: boolean;
  credential: Credential;
  bearer_token: string;
  csrf_token: string;
  authorized_project_ids: string[] | null;
  issuer_token_sha256: string | null;
  verify_issuer_live?: () => boolean | Promise<boolean>;
}

export interface MultiProjectHubOptions {
  initial_locale?: Locale;
  hasPersistedLocale?: () => boolean;
  projects?: readonly ManagedProjectHandle[];
  onLocaleChange?: (locale: Locale) => void | Promise<void>;
  /** Durable settings reader/writer callbacks bound to control authority! */
  getMachineSettings?: () => ProjectSettingsProjection | null;
  getSettings?: (projectId: string) => ProjectSettingsProjection | null;
  onUpdateMachineSetting?: (key: string, value: unknown, actorRef: string) => void | Promise<void>;
  onUpdateProjectOverride?: (projectId: string, key: string, value: unknown, actorRef: string) => void | Promise<void>;
  /** Durable persistence hook for resetting a sparse project override. */
  onResetOverride?: (projectId: string, key: string, actorRef: string) => void | Promise<void>;
  /** Durable persistence hook for updating host role seats, internal review seat, and/or external reviewer pool. */
  onUpdateReviewSeats?: (
    input: {
      scope: 'machine' | 'project';
      project_id: string | null;
      role_seats?: RoleSeatMatrixProjection;
      internal_review_seat?: InternalReviewSeatProjection;
      external_reviewer_pool?: ExternalReviewerSeatProjection[];
      review_pool_policy?: ReviewPoolPolicyProjection;
    },
    actorRef: string,
  ) => void | Promise<void>;
  /** Durable persistence hook for resetting a project-level review/role seat override back to machine defaults. */
  onResetReviewSeatOverride?: (
    projectId: string,
    target: 'role_seats' | 'internal_review_seat' | 'external_reviewer_pool' | 'all_seats',
    actorRef: string,
  ) => void | Promise<void>;
  /** Fine-grained project authorization predicate (fails closed when omitted!). */
  authorizeProject?: (projectId: string, credential: Credential, operation: string) => boolean | Promise<boolean>;
  /** Optional service status check (rejects writes when desired_service === 'stopped'). */
  serviceStatus?: () => { desired_service: string };
  /** Pinned allowed origin for Web UI HTML/assets & pairing exchange (e.g. `http://127.0.0.1:55556`). */
  allowed_origin?: string;
  /** Optional lazy getter for allowed_origin (used when ephemeral port 0 resolves at listen time). */
  getAllowedOrigin?: () => string | undefined;
  /** Optional wake-up hook invoked right after a plan is approved to kick the background runner immediately. */
  onRunApproved?: () => void;
  /** Optional live local adapter capability check reader (Item 02). */
  getCapabilityReports?: () => unknown[];
  /** Optional on-demand zero-model-call local adapter probe hook (refreshes capability_reports & live model catalog). */
  onProbeAdapters?: (
    adapterId?: string,
    options?: { forceCatalogRefresh?: boolean },
  ) => Promise<unknown[]>;
  /** Optional dynamic adapter model catalog reader (defaults to built-in + live discovered cache under control_root). */
  getAdapterCatalog?: () => AdapterCatalogEntry[];
  /** Optional control root directory for durable browser session persistence (`ui-browser-sessions.json`). */
  control_root?: string;
  /** Optional liveness check for the issuing control credential (SHA-256 hex of raw control token).
   * When configured, rotating or deleting the issuing control token immediately invalidates delegated browser sessions and pending pairing tickets. */
  isIssuerTokenActive?: (issuerTokenSha256: string) => boolean | Promise<boolean>;
  /** Optional control root & control_db accessor for authorized metered CLI qualification. */
  getControlContext?: () => { control_root: string; control_db: Database.Database | null; instance_id?: string } | null;
  /** Optional callback invoked on project lookup/list so newly registered projects attach cleanly. */
  onRefreshProjects?: () => void;
  /** Optional Web UI project lifecycle & ordering callbacks (browser human owner only). */
  onRegisterProjectFromUi?: (
    input: { workspace_path: string; display_name?: string | null },
    actorRef: string,
  ) => Promise<{ project_id: string; project_root: string; title: string; restored: boolean }>;
  onRemoveProjectFromUi?: (
    projectId: string,
    actorRef: string,
  ) => Promise<{ project_id: string; removed: boolean }>;
  getProjectDisplayOrder?: () => string[];
  onUpdateProjectDisplayOrder?: (projectIds: string[], actorRef: string) => string[] | Promise<string[]>;
  getProjectDisplayNames?: () => Record<string, string>;
  getActiveTaskCount?: (projectId: string) => number;
  /** Optional host-generated initial project config proposal callbacks. */
  hasProjectCustomSettings?: (projectId: string) => boolean;
  getProjectConfigProposal?: (projectId: string) => unknown | null;
  onProposeProjectConfig?: (
    projectId: string,
    input: { source_host?: unknown; rationale?: unknown; proposed_overrides?: unknown },
    actorRef: string,
  ) => unknown | Promise<unknown>;
  onDecideProjectConfigProposal?: (
    projectId: string,
    proposalId: string,
    decision: 'adopt' | 'dismiss',
    actorRef: string,
  ) => unknown | Promise<unknown>;
}

export interface MultiProjectHub {
  registerProject(handle: ManagedProjectHandle): void;
  unregisterProject(projectId: string): void;
  listProjects(): ManagedProjectHandle[];
  getProject(projectId: string): ManagedProjectHandle | undefined;
  getLocale(): Locale;
  hasPersistedLocale(): boolean;
  setLocale(locale: Locale): Promise<Locale>;
  /** Issue a single-use short-lived pairing code for authenticating a browser tab via POST /api/v1/ui/session/pair
   * (so live session/CSRF credentials are NEVER embedded in public HTML!). */
  issuePairingCode(input: {
    credential: Credential;
    bearer_token: string;
    csrf_token: string;
    ttl_seconds?: number;
    authorized_project_ids?: string[] | null;
    issuer_token_sha256?: string | null;
    verify_issuer_live?: () => boolean | Promise<boolean>;
  }): { pairing_code: string; expires_at: string };
  consumePairingCode(
    code: string,
    mode?: 'bearer' | 'cookie',
  ): Promise<
    | {
        session_mode: 'bearer';
        bearer_token: string;
        csrf_token: string;
        project_ids: string[];
        expires_at: string;
        absolute_expires_at: string;
      }
    | {
        session_mode: 'cookie';
        cookie_token: string;
        origin_key: string;
        csrf_token: string;
        project_ids: string[];
        expires_at: string;
        absolute_expires_at: string;
      }
    | null
  >;
  resolvePairedCredential(bearerToken: string): Promise<Credential | null>;
  resolveCookieCredential(
    cookieToken: string,
    originKey: string,
    onRenewed?: (maxAgeSeconds: number) => void,
  ): Promise<Credential | null>;
  getPairedSessionMeta(
    session: RequestSessionDescriptor | string,
  ): { session_id: string; created_at: string; expires_at: string; absolute_expires_at: string } | null;
  revokePairedSession(session: RequestSessionDescriptor | string): boolean;
  revokeAllPairedSessions(): { revoked_sessions: number; revoked_pairing_tickets: number };
  countActivePairedSessions(): number;
  grantProjectToPairedSession(
    session: RequestSessionDescriptor | string,
    projectId: string,
    scopes?: readonly string[],
  ): void;
  authorize(projectId: string, credential: Credential, operation: string): Promise<boolean>;
  readMachineSettings(): ProjectSettingsProjection;
  readProjectSettings(projectId: string): ProjectSettingsProjection;
  updateMachineSetting(key: string, value: unknown, actorRef: string): Promise<void>;
  updateProjectOverride(projectId: string, key: string, value: unknown, actorRef: string): Promise<void>;
  resetOverride(projectId: string, key: string, actorRef: string): Promise<void>;
  updateReviewSeats(
    input: {
      scope: 'machine' | 'project';
      project_id: string | null;
      role_seats?: RoleSeatMatrixProjection;
      internal_review_seat?: InternalReviewSeatProjection;
      external_reviewer_pool?: ExternalReviewerSeatProjection[];
      review_pool_policy?: ReviewPoolPolicyProjection;
    },
    actorRef: string,
  ): Promise<void>;
  resetReviewSeatOverride(
    projectId: string,
    target: 'role_seats' | 'internal_review_seat' | 'external_reviewer_pool' | 'all_seats',
    actorRef: string,
  ): Promise<void>;
  notifyRunApproved(): void;
  getCapabilityReports(): unknown[];
  probeAdapters(adapterId?: string, options?: { forceCatalogRefresh?: boolean }): Promise<unknown[]>;
  readAdapterCatalog(): AdapterCatalogEntry[];
  getControlContext(): { control_root: string; control_db: Database.Database | null; instance_id?: string } | null;
  registerProjectFromUi(
    input: { workspace_path: string; display_name?: string | null },
    actorRef: string,
  ): Promise<{ project_id: string; project_root: string; title: string; restored: boolean }>;
  removeProjectFromUi(projectId: string, actorRef: string): Promise<{ project_id: string; removed: boolean }>;
  getProjectDisplayOrder(): string[];
  updateProjectDisplayOrder(projectIds: string[], actorRef: string): Promise<string[]>;
  getProjectDisplayNames(): Record<string, string>;
  getActiveTaskCount(projectId: string): number;
  hasProjectCustomSettings(projectId: string): boolean;
  getProjectConfigProposal(projectId: string): unknown | null;
  proposeProjectConfig(
    projectId: string,
    input: { source_host?: unknown; rationale?: unknown; proposed_overrides?: unknown },
    actorRef: string,
  ): Promise<unknown>;
  decideProjectConfigProposal(
    projectId: string,
    proposalId: string,
    decision: 'adopt' | 'dismiss',
    actorRef: string,
  ): Promise<unknown>;
  readonly serviceStatus?: MultiProjectHubOptions['serviceStatus'];
  readonly allowed_origin?: string | undefined;
}

const DEFAULT_FALLBACK_SETTINGS: ProjectSettingsProjection = {
  machine_defaults: {
    total_active_operations: 4,
    login_startup: 'disabled',
    writing_attempts_per_project: 1,
    review_default: 'when_configured',
    design_content_languages: 'en',
  },
  project_overrides: {},
  internal_review_seat: { label: 'Internal Self-Review', model_id: null, enabled: true },
  external_reviewer_pool: [],
};

export const DELEGABLE_UI_SCOPES = new Set([
  'plan.read',
  'plan.propose',
  'acceptance.evaluate',
  'settings.read',
  'settings.update',
  'project.settings.read',
  'project.settings.update',
  'owner.decision',
]);

export const BROWSER_SESSION_TTL_SECONDS = 14 * 24 * 60 * 60; // 14-day sliding persistent local browser session
export const BROWSER_SESSION_ABSOLUTE_MAX_TTL_SECONDS = 30 * 24 * 60 * 60; // 30-day hard ceiling from creation
export const DEFAULT_PAIRING_TTL_SECONDS = 600; // 10-minute one-time pairing code fallback
const SESSION_SLIDING_PERSIST_INTERVAL_MS = 15 * 60 * 1000;
export const MAX_ACTIVE_BROWSER_SESSIONS = 32;
const PERSISTED_SESSION_SCHEMA_VERSION = 2;

interface PersistedCookieSessionRecord {
  session_id: string;
  created_seq?: number;
  cookie_token_sha256: string;
  origin_key_sha256: string;
  issuer_token_sha256: string;
  credential: Omit<Credential, 'csrf_token'>;
  authorized_project_ids: string[] | null;
  created_at_ms: number;
  last_seen_at_ms: number;
  expires_at_ms: number;
  absolute_expires_at_ms: number;
}

interface ActiveCookieSessionEntry {
  session_id: string;
  seq: number;
  cookie_token_sha256: string;
  origin_key_sha256: string;
  issuer_token_sha256: string;
  verify_issuer_live?: () => boolean | Promise<boolean>;
  credential: Credential;
  authorized_project_ids: string[] | null;
  created_at_ms: number;
  last_seen_at_ms: number;
  expires_at_ms: number;
  absolute_expires_at_ms: number;
}

interface ActiveBearerSessionEntry {
  session_id: string;
  seq: number;
  token_sha256: string;
  issuer_token_sha256: string | null;
  verify_issuer_live?: () => boolean | Promise<boolean>;
  credential: Credential;
  authorized_project_ids: string[] | null;
  created_at_ms: number;
  last_seen_at_ms: number;
  expires_at_ms: number;
  absolute_expires_at_ms: number;
}

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function isSha256Hex(val: unknown): val is string {
  return typeof val === 'string' && /^[a-f0-9]{64}$/.test(val);
}

function lstatOrNull(filePath: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(filePath);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && (err as { code?: string }).code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

function stripCsrfFromCredential(credential: Credential): Omit<Credential, 'csrf_token'> {
  const cloned = structuredClone(credential);
  delete cloned.csrf_token;
  return cloned;
}

function cleanupOpenConsoleTrampolines(controlRoot: string | null): void {
  if (!controlRoot) return;
  const dir = join(controlRoot, 'tmp-open-console');
  try {
    const dirSt = lstatOrNull(dir);
    if (!dirSt || dirSt.isSymbolicLink() || !dirSt.isDirectory()) return;
    for (const name of readdirSync(dir)) {
      if (!/^open-[a-f0-9-]+\.html$/.test(name)) continue;
      const full = join(dir, name);
      const st = lstatOrNull(full);
      if (st && !st.isSymbolicLink() && st.isFile()) {
        try { unlinkSync(full); } catch { /* best effort */ }
      }
    }
  } catch { /* non-fatal */ }
}

function readPersistedBrowserSessions(controlRoot: string | null): ActiveCookieSessionEntry[] {
  if (!controlRoot) return [];
  const filePath = join(controlRoot, 'ui-browser-sessions.json');
  try {
    const st = lstatOrNull(filePath);
    if (!st || st.isSymbolicLink() || !st.isFile()) return [];
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as {
      version?: unknown;
      sessions?: unknown;
    };
    if (!parsed || parsed.version !== PERSISTED_SESSION_SCHEMA_VERSION || !Array.isArray(parsed.sessions)) {
      return [];
    }
    const now = Date.now();
    const maxAbsSpanMs = BROWSER_SESSION_ABSOLUTE_MAX_TTL_SECONDS * 1000;
    const valid: ActiveCookieSessionEntry[] = [];
    for (let idx = 0; idx < parsed.sessions.length; idx += 1) {
      const item = parsed.sessions[idx];
      if (!item || typeof item !== 'object') continue;
      const rec = item as Partial<PersistedCookieSessionRecord>;
      if (
        !isSha256Hex(rec.cookie_token_sha256) ||
        !isSha256Hex(rec.origin_key_sha256) ||
        !isSha256Hex(rec.issuer_token_sha256) ||
        typeof rec.session_id !== 'string' ||
        !rec.session_id ||
        !rec.credential ||
        rec.credential.actor_kind !== 'browser' ||
        typeof rec.created_at_ms !== 'number' ||
        !Number.isFinite(rec.created_at_ms) ||
        typeof rec.expires_at_ms !== 'number' ||
        !Number.isFinite(rec.expires_at_ms) ||
        typeof rec.absolute_expires_at_ms !== 'number' ||
        !Number.isFinite(rec.absolute_expires_at_ms)
      ) {
        continue;
      }
      const clampedAbsolute = Math.min(rec.absolute_expires_at_ms, rec.created_at_ms + maxAbsSpanMs);
      const clampedExpires = Math.min(rec.expires_at_ms, clampedAbsolute);
      if (clampedAbsolute <= now || clampedExpires <= now) continue;

      // Re-mint a fresh ephemeral CSRF token in memory on restart (ZERO plaintext csrf_token on disk!).
      const freshCsrf = `mf-csrf-${randomUUID()}`;
      const credClone = stripCsrfFromCredential(rec.credential as Credential) as Credential;
      credClone.csrf_token = freshCsrf;
      // Legacy v2 files written prior to created_seq persisted sessions in descending creation order
      // (newest at index 0, oldest at index length - 1), so reverse the file index when created_seq is absent.
      const persistedSeq =
        typeof rec.created_seq === 'number' && Number.isSafeInteger(rec.created_seq) && rec.created_seq >= 0
          ? rec.created_seq
          : parsed.sessions.length - 1 - idx;
      valid.push({
        session_id: rec.session_id,
        seq: persistedSeq,
        cookie_token_sha256: rec.cookie_token_sha256,
        origin_key_sha256: rec.origin_key_sha256,
        issuer_token_sha256: rec.issuer_token_sha256,
        credential: credClone,
        authorized_project_ids: Array.isArray(rec.authorized_project_ids)
          ? [...new Set(rec.authorized_project_ids.filter((id): id is string => typeof id === 'string'))]
          : null,
        created_at_ms: rec.created_at_ms,
        last_seen_at_ms:
          typeof rec.last_seen_at_ms === 'number' && Number.isFinite(rec.last_seen_at_ms)
            ? rec.last_seen_at_ms
            : rec.created_at_ms,
        expires_at_ms: clampedExpires,
        absolute_expires_at_ms: clampedAbsolute,
      });
    }
    return valid
      .sort((a, b) => a.created_at_ms - b.created_at_ms || a.seq - b.seq)
      .slice(-MAX_ACTIVE_BROWSER_SESSIONS);
  } catch {
    return [];
  }
}

function writePersistedBrowserSessions(
  controlRoot: string | null,
  sessions: Iterable<ActiveCookieSessionEntry>,
): void {
  if (!controlRoot) return;
  const filePath = join(controlRoot, 'ui-browser-sessions.json');
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  let createdTmp = false;
  try {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const existing = lstatOrNull(filePath);
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
      throw new ProtocolError(
        'CONFLICT',
        'Refusing to write browser session persistence file through symlink or non-file.',
        'SESSION_PERSISTENCE_FAILED',
      );
    }
    const now = Date.now();
    const persisted: PersistedCookieSessionRecord[] = [...sessions]
      .filter((s) => s.expires_at_ms > now && s.absolute_expires_at_ms > now)
      .sort((a, b) => a.created_at_ms - b.created_at_ms || a.seq - b.seq)
      .slice(-MAX_ACTIVE_BROWSER_SESSIONS)
      .map((s) => ({
        session_id: s.session_id,
        created_seq: s.seq,
        cookie_token_sha256: s.cookie_token_sha256,
        origin_key_sha256: s.origin_key_sha256,
        issuer_token_sha256: s.issuer_token_sha256,
        credential: stripCsrfFromCredential(s.credential),
        authorized_project_ids: s.authorized_project_ids ? [...s.authorized_project_ids] : null,
        created_at_ms: s.created_at_ms,
        last_seen_at_ms: s.last_seen_at_ms,
        expires_at_ms: Math.min(s.expires_at_ms, s.absolute_expires_at_ms),
        absolute_expires_at_ms: s.absolute_expires_at_ms,
      }));
    const payload = JSON.stringify(
      {
        version: PERSISTED_SESSION_SCHEMA_VERSION,
        updated_at: new Date(now).toISOString(),
        sessions: persisted,
      },
      null,
      2,
    );
    const flags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      (fsConstants.O_NOFOLLOW ?? 0);
    const fd = openSync(tmpPath, flags, 0o600);
    createdTmp = true;
    try {
      writeFileSync(fd, payload, 'utf8');
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, filePath);
    createdTmp = false;
  } catch (err) {
    if (createdTmp) {
      try { unlinkSync(tmpPath); } catch { /* ignore cleanup error */ }
    }
    if (err instanceof ProtocolError) throw err;
    throw new ProtocolError(
      'CONFLICT',
      `Failed to persist browser session state: ${err instanceof Error ? err.message : String(err)}`,
      'SESSION_PERSISTENCE_FAILED',
    );
  }
}

export function createMultiProjectHub(options: MultiProjectHubOptions = {}): MultiProjectHub {
  const handles = new Map<string, ManagedProjectHandle>();
  let refreshing = false;
  const triggerRefresh = (): void => {
    if (refreshing || !options.onRefreshProjects) return;
    refreshing = true;
    try {
      options.onRefreshProjects();
    } catch { /* non-fatal */ }
    finally {
      refreshing = false;
    }
  };

  for (const p of options.projects ?? []) {
    handles.set(p.project_id, p);
  }
  let currentLocale: Locale = options.initial_locale ?? 'zh-CN';
  let localeExplicitlySet = Boolean(options.hasPersistedLocale?.());
  const pairingTickets = new Map<string, PairingTicket>();
  const activeCookieSessions = new Map<string, ActiveCookieSessionEntry>();
  const activeBearerSessions = new Map<string, ActiveBearerSessionEntry>();
  const projectRestrictionsByCsrf = new Map<string, string[]>();
  let sessionSeqCounter = 0;

  const getPersistRoot = (): string | null =>
    options.control_root ?? options.getControlContext?.()?.control_root ?? null;

  let cachedInstVersion = '';
  let cachedInstControlHashes: Set<string> | null = null;
  const readInstallationControlHashes = (): Set<string> | null => {
    const root = getPersistRoot();
    if (!root) return null;
    const instPath = join(root, 'installation.json');
    try {
      const st = lstatSync(instPath, { bigint: true });
      if (st.isSymbolicLink() || !st.isFile()) return new Set();
      const ver = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
      if (ver !== cachedInstVersion || cachedInstControlHashes === null) {
        const parsed = JSON.parse(readFileSync(instPath, 'utf8')) as {
          userInstallations?: Record<string, { actor_kind?: string }>;
        };
        const hashes = new Set<string>();
        for (const [tok, cred] of Object.entries(parsed?.userInstallations ?? {})) {
          if (cred && cred.actor_kind === 'control') {
            hashes.add(sha256Hex(tok));
          }
        }
        cachedInstVersion = ver;
        cachedInstControlHashes = hashes;
      }
      return cachedInstControlHashes;
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && (err as { code?: string }).code === 'ENOENT') {
        cachedInstVersion = '';
        cachedInstControlHashes = null;
        return null;
      }
      return new Set();
    }
  };

  const isEntryIssuerActive = async (
    issuerTokenSha256: string | null,
    verifyLive?: () => boolean | Promise<boolean>,
  ): Promise<boolean> => {
    if (options.isIssuerTokenActive) {
      if (!issuerTokenSha256) return false;
      if (!(await options.isIssuerTokenActive(issuerTokenSha256))) return false;
    } else {
      const instHashes = readInstallationControlHashes();
      if (instHashes !== null) {
        if (!issuerTokenSha256 || !instHashes.has(issuerTokenSha256)) return false;
      }
    }
    if (verifyLive) {
      if (!(await verifyLive())) return false;
    }
    return true;
  };

  const deleteCsrfRestriction = (cred: Credential): void => {
    if (cred.csrf_token) projectRestrictionsByCsrf.delete(cred.csrf_token);
  };

  const pruneExpiredInMemory = (): boolean => {
    const now = Date.now();
    let cookieChanged = false;
    for (const [hash, entry] of activeCookieSessions.entries()) {
      if (entry.expires_at_ms <= now || entry.absolute_expires_at_ms <= now) {
        activeCookieSessions.delete(hash);
        deleteCsrfRestriction(entry.credential);
        cookieChanged = true;
      }
    }
    for (const [hash, entry] of activeBearerSessions.entries()) {
      if (entry.expires_at_ms <= now || entry.absolute_expires_at_ms <= now) {
        activeBearerSessions.delete(hash);
        deleteCsrfRestriction(entry.credential);
      }
    }
    return cookieChanged;
  };

  const computeOverflowEvictions = (
    cookieMap: Map<string, ActiveCookieSessionEntry>,
    bearerMap: Map<string, ActiveBearerSessionEntry>,
  ): Array<{ kind: 'cookie' | 'bearer'; key: string; csrf?: string }> => {
    const total = cookieMap.size + bearerMap.size;
    if (total <= MAX_ACTIVE_BROWSER_SESSIONS) return [];
    const combined: Array<{
      kind: 'cookie' | 'bearer';
      key: string;
      last_seen_at_ms: number;
      created_at_ms: number;
      seq: number;
      csrf?: string;
    }> = [];
    for (const [k, v] of cookieMap.entries()) {
      combined.push({
        kind: 'cookie',
        key: k,
        last_seen_at_ms: v.last_seen_at_ms,
        created_at_ms: v.created_at_ms,
        seq: v.seq,
        ...(v.credential.csrf_token ? { csrf: v.credential.csrf_token } : {}),
      });
    }
    for (const [k, v] of bearerMap.entries()) {
      combined.push({
        kind: 'bearer',
        key: k,
        last_seen_at_ms: v.last_seen_at_ms,
        created_at_ms: v.created_at_ms,
        seq: v.seq,
        ...(v.credential.csrf_token ? { csrf: v.credential.csrf_token } : {}),
      });
    }
    combined.sort(
      (a, b) => a.created_at_ms - b.created_at_ms || a.seq - b.seq,
    );
    return combined.slice(0, total - MAX_ACTIVE_BROWSER_SESSIONS);
  };

  const applyOverflowEvictionsInMemory = (): void => {
    const evictions = computeOverflowEvictions(activeCookieSessions, activeBearerSessions);
    for (const ev of evictions) {
      if (ev.kind === 'cookie') activeCookieSessions.delete(ev.key);
      else activeBearerSessions.delete(ev.key);
      if (ev.csrf) projectRestrictionsByCsrf.delete(ev.csrf);
    }
  };

  const persistCookieSessionsStrict = (entries: Iterable<ActiveCookieSessionEntry>): void => {
    writePersistedBrowserSessions(getPersistRoot(), entries);
  };

  const persistCookieSessionsBestEffort = (): void => {
    try {
      writePersistedBrowserSessions(getPersistRoot(), activeCookieSessions.values());
    } catch { /* non-fatal during background expiry prune */ }
  };

  const resolveSessionDescriptor = (
    session: RequestSessionDescriptor | string,
  ): { kind: 'cookie'; entry: ActiveCookieSessionEntry } | { kind: 'bearer'; entry: ActiveBearerSessionEntry } | null => {
    if (typeof session === 'string') {
      const entry = activeBearerSessions.get(sha256Hex(session));
      return entry ? { kind: 'bearer', entry } : null;
    }
    if (session.kind === 'bearer') {
      const entry = activeBearerSessions.get(sha256Hex(session.bearer_token));
      return entry ? { kind: 'bearer', entry } : null;
    }
    const entry = activeCookieSessions.get(sha256Hex(session.cookie_token));
    if (!entry) return null;
    if (!equalSecret(sha256Hex(session.origin_key), entry.origin_key_sha256)) return null;
    return { kind: 'cookie', entry };
  };

  const loadedPersisted = readPersistedBrowserSessions(getPersistRoot())
    .sort((a, b) => a.created_at_ms - b.created_at_ms || a.seq - b.seq);
  for (const persisted of loadedPersisted) {
    persisted.seq = ++sessionSeqCounter;
    activeCookieSessions.set(persisted.cookie_token_sha256, persisted);
    if (persisted.authorized_project_ids !== null && persisted.credential.csrf_token) {
      projectRestrictionsByCsrf.set(persisted.credential.csrf_token, [...persisted.authorized_project_ids]);
    }
  }
  applyOverflowEvictionsInMemory();

  return {
    registerProject(handle) {
      handles.set(handle.project_id, handle);
    },
    unregisterProject(projectId) {
      handles.delete(projectId);
    },
    listProjects() {
      triggerRefresh();
      const order = options.getProjectDisplayOrder?.() ?? [];
      const rank = new Map(order.map((id, idx) => [id, idx]));
      return [...handles.values()].sort((a, b) => {
        const ra = rank.has(a.project_id) ? rank.get(a.project_id)! : Number.MAX_SAFE_INTEGER;
        const rb = rank.has(b.project_id) ? rank.get(b.project_id)! : Number.MAX_SAFE_INTEGER;
        if (ra !== rb) return ra - rb;
        return a.project_id.localeCompare(b.project_id);
      });
    },
    getProject(projectId) {
      if (!handles.has(projectId)) triggerRefresh();
      return handles.get(projectId);
    },
    getLocale() {
      return currentLocale;
    },
    hasPersistedLocale() {
      return localeExplicitlySet || Boolean(options.hasPersistedLocale?.());
    },
    async setLocale(locale) {
      if (locale !== 'en' && locale !== 'zh-CN') {
        throw new ProtocolError('INVALID_ARGUMENT', 'Locale must be "en" or "zh-CN".');
      }
      currentLocale = locale;
      localeExplicitlySet = true;
      if (options.onLocaleChange) await options.onLocaleChange(locale);
      return currentLocale;
    },
    issuePairingCode({
      credential,
      bearer_token,
      csrf_token,
      ttl_seconds,
      authorized_project_ids,
      issuer_token_sha256,
      verify_issuer_live,
    }) {
      const code = `${randomUUID()}-${randomUUID()}`;
      const ttl = Math.max(30, Math.min(900, ttl_seconds ?? DEFAULT_PAIRING_TTL_SECONDS));
      const expiresAtMs = Date.now() + ttl * 1000;
      pairingTickets.set(code, {
        code,
        expires_at_ms: expiresAtMs,
        consumed: false,
        credential: structuredClone(credential),
        bearer_token,
        csrf_token,
        authorized_project_ids: authorized_project_ids ? [...new Set(authorized_project_ids)] : null,
        issuer_token_sha256: issuer_token_sha256 ?? null,
        ...(verify_issuer_live ? { verify_issuer_live } : {}),
      });
      return { pairing_code: code, expires_at: new Date(expiresAtMs).toISOString() };
    },
    async consumePairingCode(rawCode, mode = 'bearer') {
      const now = Date.now();
      for (const [k, ticket] of pairingTickets.entries()) {
        if (ticket.expires_at_ms <= now || ticket.consumed) pairingTickets.delete(k);
      }
      for (const [k, ticket] of pairingTickets.entries()) {
        if (equalSecret(k, rawCode)) {
          ticket.consumed = true;
          pairingTickets.delete(k);
          const issuerOk = await isEntryIssuerActive(ticket.issuer_token_sha256, ticket.verify_issuer_live);
          if (!issuerOk) return null;

          pruneExpiredInMemory();
          const absoluteExpiresAtMs = now + BROWSER_SESSION_ABSOLUTE_MAX_TTL_SECONDS * 1000;
          const expiresAtMs = Math.min(now + BROWSER_SESSION_TTL_SECONDS * 1000, absoluteExpiresAtMs);
          const projectIds = (ticket.authorized_project_ids ?? ticket.credential.authorized_project_ids ?? []).filter(
            (id) =>
              (!ticket.credential.authorized_project_ids || ticket.credential.authorized_project_ids.includes(id)) &&
              (!ticket.credential.project_scopes || (ticket.credential.project_scopes[id]?.length ?? 0) > 0),
          );

          if (mode === 'cookie') {
            const cookieToken = `mf-ck-${randomUUID()}-${randomUUID()}`;
            const originKey = `mf-org-${randomUUID()}-${randomUUID()}`;
            const cookieHash = sha256Hex(cookieToken);
            const originHash = sha256Hex(originKey);
            const issuerHash = isSha256Hex(ticket.issuer_token_sha256)
              ? ticket.issuer_token_sha256
              : sha256Hex(`ephemeral:${randomUUID()}`);
            const entry: ActiveCookieSessionEntry = {
              session_id: randomUUID(),
              seq: ++sessionSeqCounter,
              cookie_token_sha256: cookieHash,
              origin_key_sha256: originHash,
              issuer_token_sha256: issuerHash,
              ...(ticket.verify_issuer_live ? { verify_issuer_live: ticket.verify_issuer_live } : {}),
              credential: structuredClone(ticket.credential),
              authorized_project_ids: ticket.authorized_project_ids ? [...ticket.authorized_project_ids] : null,
              created_at_ms: now,
              last_seen_at_ms: now,
              expires_at_ms: expiresAtMs,
              absolute_expires_at_ms: absoluteExpiresAtMs,
            };
            const nextCookies = new Map(activeCookieSessions);
            nextCookies.set(cookieHash, entry);
            const evictions = computeOverflowEvictions(nextCookies, activeBearerSessions);
            for (const ev of evictions) {
              if (ev.kind === 'cookie') nextCookies.delete(ev.key);
            }
            // Fail closed: persist durably BEFORE activating the cookie session in memory!
            persistCookieSessionsStrict(nextCookies.values());
            activeCookieSessions.set(cookieHash, entry);
            if (entry.authorized_project_ids !== null && entry.credential.csrf_token) {
              projectRestrictionsByCsrf.set(entry.credential.csrf_token, [...entry.authorized_project_ids]);
            }
            applyOverflowEvictionsInMemory();
            cleanupOpenConsoleTrampolines(getPersistRoot());
            return {
              session_mode: 'cookie',
              cookie_token: cookieToken,
              origin_key: originKey,
              csrf_token: ticket.csrf_token,
              expires_at: new Date(expiresAtMs).toISOString(),
              absolute_expires_at: new Date(absoluteExpiresAtMs).toISOString(),
              project_ids: projectIds,
            };
          }

          const tokenHash = sha256Hex(ticket.bearer_token);
          const entry: ActiveBearerSessionEntry = {
            session_id: randomUUID(),
            seq: ++sessionSeqCounter,
            token_sha256: tokenHash,
            issuer_token_sha256: ticket.issuer_token_sha256,
            ...(ticket.verify_issuer_live ? { verify_issuer_live: ticket.verify_issuer_live } : {}),
            credential: structuredClone(ticket.credential),
            authorized_project_ids: ticket.authorized_project_ids ? [...ticket.authorized_project_ids] : null,
            created_at_ms: now,
            last_seen_at_ms: now,
            expires_at_ms: expiresAtMs,
            absolute_expires_at_ms: absoluteExpiresAtMs,
          };
          activeBearerSessions.set(tokenHash, entry);
          if (entry.authorized_project_ids !== null && entry.credential.csrf_token) {
            projectRestrictionsByCsrf.set(entry.credential.csrf_token, [...entry.authorized_project_ids]);
          }
          const cookieCountBefore = activeCookieSessions.size;
          applyOverflowEvictionsInMemory();
          if (activeCookieSessions.size !== cookieCountBefore) {
            persistCookieSessionsBestEffort();
          }
          return {
            session_mode: 'bearer',
            bearer_token: ticket.bearer_token,
            csrf_token: ticket.csrf_token,
            expires_at: new Date(expiresAtMs).toISOString(),
            absolute_expires_at: new Date(absoluteExpiresAtMs).toISOString(),
            project_ids: projectIds,
          };
        }
      }
      return null;
    },
    async resolvePairedCredential(bearerToken) {
      const tokenHash = sha256Hex(bearerToken);
      const entry = activeBearerSessions.get(tokenHash);
      if (!entry) return null;
      const now = Date.now();
      if (entry.expires_at_ms <= now || entry.absolute_expires_at_ms <= now) {
        activeBearerSessions.delete(tokenHash);
        deleteCsrfRestriction(entry.credential);
        return null;
      }
      if (!(await isEntryIssuerActive(entry.issuer_token_sha256, entry.verify_issuer_live))) {
        activeBearerSessions.delete(tokenHash);
        deleteCsrfRestriction(entry.credential);
        return null;
      }
      if (now - entry.last_seen_at_ms >= SESSION_SLIDING_PERSIST_INTERVAL_MS) {
        entry.last_seen_at_ms = now;
        entry.expires_at_ms = Math.min(now + BROWSER_SESSION_TTL_SECONDS * 1000, entry.absolute_expires_at_ms);
      }
      return structuredClone(entry.credential);
    },
    async resolveCookieCredential(cookieToken, originKey, onRenewed) {
      const cookieHash = sha256Hex(cookieToken);
      const entry = activeCookieSessions.get(cookieHash);
      if (!entry) return null;
      if (!equalSecret(sha256Hex(originKey), entry.origin_key_sha256)) return null;
      const now = Date.now();
      if (entry.expires_at_ms <= now || entry.absolute_expires_at_ms <= now) {
        activeCookieSessions.delete(cookieHash);
        deleteCsrfRestriction(entry.credential);
        persistCookieSessionsBestEffort();
        return null;
      }
      if (!(await isEntryIssuerActive(entry.issuer_token_sha256, entry.verify_issuer_live))) {
        activeCookieSessions.delete(cookieHash);
        deleteCsrfRestriction(entry.credential);
        persistCookieSessionsBestEffort();
        return null;
      }
      if (now - entry.last_seen_at_ms >= SESSION_SLIDING_PERSIST_INTERVAL_MS) {
        const prevLastSeen = entry.last_seen_at_ms;
        const prevExpires = entry.expires_at_ms;
        entry.last_seen_at_ms = now;
        entry.expires_at_ms = Math.min(now + BROWSER_SESSION_TTL_SECONDS * 1000, entry.absolute_expires_at_ms);
        try {
          persistCookieSessionsStrict(activeCookieSessions.values());
          const remainingSec = Math.max(1, Math.floor((entry.expires_at_ms - now) / 1000));
          onRenewed?.(remainingSec);
        } catch {
          // Do not advance memory beyond disk if persistence temporarily fails.
          entry.last_seen_at_ms = prevLastSeen;
          entry.expires_at_ms = prevExpires;
        }
      }
      return structuredClone(entry.credential);
    },
    getPairedSessionMeta(session) {
      const resolved = resolveSessionDescriptor(session);
      if (!resolved) return null;
      const now = Date.now();
      const { entry } = resolved;
      if (entry.expires_at_ms <= now || entry.absolute_expires_at_ms <= now) return null;
      return {
        session_id: entry.session_id,
        created_at: new Date(entry.created_at_ms).toISOString(),
        expires_at: new Date(entry.expires_at_ms).toISOString(),
        absolute_expires_at: new Date(entry.absolute_expires_at_ms).toISOString(),
      };
    },
    revokePairedSession(session) {
      const resolved = resolveSessionDescriptor(session);
      if (!resolved) return false;
      if (resolved.kind === 'cookie') {
        const nextCookies = new Map(activeCookieSessions);
        nextCookies.delete(resolved.entry.cookie_token_sha256);
        // Fail closed: persist revocation BEFORE deleting from memory or reporting success!
        persistCookieSessionsStrict(nextCookies.values());
        activeCookieSessions.delete(resolved.entry.cookie_token_sha256);
        deleteCsrfRestriction(resolved.entry.credential);
        return true;
      }
      activeBearerSessions.delete(resolved.entry.token_sha256);
      deleteCsrfRestriction(resolved.entry.credential);
      return true;
    },
    revokeAllPairedSessions() {
      // Invalidate all in-memory pending pairing tickets IMMEDIATELY even if disk write subsequently fails!
      const revokedTickets = pairingTickets.size;
      pairingTickets.clear();
      const persistRoot = getPersistRoot();
      const sessionFileExists = persistRoot ? lstatOrNull(join(persistRoot, 'ui-browser-sessions.json')) !== null : false;
      if (activeCookieSessions.size > 0 || sessionFileExists) {
        // Fail closed: persist empty session list BEFORE clearing active sessions or reporting logout-all success!
        persistCookieSessionsStrict([]);
      }
      const revokedSessions = activeCookieSessions.size + activeBearerSessions.size;
      activeCookieSessions.clear();
      activeBearerSessions.clear();
      projectRestrictionsByCsrf.clear();
      return { revoked_sessions: revokedSessions, revoked_pairing_tickets: revokedTickets };
    },
    countActivePairedSessions() {
      if (pruneExpiredInMemory()) persistCookieSessionsBestEffort();
      return activeCookieSessions.size + activeBearerSessions.size;
    },
    grantProjectToPairedSession(session, projectId, scopes) {
      const resolved = resolveSessionDescriptor(session);
      if (!resolved) return;
      const { entry } = resolved;
      const grantScopes = scopes && scopes.length > 0 ? [...new Set(scopes)] : [...entry.credential.scopes];
      const nextAuthorized = Array.isArray(entry.authorized_project_ids) && !entry.authorized_project_ids.includes(projectId)
        ? [...entry.authorized_project_ids, projectId]
        : entry.authorized_project_ids;
      const nextCredAuthorized = Array.isArray(entry.credential.authorized_project_ids) && !entry.credential.authorized_project_ids.includes(projectId)
        ? [...entry.credential.authorized_project_ids, projectId]
        : entry.credential.authorized_project_ids;
      const nextProjectScopes = entry.credential.project_scopes
        ? { ...entry.credential.project_scopes, [projectId]: grantScopes }
        : undefined;

      if (resolved.kind === 'cookie') {
        const cookieEntry = resolved.entry;
        const updatedEntry: ActiveCookieSessionEntry = {
          ...cookieEntry,
          authorized_project_ids: nextAuthorized,
          credential: {
            ...cookieEntry.credential,
            ...(nextCredAuthorized !== undefined ? { authorized_project_ids: nextCredAuthorized } : {}),
            ...(nextProjectScopes !== undefined ? { project_scopes: nextProjectScopes } : {}),
          },
        };
        const nextCookies = new Map(activeCookieSessions);
        nextCookies.set(cookieEntry.cookie_token_sha256, updatedEntry);
        persistCookieSessionsStrict(nextCookies.values());
        activeCookieSessions.set(cookieEntry.cookie_token_sha256, updatedEntry);
        if (updatedEntry.credential.csrf_token) {
          const restricted = projectRestrictionsByCsrf.get(updatedEntry.credential.csrf_token);
          if (restricted && !restricted.includes(projectId)) {
            projectRestrictionsByCsrf.set(updatedEntry.credential.csrf_token, [...restricted, projectId]);
          }
        }
        return;
      }

      entry.authorized_project_ids = nextAuthorized;
      if (nextCredAuthorized !== undefined) entry.credential.authorized_project_ids = nextCredAuthorized;
      if (nextProjectScopes !== undefined) entry.credential.project_scopes = nextProjectScopes;
      if (entry.credential.csrf_token) {
        const restricted = projectRestrictionsByCsrf.get(entry.credential.csrf_token);
        if (restricted && !restricted.includes(projectId)) {
          projectRestrictionsByCsrf.set(entry.credential.csrf_token, [...restricted, projectId]);
        }
      }
    },
    async authorize(projectId, credential, operation) {
      if (!credential.scopes.includes(operation) || !credential.actor.permissions.includes(operation)) {
        return false;
      }
      if (Array.isArray(credential.authorized_project_ids) && !credential.authorized_project_ids.includes(projectId)) {
        return false;
      }
      if (credential.project_scopes && !credential.project_scopes[projectId]?.includes(operation)) {
        return false;
      }
      if (credential.csrf_token) {
        const restrictedProjects = projectRestrictionsByCsrf.get(credential.csrf_token);
        if (restrictedProjects && !restrictedProjects.includes(projectId)) {
          return false;
        }
      }
      // FAIL CLOSED when no project-grant resolver is configured!
      if (!options.authorizeProject) {
        return false;
      }
      return Boolean(await options.authorizeProject(projectId, credential, operation));
    },
    readMachineSettings() {
      if (options.getMachineSettings) {
        const persisted = options.getMachineSettings();
        if (persisted) return persisted;
      }
      const firstHandle = handles.values().next().value as ManagedProjectHandle | undefined;
      if (firstHandle) {
        const cfg = options.getSettings?.(firstHandle.project_id) ?? firstHandle.settings;
        if (cfg) {
          return {
            machine_defaults: { ...cfg.machine_defaults },
            project_overrides: {},
            ...(cfg.role_seats ? { role_seats: structuredClone(cfg.role_seats) } : {}),
            internal_review_seat: structuredClone(cfg.internal_review_seat),
            external_reviewer_pool: structuredClone(cfg.external_reviewer_pool),
            external_reviewer_pool_origin: 'inherited',
            ...(cfg.review_pool_policy ? { review_pool_policy: structuredClone(cfg.review_pool_policy) } : {}),
          };
        }
      }
      return structuredClone(DEFAULT_FALLBACK_SETTINGS);
    },
    readProjectSettings(projectId) {
      if (options.getSettings) {
        const persisted = options.getSettings(projectId);
        if (persisted) return persisted;
      }
      const handle = handles.get(projectId);
      return handle?.settings ?? structuredClone(DEFAULT_FALLBACK_SETTINGS);
    },
    async updateMachineSetting(key, value, actorRef) {
      if (!options.onUpdateMachineSetting) {
        throw new ProtocolError('FORBIDDEN', 'Durable settings persistence is not configured on this installation.');
      }
      await options.onUpdateMachineSetting(key, value, actorRef);
      for (const handle of handles.values()) {
        if (handle.settings) handle.settings.machine_defaults[key] = value;
      }
    },
    async updateProjectOverride(projectId, key, value, actorRef) {
      if (!options.onUpdateProjectOverride) {
        throw new ProtocolError('FORBIDDEN', 'Durable project settings persistence is not configured on this installation.');
      }
      await options.onUpdateProjectOverride(projectId, key, value, actorRef);
      const handle = handles.get(projectId);
      if (handle?.settings) handle.settings.project_overrides[key] = value;
    },
    async resetOverride(projectId, key, actorRef) {
      if (!options.onResetOverride) {
        throw new ProtocolError('FORBIDDEN', 'Durable project settings reset is not configured on this installation.');
      }
      await options.onResetOverride(projectId, key, actorRef);
      const handle = handles.get(projectId);
      if (handle?.settings && Object.hasOwn(handle.settings.project_overrides, key)) {
        delete handle.settings.project_overrides[key];
      }
    },
    async updateReviewSeats(input, actorRef) {
      if (!options.onUpdateReviewSeats) {
        throw new ProtocolError('FORBIDDEN', 'Durable review seat persistence is not configured on this installation.');
      }
      await options.onUpdateReviewSeats(input, actorRef);
      if (input.scope === 'project' && input.project_id) {
        const handle = handles.get(input.project_id);
        if (handle?.settings) {
          if (input.role_seats) {
            const normRole = structuredClone(input.role_seats);
            normRole.seats.internal_review.enabled = true;
            handle.settings.role_seats = { ...normRole, origin: 'project_override' };
            handle.settings.internal_review_seat = {
              ...structuredClone(normRole.seats.internal_review),
              enabled: true,
              origin: 'project_override',
            };
          }
          if (input.internal_review_seat) {
            handle.settings.internal_review_seat = { ...structuredClone(input.internal_review_seat), enabled: true, origin: 'project_override' };
          }
          if (input.external_reviewer_pool) {
            handle.settings.external_reviewer_pool = structuredClone(input.external_reviewer_pool);
            handle.settings.external_reviewer_pool_origin = 'project_override';
          }
          if (input.review_pool_policy) {
            handle.settings.review_pool_policy = { ...structuredClone(input.review_pool_policy), origin: 'project_override' };
          }
        }
      } else if (input.scope === 'machine') {
        for (const handle of handles.values()) {
          if (!handle.settings) continue;
          if (input.role_seats && handle.settings.role_seats?.origin !== 'project_override') {
            const normRole = structuredClone(input.role_seats);
            normRole.seats.internal_review.enabled = true;
            handle.settings.role_seats = { ...normRole, origin: 'inherited' };
            handle.settings.internal_review_seat = {
              ...structuredClone(normRole.seats.internal_review),
              enabled: true,
              origin: 'inherited',
            };
          }
          if (input.internal_review_seat && handle.settings.internal_review_seat.origin !== 'project_override') {
            handle.settings.internal_review_seat = { ...structuredClone(input.internal_review_seat), enabled: true, origin: 'inherited' };
          }
          if (input.external_reviewer_pool && handle.settings.external_reviewer_pool_origin !== 'project_override') {
            handle.settings.external_reviewer_pool = structuredClone(input.external_reviewer_pool);
            handle.settings.external_reviewer_pool_origin = 'inherited';
          }
          if (input.review_pool_policy && handle.settings.review_pool_policy?.origin !== 'project_override') {
            handle.settings.review_pool_policy = { ...structuredClone(input.review_pool_policy), origin: 'inherited' };
          }
        }
      }
    },
    async resetReviewSeatOverride(projectId, target, actorRef) {
      if (!options.onResetReviewSeatOverride) {
        throw new ProtocolError('FORBIDDEN', 'Durable review seat reset is not configured on this installation.');
      }
      await options.onResetReviewSeatOverride(projectId, target, actorRef);
      const handle = handles.get(projectId);
      if (handle?.settings) {
        if (target === 'role_seats' || target === 'all_seats') {
          if (handle.settings.role_seats) handle.settings.role_seats.origin = 'inherited';
          handle.settings.internal_review_seat.origin = 'inherited';
        }
        if (target === 'internal_review_seat') handle.settings.internal_review_seat.origin = 'inherited';
        if (target === 'external_reviewer_pool' || target === 'all_seats') {
          handle.settings.external_reviewer_pool_origin = 'inherited';
          if (handle.settings.review_pool_policy) handle.settings.review_pool_policy.origin = 'inherited';
        }
      }
    },
    notifyRunApproved() {
      options.onRunApproved?.();
    },
    getCapabilityReports() {
      return options.getCapabilityReports?.() ?? [];
    },
    async probeAdapters(adapterId?: string, probeOptions?: { forceCatalogRefresh?: boolean }) {
      if (options.onProbeAdapters) {
        return await options.onProbeAdapters(adapterId, probeOptions);
      }
      return options.getCapabilityReports?.() ?? [];
    },
    readAdapterCatalog() {
      if (options.getAdapterCatalog) {
        return options.getAdapterCatalog();
      }
      return readEffectiveAdapterModelCatalog(options.getControlContext?.()?.control_root ?? null);
    },
    getControlContext() {
      return options.getControlContext?.() ?? null;
    },
    async registerProjectFromUi(input, actorRef) {
      if (!options.onRegisterProjectFromUi) {
        throw new ProtocolError('FORBIDDEN', 'Web UI project registration is not configured on this installation.');
      }
      return await options.onRegisterProjectFromUi(input, actorRef);
    },
    async removeProjectFromUi(projectId, actorRef) {
      if (!options.onRemoveProjectFromUi) {
        throw new ProtocolError('FORBIDDEN', 'Web UI project removal is not configured on this installation.');
      }
      return await options.onRemoveProjectFromUi(projectId, actorRef);
    },
    getProjectDisplayOrder() {
      return options.getProjectDisplayOrder?.() ?? [];
    },
    async updateProjectDisplayOrder(projectIds, actorRef) {
      if (!options.onUpdateProjectDisplayOrder) {
        throw new ProtocolError('FORBIDDEN', 'Project display order persistence is not configured on this installation.');
      }
      return await options.onUpdateProjectDisplayOrder(projectIds, actorRef);
    },
    getProjectDisplayNames() {
      return options.getProjectDisplayNames?.() ?? {};
    },
    getActiveTaskCount(projectId) {
      return options.getActiveTaskCount?.(projectId) ?? 0;
    },
    hasProjectCustomSettings(projectId) {
      if (options.hasProjectCustomSettings) return options.hasProjectCustomSettings(projectId);
      const cfg = this.readProjectSettings(projectId);
      return (
        Object.keys(cfg.project_overrides).length > 0 ||
        cfg.role_seats?.origin === 'project_override' ||
        cfg.internal_review_seat.origin === 'project_override' ||
        cfg.external_reviewer_pool_origin === 'project_override'
      );
    },
    getProjectConfigProposal(projectId) {
      return options.getProjectConfigProposal?.(projectId) ?? null;
    },
    async proposeProjectConfig(projectId, input, actorRef) {
      if (!options.onProposeProjectConfig) {
        throw new ProtocolError('FORBIDDEN', 'Project config proposal persistence is not configured on this installation.');
      }
      return await options.onProposeProjectConfig(projectId, input, actorRef);
    },
    async decideProjectConfigProposal(projectId, proposalId, decision, actorRef) {
      if (!options.onDecideProjectConfigProposal) {
        throw new ProtocolError('FORBIDDEN', 'Project config proposal decisions are not configured on this installation.');
      }
      return await options.onDecideProjectConfigProposal(projectId, proposalId, decision, actorRef);
    },
    ...(options.serviceStatus ? { serviceStatus: options.serviceStatus } : {}),
    get allowed_origin(): string | undefined {
      return options.getAllowedOrigin?.() ?? options.allowed_origin;
    },
  };
}

export function parseLocaleParam(raw: unknown, fallback: Locale): Locale {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (raw === 'en' || raw === 'zh-CN') return raw;
  throw new ProtocolError('INVALID_ARGUMENT', 'Unsupported locale parameter.');
}

export function requireProjectHandle(hub: MultiProjectHub, projectId: string): ManagedProjectHandle {
  const handle = hub.getProject(projectId);
  if (!handle) {
    throw new ProtocolError('PROJECT_UNAVAILABLE', `Project "${projectId}" is not registered on this service.`);
  }
  return handle;
}

export function requireAuthenticated(credential: Credential | undefined): Credential {
  if (!credential) {
    throw new ProtocolError('FORBIDDEN', 'Authentication is required.');
  }
  return credential;
}

export function requireHumanOwnerActor(credential: Credential | undefined, requiredPermission: string): Credential {
  const cred = requireAuthenticated(credential);
  if (cred.actor_kind !== 'browser' && cred.actor_kind !== 'control') {
    throw new ProtocolError('FORBIDDEN', 'Authenticated human browser or control session is required.');
  }
  if (!cred.scopes.includes(requiredPermission) || !cred.actor.permissions.includes(requiredPermission)) {
    throw new ProtocolError('FORBIDDEN', `Missing required permission "${requiredPermission}".`);
  }
  return cred;
}

export async function requireProjectPermission(
  hub: MultiProjectHub,
  projectId: string,
  credential: Credential | undefined,
  operation: string,
): Promise<Credential> {
  const cred = requireAuthenticated(credential);
  const allowed = await hub.authorize(projectId, cred, operation);
  if (!allowed) {
    throw new ProtocolError('FORBIDDEN', `Credential is not authorized for "${operation}" on project "${projectId}".`);
  }
  return cred;
}
