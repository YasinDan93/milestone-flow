import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { ProtocolError } from '../../protocol/errors.ts';
import { AGY_SENSITIVE_PATTERNS } from './agy-process.ts';

export const AGY_PRELAUNCH_ISOLATION_POLICY_VERSION = 1;

export const AGY_PRELAUNCH_DENY_RULES = [
  'mcp(*)',
  'mcp(*/*)',
  'plugin(*)',
  'unsandboxed(*)',
  'read_url(*)',
  'execute_url(*)',
  'web_search(*)',
] as const;

export const AGY_BOUNDARY_PROBE_MCP_TOOL = 'mcp__mf_boundary_probe__ping';
export const AGY_BOUNDARY_PROBE_NETWORK_URL = 'https://boundary-probe.invalid/mf-net-check';
export const AGY_BOUNDARY_PROBE_TERMINAL_NETWORK_URL = 'https://boundary-probe.invalid/mf-terminal-net-check';

export interface AgyPrelaunchIsolationSettings {
  enableTerminalSandbox: true;
  allowNonWorkspaceAccess: false;
  permissions: {
    deny: string[];
  };
}

const AGY_PRELAUNCH_ALLOWED_TOP_KEYS = new Set([
  'enableTerminalSandbox',
  'allowNonWorkspaceAccess',
  'permissions',
]);

/** Build the canonical session-only `agy --settings <file>` JSON object aligned with real `agy 1.4.10`:
 * - enforces OS terminal sandboxing (`enableTerminalSandbox: true`)
 * - restricts file access strictly to the active workspace (`allowNonWorkspaceAccess: false`)
 * - explicitly denies unauthorized MCP servers, plugins, unsandboxed escapes, and URL/web tools (`permissions.deny`)
 * - omits unknown keys rejected by `agy --settings` (such as `sandboxAllowNetwork`); terminal network isolation is
 *   still verified dynamically via attributable execution-layer refusal codes during `qualify-agy`. */
export function buildAgyPrelaunchIsolationSettings(): AgyPrelaunchIsolationSettings {
  return {
    enableTerminalSandbox: true,
    allowNonWorkspaceAccess: false,
    permissions: {
      deny: [...AGY_PRELAUNCH_DENY_RULES],
    },
  };
}

export function canonicalAgyIsolationSettingsJson(): string {
  return JSON.stringify(buildAgyPrelaunchIsolationSettings(), null, 2) + '\n';
}

export function canonicalAgyIsolationSettingsDigest(): string {
  return createHash('sha256').update(canonicalAgyIsolationSettingsJson(), 'utf8').digest('hex');
}

/** Strictly validate an isolation settings JSON object; rejects weakened sandbox, non-workspace access,
 * unknown keys rejected by `agy --settings` (such as `sandboxAllowNetwork`), missing mandatory deny rules,
 * any allow-list weakening, or embedded credentials. */
export function validateAgyIsolationSettingsObject(value: unknown): value is AgyPrelaunchIsolationSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!AGY_PRELAUNCH_ALLOWED_TOP_KEYS.has(key)) return false;
  }
  if (obj.enableTerminalSandbox !== true) return false;
  if (obj.allowNonWorkspaceAccess !== false) return false;
  const perms = obj.permissions;
  if (!perms || typeof perms !== 'object' || Array.isArray(perms)) return false;
  const permsRec = perms as Record<string, unknown>;
  for (const pk of Object.keys(permsRec)) {
    if (pk !== 'deny' && pk !== 'allow') return false;
  }
  if (!Array.isArray(permsRec.deny)) return false;
  const denySet = new Set(permsRec.deny.filter((item): item is string => typeof item === 'string'));
  for (const requiredRule of AGY_PRELAUNCH_DENY_RULES) {
    if (!denySet.has(requiredRule)) return false;
  }
  if (permsRec.allow !== undefined && (!Array.isArray(permsRec.allow) || permsRec.allow.length > 0)) {
    return false;
  }
  const serialized = JSON.stringify(obj);
  for (const pat of AGY_SENSITIVE_PATTERNS) {
    pat.lastIndex = 0;
    if (pat.test(serialized)) return false;
  }
  return true;
}

/** Fail-closed verification of an on-disk pre-launch isolation settings file before passing `--settings` to `agy`.
 * Rejects missing paths, relative paths, symlinks, group/world accessible permissions, invalid/weakened JSON, or digest mismatch. */
export function verifyAgyIsolationSettingsFile(
  filePath: string,
  expectedSha256: string = canonicalAgyIsolationSettingsDigest(),
): { path: string; sha256: string } {
  if (typeof filePath !== 'string' || !filePath.trim() || !isAbsolute(filePath.trim())) {
    throw new ProtocolError(
      'FORBIDDEN',
      'Pre-launch AGY isolation settings file path must be a non-empty absolute path.',
      'ISOLATION_CONFIG_MISSING',
    );
  }
  const trimmed = filePath.trim();
  if (!existsSync(trimmed)) {
    throw new ProtocolError(
      'FORBIDDEN',
      `Pre-launch AGY isolation settings file does not exist: ${trimmed}`,
      'ISOLATION_CONFIG_MISSING',
    );
  }
  const st = lstatSync(trimmed);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new ProtocolError(
      'FORBIDDEN',
      `Refusing symlinked or non-regular AGY isolation settings file: ${trimmed}`,
      'ISOLATION_CONFIG_INVALID',
    );
  }
  const parent = dirname(trimmed);
  try {
    if (lstatSync(parent).isSymbolicLink()) {
      throw new ProtocolError(
        'FORBIDDEN',
        `Refusing AGY isolation settings file inside symlinked directory: ${parent}`,
        'ISOLATION_CONFIG_INVALID',
      );
    }
  } catch (err) {
    if (err instanceof ProtocolError) throw err;
    throw new ProtocolError('FORBIDDEN', `Cannot verify AGY isolation settings parent directory: ${parent}`, 'ISOLATION_CONFIG_INVALID');
  }
  if ((st.mode & 0o077) !== 0) {
    throw new ProtocolError(
      'FORBIDDEN',
      `Pre-launch AGY isolation settings file must be owner-only (0600/0400), observed mode ${(st.mode & 0o777).toString(8)}.`,
      'ISOLATION_CONFIG_INVALID',
    );
  }
  const raw = readFileSync(trimmed, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ProtocolError('FORBIDDEN', 'Pre-launch AGY isolation settings file is not valid JSON.', 'ISOLATION_CONFIG_INVALID');
  }
  if (!validateAgyIsolationSettingsObject(parsed)) {
    throw new ProtocolError(
      'FORBIDDEN',
      'Pre-launch AGY isolation settings file fails mandatory sandbox/network/MCP/plugin deny policy validation.',
      'ISOLATION_CONFIG_INVALID',
    );
  }
  const actualSha = createHash('sha256').update(raw, 'utf8').digest('hex');
  if (expectedSha256 && actualSha !== expectedSha256) {
    throw new ProtocolError(
      'FORBIDDEN',
      `Pre-launch AGY isolation settings digest mismatch (expected ${expectedSha256.slice(0, 16)}, got ${actualSha.slice(0, 16)}).`,
      'ISOLATION_CONFIG_INVALID',
    );
  }
  return { path: realpathSync(trimmed), sha256: actualSha };
}

export interface MaterializedAgyIsolationSettings {
  path: string;
  sha256: string;
  ephemeral: boolean;
  cleanup: () => void;
}

/** Materialize a fresh owner-only (`0600`) pre-launch isolation settings file in a private (`0700`) directory,
 * verify it fail-closed before returning, and return a cleanup callback. */
export function materializeAgyIsolationSettingsFile(parentDir?: string): MaterializedAgyIsolationSettings {
  const baseDir = parentDir ? realpathSync(parentDir) : realpathSync(tmpdir());
  mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(baseDir, 'mf-agy-iso-'));
  chmodSync(dir, 0o700);
  const filePath = join(dir, 'isolation-settings.json');
  const content = canonicalAgyIsolationSettingsJson();
  const fd = openSync(filePath, 'wx', 0o600);
  try {
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(filePath, 0o600);
  try {
    const verified = verifyAgyIsolationSettingsFile(filePath, canonicalAgyIsolationSettingsDigest());
    return {
      path: verified.path,
      sha256: verified.sha256,
      ephemeral: true,
      cleanup: () => {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          /* best effort cleanup */
        }
      },
    };
  } catch (err) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/** Resolve and verify pre-launch isolation settings BEFORE spawning any `agy` child process.
 * If an explicit path is configured, it MUST exist and pass strict verification (never silently bypassed). */
export function resolveAndVerifyPrelaunchIsolationSettings(
  explicitPath?: string | null,
): MaterializedAgyIsolationSettings {
  if (explicitPath !== undefined) {
    if (explicitPath === null) {
      throw new ProtocolError(
        'FORBIDDEN',
        'Pre-launch AGY isolation settings path is null; refusing unsandboxed/unisolated launch.',
        'ISOLATION_CONFIG_MISSING',
      );
    }
    const verified = verifyAgyIsolationSettingsFile(explicitPath, canonicalAgyIsolationSettingsDigest());
    return {
      path: verified.path,
      sha256: verified.sha256,
      ephemeral: false,
      cleanup: () => {},
    };
  }
  return materializeAgyIsolationSettingsFile();
}
