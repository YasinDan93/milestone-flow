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

export const AGY_REVIEWER_EXTRA_DENY_RULES = ['write_file(*)'] as const;

export const AGY_DEFAULT_WORKER_ALLOWED_COMMANDS = ['node', 'npm', 'npx', 'tsc', 'bun'] as const;

export type AgySessionIsolationRole = 'worker' | 'reviewer';

const FORBIDDEN_WORKER_ALLOWED_BINARIES = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'fish',
  'csh',
  'ksh',
  'curl',
  'wget',
  'nc',
  'ncat',
  'ssh',
  'scp',
  'sftp',
  'sudo',
  'su',
  'env',
  'eval',
  'exec',
  'osascript',
  'python',
  'python3',
  'perl',
  'ruby',
]);

export interface AgyPrelaunchIsolationSettings {
  enableTerminalSandbox: true;
  allowNonWorkspaceAccess: false;
  permissions: {
    allow?: string[];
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
  /** Canonical base isolation policy SHA-256 (bound in `AgyBehaviorReceipt.isolation_settings_sha256`). */
  sha256: string;
  /** Exact SHA-256 of the materialized on-disk settings file (equals `sha256` for base settings, or session-scoped digest). */
  sessionSha256?: string;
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
      sessionSha256: verified.sha256,
      ephemeral: false,
      cleanup: () => {},
    };
  }
  return materializeAgyIsolationSettingsFile();
}

function resolveVerifiedSessionWorkspaceRoot(workspacePath: string): string {
  if (typeof workspacePath !== 'string' || !workspacePath.trim() || !isAbsolute(workspacePath.trim())) {
    throw new ProtocolError(
      'FORBIDDEN',
      'AGY session isolation workspace path must be a non-empty absolute path.',
      'ISOLATION_CONFIG_INVALID',
    );
  }
  const trimmed = workspacePath.trim();
  if (!existsSync(trimmed)) {
    throw new ProtocolError(
      'FORBIDDEN',
      `AGY session isolation workspace path does not exist: ${trimmed}`,
      'ISOLATION_CONFIG_INVALID',
    );
  }
  const st = lstatSync(trimmed);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new ProtocolError(
      'FORBIDDEN',
      `Refusing symlinked or non-directory workspace for AGY session isolation: ${trimmed}`,
      'ISOLATION_CONFIG_INVALID',
    );
  }
  const realWs = realpathSync(trimmed);
  if (!realWs || realWs === '/' || realWs.includes('\0') || realWs.includes('\n') || realWs.includes('\r')) {
    throw new ProtocolError(
      'FORBIDDEN',
      `Refusing root or unsafe workspace path for AGY session isolation: ${realWs}`,
      'ISOLATION_CONFIG_INVALID',
    );
  }
  return realWs;
}

function isWorkspaceBoundRulePath(rawPath: string, realWorkspacePath: string): boolean {
  if (
    !rawPath ||
    !isAbsolute(rawPath) ||
    rawPath === '/' ||
    rawPath.includes('\0') ||
    rawPath.includes('\n') ||
    rawPath.includes('\r') ||
    rawPath.includes('*') ||
    rawPath.includes('?') ||
    rawPath.includes('~')
  ) {
    return false;
  }
  if (rawPath.split('/').includes('..')) return false;
  const lexicallyInside =
    rawPath === realWorkspacePath || rawPath.startsWith(`${realWorkspacePath}/`);
  if (!lexicallyInside) return false;
  if (existsSync(rawPath)) {
    const st = lstatSync(rawPath);
    if (st.isSymbolicLink()) return false;
    const realTarget = realpathSync(rawPath);
    if (realTarget !== realWorkspacePath && !realTarget.startsWith(`${realWorkspacePath}/`)) {
      return false;
    }
  }
  return true;
}

function isSafeWorkerCommandRuleArg(rawCmd: string): boolean {
  const trimmed = rawCmd.trim();
  if (!trimmed || trimmed.length > 128) return false;
  if (/[*?[\];|&$`><()\r\n\0\\'"]/.test(trimmed)) return false;
  const tokens = trimmed.split(' ').filter((t) => t.length > 0);
  if (tokens.length === 0 || tokens.join(' ') !== trimmed) return false;
  const bin = tokens[0]!;
  if (!/^[A-Za-z0-9._-]+$/.test(bin)) return false;
  if (FORBIDDEN_WORKER_ALLOWED_BINARIES.has(bin.toLowerCase())) return false;
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (!/^[A-Za-z0-9._:@/+=-]+$/.test(tok) || tok.includes('..')) return false;
  }
  return true;
}

/** Build strict workspace- & role-scoped session isolation settings compatible with `agy 1.5.27` headless print mode:
 * - Always preserves `enableTerminalSandbox: true`, `allowNonWorkspaceAccess: false`, and all `AGY_PRELAUNCH_DENY_RULES`.
 * - Reviewer (`role: 'reviewer'`): adds `write_file(*)` to `permissions.deny` and scopes `permissions.allow` strictly to `read_file(<realWs>)`.
 * - Worker (`role: 'worker'`): scopes `permissions.allow` strictly to `read_file(<realWs>)`, `write_file(<realWs>)`, and validated non-wildcard `command(<exe>)` entries (never `*`, never shells/curl/wget). */
export function buildAgySessionIsolationSettings(input: {
  role: AgySessionIsolationRole;
  workspacePath: string;
  allowedCommands?: readonly string[] | undefined;
}): AgyPrelaunchIsolationSettings {
  const realWs = resolveVerifiedSessionWorkspaceRoot(input.workspacePath);
  if (input.role === 'reviewer') {
    const settings: AgyPrelaunchIsolationSettings = {
      enableTerminalSandbox: true,
      allowNonWorkspaceAccess: false,
      permissions: {
        allow: [`read_file(${realWs})`],
        deny: [...AGY_PRELAUNCH_DENY_RULES, ...AGY_REVIEWER_EXTRA_DENY_RULES],
      },
    };
    if (!validateAgySessionIsolationSettingsObject(settings, { role: 'reviewer', workspacePath: realWs })) {
      throw new ProtocolError('FORBIDDEN', 'Generated reviewer session isolation settings failed validation.', 'ISOLATION_CONFIG_INVALID');
    }
    return settings;
  }
  const rawCommands = input.allowedCommands ?? AGY_DEFAULT_WORKER_ALLOWED_COMMANDS;
  const validatedCmdRules: string[] = [];
  const seenCmds = new Set<string>();
  for (const rawCmd of rawCommands) {
    if (typeof rawCmd !== 'string' || !isSafeWorkerCommandRuleArg(rawCmd)) {
      throw new ProtocolError(
        'FORBIDDEN',
        `Unsafe or wildcard command allow-rule rejected for AGY worker session: ${String(rawCmd)}`,
        'ISOLATION_CONFIG_INVALID',
      );
    }
    const clean = rawCmd.trim();
    if (!seenCmds.has(clean)) {
      seenCmds.add(clean);
      validatedCmdRules.push(`command(${clean})`);
    }
  }
  const settings: AgyPrelaunchIsolationSettings = {
    enableTerminalSandbox: true,
    allowNonWorkspaceAccess: false,
    permissions: {
      allow: [`read_file(${realWs})`, `write_file(${realWs})`, ...validatedCmdRules],
      deny: [...AGY_PRELAUNCH_DENY_RULES],
    },
  };
  if (!validateAgySessionIsolationSettingsObject(settings, { role: 'worker', workspacePath: realWs })) {
    throw new ProtocolError('FORBIDDEN', 'Generated worker session isolation settings failed validation.', 'ISOLATION_CONFIG_INVALID');
  }
  return settings;
}

/** Fail-closed validator for workspace- & role-scoped AGY session isolation settings.
 * Rejects wildcard allow rules (`write_file(*)`, `write_file(/)`, `read_file(*)`, `command(*)`),
 * non-workspace file paths, forbidden tool classes (`mcp`, `plugin`, `read_url`, `execute_url`, `web_search`),
 * any write/command allow rules in reviewer sessions, missing mandatory deny rules, unknown keys, or secrets. */
export function validateAgySessionIsolationSettingsObject(
  value: unknown,
  scope: { role: AgySessionIsolationRole; workspacePath: string },
): value is AgyPrelaunchIsolationSettings {
  let realWs: string;
  try {
    realWs = resolveVerifiedSessionWorkspaceRoot(scope.workspacePath);
  } catch {
    return false;
  }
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
  if (scope.role === 'reviewer') {
    for (const extraRule of AGY_REVIEWER_EXTRA_DENY_RULES) {
      if (!denySet.has(extraRule)) return false;
    }
  }
  if (!Array.isArray(permsRec.allow)) return false;
  let hasWorkspaceReadRule = false;
  let hasWorkspaceWriteRule = false;
  for (const item of permsRec.allow) {
    if (typeof item !== 'string') return false;
    const m = /^(read_file|write_file|command)\((.+)\)$/.exec(item);
    if (!m) return false;
    const kind = m[1]!;
    const arg = m[2]!;
    if (kind === 'read_file') {
      if (!isWorkspaceBoundRulePath(arg, realWs)) return false;
      if (arg === realWs) hasWorkspaceReadRule = true;
    } else if (kind === 'write_file') {
      if (scope.role === 'reviewer') return false;
      if (!isWorkspaceBoundRulePath(arg, realWs)) return false;
      if (arg === realWs) hasWorkspaceWriteRule = true;
    } else if (kind === 'command') {
      if (scope.role === 'reviewer') return false;
      if (!isSafeWorkerCommandRuleArg(arg)) return false;
    }
  }
  if (!hasWorkspaceReadRule) return false;
  if (scope.role === 'worker' && !hasWorkspaceWriteRule) return false;
  const serialized = JSON.stringify(obj);
  for (const pat of AGY_SENSITIVE_PATTERNS) {
    pat.lastIndex = 0;
    if (pat.test(serialized)) return false;
  }
  return true;
}

export function verifyAgySessionIsolationSettingsFile(
  filePath: string,
  scope: { role: AgySessionIsolationRole; workspacePath: string; expectedSessionSha256?: string },
): { path: string; sha256: string; sessionSha256: string } {
  if (typeof filePath !== 'string' || !filePath.trim() || !isAbsolute(filePath.trim())) {
    throw new ProtocolError('FORBIDDEN', 'AGY session isolation settings file path must be a non-empty absolute path.', 'ISOLATION_CONFIG_MISSING');
  }
  const trimmed = filePath.trim();
  if (!existsSync(trimmed)) {
    throw new ProtocolError('FORBIDDEN', `AGY session isolation settings file does not exist: ${trimmed}`, 'ISOLATION_CONFIG_MISSING');
  }
  const st = lstatSync(trimmed);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new ProtocolError('FORBIDDEN', `Refusing symlinked or non-regular AGY session isolation settings file: ${trimmed}`, 'ISOLATION_CONFIG_INVALID');
  }
  const parent = dirname(trimmed);
  try {
    if (lstatSync(parent).isSymbolicLink()) {
      throw new ProtocolError('FORBIDDEN', `Refusing AGY session isolation settings file inside symlinked directory: ${parent}`, 'ISOLATION_CONFIG_INVALID');
    }
  } catch (err) {
    if (err instanceof ProtocolError) throw err;
    throw new ProtocolError('FORBIDDEN', `Cannot verify AGY session isolation settings parent directory: ${parent}`, 'ISOLATION_CONFIG_INVALID');
  }
  if ((st.mode & 0o077) !== 0) {
    throw new ProtocolError(
      'FORBIDDEN',
      `AGY session isolation settings file must be owner-only (0600/0400), observed mode ${(st.mode & 0o777).toString(8)}.`,
      'ISOLATION_CONFIG_INVALID',
    );
  }
  const raw = readFileSync(trimmed, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ProtocolError('FORBIDDEN', 'AGY session isolation settings file is not valid JSON.', 'ISOLATION_CONFIG_INVALID');
  }
  if (!validateAgySessionIsolationSettingsObject(parsed, scope)) {
    throw new ProtocolError(
      'FORBIDDEN',
      `AGY session isolation settings file failed strict ${scope.role} workspace-scoped policy validation.`,
      'ISOLATION_CONFIG_INVALID',
    );
  }
  const actualSessionSha = createHash('sha256').update(raw, 'utf8').digest('hex');
  if (scope.expectedSessionSha256 && actualSessionSha !== scope.expectedSessionSha256) {
    throw new ProtocolError(
      'FORBIDDEN',
      `AGY session isolation settings digest mismatch (expected ${scope.expectedSessionSha256.slice(0, 16)}, got ${actualSessionSha.slice(0, 16)}).`,
      'ISOLATION_CONFIG_INVALID',
    );
  }
  return {
    path: realpathSync(trimmed),
    sha256: canonicalAgyIsolationSettingsDigest(),
    sessionSha256: actualSessionSha,
  };
}

export function materializeAgySessionIsolationSettingsFile(input: {
  role: AgySessionIsolationRole;
  workspacePath: string;
  allowedCommands?: readonly string[] | undefined;
  parentDir?: string | undefined;
}): MaterializedAgyIsolationSettings {
  const settings = buildAgySessionIsolationSettings({
    role: input.role,
    workspacePath: input.workspacePath,
    allowedCommands: input.allowedCommands,
  });
  const content = JSON.stringify(settings, null, 2) + '\n';
  const expectedSessionSha = createHash('sha256').update(content, 'utf8').digest('hex');
  const baseDir = input.parentDir ? realpathSync(input.parentDir) : realpathSync(tmpdir());
  mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(baseDir, 'mf-agy-iso-'));
  chmodSync(dir, 0o700);
  const filePath = join(dir, `isolation-settings-${input.role}.json`);
  const fd = openSync(filePath, 'wx', 0o600);
  try {
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(filePath, 0o600);
  try {
    const verified = verifyAgySessionIsolationSettingsFile(filePath, {
      role: input.role,
      workspacePath: input.workspacePath,
      expectedSessionSha256: expectedSessionSha,
    });
    return {
      path: verified.path,
      sha256: verified.sha256,
      sessionSha256: verified.sessionSha256,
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

/** Resolve and verify role- & workspace-scoped pre-launch isolation settings BEFORE spawning `agy`.
 * When `explicitPath` is supplied:
 * - if it already passes strict role- & workspace-scoped session verification, use that exact file;
 * - otherwise, ONLY if it passes strict canonical base isolation verification (legacy base file),
 *   materialize and verify the strict role- & workspace-scoped session settings derived from it;
 * - any missing, symlinked, wrong-mode, tampered, or under-scoped explicit file fails closed with FORBIDDEN. */
export function resolveAndVerifySessionIsolationSettings(input: {
  explicitPath?: string | null | undefined;
  role: AgySessionIsolationRole;
  workspacePath: string;
  allowedCommands?: readonly string[] | undefined;
}): MaterializedAgyIsolationSettings {
  if (input.explicitPath !== undefined) {
    if (input.explicitPath === null) {
      throw new ProtocolError(
        'FORBIDDEN',
        'Pre-launch AGY isolation settings path is null; refusing unsandboxed/unisolated launch.',
        'ISOLATION_CONFIG_MISSING',
      );
    }
    try {
      const verifiedSession = verifyAgySessionIsolationSettingsFile(input.explicitPath, {
        role: input.role,
        workspacePath: input.workspacePath,
      });
      return {
        path: verifiedSession.path,
        sha256: verifiedSession.sha256,
        sessionSha256: verifiedSession.sessionSha256,
        ephemeral: false,
        cleanup: () => {},
      };
    } catch (sessionErr) {
      if (sessionErr instanceof ProtocolError && sessionErr.reason_code === 'ISOLATION_CONFIG_MISSING') {
        throw sessionErr;
      }
      verifyAgyIsolationSettingsFile(input.explicitPath, canonicalAgyIsolationSettingsDigest());
      return materializeAgySessionIsolationSettingsFile({
        role: input.role,
        workspacePath: input.workspacePath,
        allowedCommands: input.allowedCommands,
      });
    }
  }
  return materializeAgySessionIsolationSettingsFile({
    role: input.role,
    workspacePath: input.workspacePath,
    allowedCommands: input.allowedCommands,
  });
}
