import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProtocolError } from '../../protocol/errors.ts';

export type SandboxNetworkPolicy = 'none' | 'loopback_only';

export interface SeatbeltProfileOptions {
  mode: 'readOnly' | 'workspaceWrite';
  workspace_dir: string;
  private_tmp_dir: string;
  denied_read_paths?: readonly string[];
  denied_write_paths?: readonly string[];
  allow_network?: false;
  /** Explicit network policy: defaults to `'none'` (all network denied).
   * `'loopback_only'` permits ONLY localhost/127.0.0.1 bind/inbound/outbound while keeping all external network denied. */
  network_policy?: SandboxNetworkPolicy;
}

const PROTECTED_CONTROL_ENTRIES = [
  'installation.json',
  'service-proof.json',
  'service-discovery.json',
  'service-lifecycle.json',
  'service-lifecycle.sqlite',
  'service-lifecycle.sqlite-wal',
  'service-lifecycle.sqlite-shm',
  'control.sqlite',
  'control.sqlite-wal',
  'control.sqlite-shm',
  'runtime-settings.json',
  'backups',
  'restore-journals',
  'service-diagnostics',
] as const;

/** Return sensitive control-root secret/authority paths to deny inside check sandboxes WITHOUT enclosing
 * `<controlRoot>/workspaces/` where isolated verification workspaces are materialized. */
export function protectedControlSecretPaths(controlRoot: string): string[] {
  if (!controlRoot || !controlRoot.startsWith('/')) return [];
  let resolved = controlRoot;
  try {
    resolved = realpathSync(controlRoot);
  } catch { /* keep literal */ }
  return PROTECTED_CONTROL_ENTRIES.map((entry) => join(resolved, entry));
}

function escapeSeatbeltString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

let cachedSeatbeltAvailable: boolean | null = null;

/** Probe whether macOS /usr/bin/sandbox-exec can apply a Seatbelt policy in this host environment.
 * Note: returns false on non-macOS or when already running inside a nested macOS Seatbelt sandbox. */
export function isMacSeatbeltAvailable(forceRefresh = false): boolean {
  if (process.platform !== 'darwin') return false;
  if (!existsSync('/usr/bin/sandbox-exec')) return false;
  if (!forceRefresh && cachedSeatbeltAvailable !== null) return cachedSeatbeltAvailable;
  const r = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], {
    encoding: 'utf8',
    timeout: 3000,
    shell: false,
  });
  cachedSeatbeltAvailable = !r.error && r.status === 0;
  return cachedSeatbeltAvailable;
}

/** Build a strict macOS Seatbelt (.sb) profile:
 * - Denies all network access
 * - Denies all filesystem writes outside private_tmp_dir (+ workspace_dir only in workspaceWrite mode)
 * - Explicitly denies reads and writes to protected host/service/secret paths. */
export function renderSeatbeltProfile(options: SeatbeltProfileOptions): string {
  const wsReal = realpathSync(options.workspace_dir);
  const tmpReal = realpathSync(options.private_tmp_dir);
  const homeReal = (() => {
    try { return realpathSync(homedir()); } catch { return homedir(); }
  })();

  const defaultDeniedReads = [
    join(homeReal, '.ssh'),
    join(homeReal, '.aws'),
    join(homeReal, '.gnupg'),
    join(homeReal, '.codex'),
  ];

  const deniedReads = new Set<string>();
  for (const p of [...defaultDeniedReads, ...(options.denied_read_paths ?? [])]) {
    if (!p || !p.startsWith('/')) continue;
    let resolved = p;
    try { resolved = realpathSync(p); } catch { /* keep literal path even if absent */ }
    // Never silently drop a denied root that encloses the workspace — fail closed instead!
    if (resolved === wsReal || wsReal.startsWith(resolved + '/')) {
      throw new ProtocolError('FORBIDDEN', `Workspace "${wsReal}" overlaps protected root "${resolved}"; materialize workspace outside protected roots.`);
    }
    deniedReads.add(resolved);
  }

  const networkPolicy: SandboxNetworkPolicy = options.network_policy ?? 'none';
  if (networkPolicy !== 'none' && networkPolicy !== 'loopback_only') {
    throw new ProtocolError('INVALID_ARGUMENT', `Unsupported sandbox network_policy: ${String(options.network_policy)}`);
  }

  const lines: string[] = [
    '(version 1)',
    '(deny default)',
    '(allow process*)',
    '(allow signal (target self))',
    '(allow signal (target children))',
    '(allow sysctl-read)',
    '(allow mach-lookup)',
    '(allow ipc-posix-shm-read-data)',
    '(allow file-read*)',
    '(allow file-ioctl)',
    '(deny network*)',
  ];

  if (networkPolicy === 'loopback_only') {
    lines.push('(allow network-bind (local ip "localhost:*"))');
    lines.push('(allow network-inbound (local ip "localhost:*"))');
    lines.push('(allow network-outbound (remote ip "localhost:*"))');
  }

  for (const denied of [...deniedReads].sort()) {
    lines.push(`(deny file-read* (subpath "${escapeSeatbeltString(denied)}"))`);
    lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(denied)}"))`);
  }

  lines.push('(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom"))');
  lines.push(`(allow file-write* (subpath "${escapeSeatbeltString(tmpReal)}"))`);
  if (options.mode === 'workspaceWrite') {
    lines.push(`(allow file-write* (subpath "${escapeSeatbeltString(wsReal)}"))`);
  }

  for (const deniedWrite of options.denied_write_paths ?? []) {
    if (!deniedWrite || !deniedWrite.startsWith('/')) continue;
    let resolved = deniedWrite;
    try { resolved = realpathSync(deniedWrite); } catch { /* keep literal */ }
    lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
  }

  return lines.join('\n') + '\n';
}

export interface SandboxedSpawnPlan {
  command: string;
  argv: string[];
  private_tmp_dir: string;
  sandbox_applied: boolean;
  cleanup(): void;
}

/** Prepare a spawn plan wrapped in macOS Seatbelt (`sandbox-exec`).
 * Fails closed with UNSUPPORTED_CAPABILITY if Seatbelt cannot be applied unless the caller
 * explicitly passes `allowUnsandboxedWhenNested: true` (for tests running inside an outer OS sandbox). */
export function prepareSandboxedSpawn(input: {
  executable: string;
  argv: readonly string[];
  workspace_dir: string;
  mode: 'readOnly' | 'workspaceWrite';
  denied_read_paths?: readonly string[];
  denied_write_paths?: readonly string[];
  network_policy?: SandboxNetworkPolicy;
  allow_unsandboxed_when_nested?: boolean;
}): SandboxedSpawnPlan {
  const scratchDir = realpathSync(mkdtempSync(join(tmpdir(), 'mf-sbx-')));
  const privateTmp = join(scratchDir, 'tmp');
  const profilePath = join(scratchDir, 'policy.sb');
  const cleanup = () => rmSync(scratchDir, { recursive: true, force: true });

  try {
    writeFileSync(profilePath, '', { mode: 0o600 });
    const fs = requireTmpDir(privateTmp);
    void fs;

    const networkPolicy: SandboxNetworkPolicy = input.network_policy ?? 'none';
    if (networkPolicy !== 'none' && networkPolicy !== 'loopback_only') {
      throw new ProtocolError('INVALID_ARGUMENT', `Unsupported sandbox network_policy: ${String(input.network_policy)}`);
    }

    if (isMacSeatbeltAvailable()) {
      const profile = renderSeatbeltProfile({
        mode: input.mode,
        workspace_dir: input.workspace_dir,
        private_tmp_dir: privateTmp,
        network_policy: networkPolicy,
        ...(input.denied_read_paths ? { denied_read_paths: input.denied_read_paths } : {}),
        ...(input.denied_write_paths ? { denied_write_paths: input.denied_write_paths } : {}),
      });
      writeFileSync(profilePath, profile, { mode: 0o600 });
      return {
        command: '/usr/bin/sandbox-exec',
        argv: ['-f', profilePath, input.executable, ...input.argv],
        private_tmp_dir: privateTmp,
        sandbox_applied: true,
        cleanup,
      };
    }

    if (input.allow_unsandboxed_when_nested) {
      return {
        command: input.executable,
        argv: [...input.argv],
        private_tmp_dir: privateTmp,
        sandbox_applied: false,
        cleanup,
      };
    }

    cleanup();
    throw new ProtocolError(
      'UNSUPPORTED_CAPABILITY',
      'OS Seatbelt sandbox (/usr/bin/sandbox-exec) is unavailable in this environment; refusing unsandboxed execution.',
    );
  } catch (err) {
    cleanup();
    throw err;
  }
}

/** Build a macOS Seatbelt overlay profile that enforces kernel-level `file-read*` AND `file-write*`
 * denials on every `denied_read_paths` subtree (e.g., mutable formal workspace root) plus optional read-only
 * `file-write*` denial on `workspace_dir`, without blocking a first-party CLI's own HTTPS API/auth paths. */
export function renderReadDenyOverlayProfile(options: {
  workspace_dir?: string;
  denied_read_paths: readonly string[];
}): string {
  const wsReal = options.workspace_dir ? realpathSync(options.workspace_dir) : null;
  const deniedReads = new Set<string>();
  for (const p of options.denied_read_paths) {
    if (!p || !p.startsWith('/')) continue;
    let resolved = p;
    try {
      resolved = realpathSync(p);
    } catch {
      /* keep literal path even if absent */
    }
    if (wsReal !== null && (resolved === wsReal || wsReal.startsWith(resolved + '/'))) {
      throw new ProtocolError(
        'FORBIDDEN',
        `Workspace "${wsReal}" overlaps denied_read_paths entry "${resolved}"; materialize review snapshot outside denied roots.`,
      );
    }
    deniedReads.add(resolved);
  }
  const lines: string[] = ['(version 1)', '(allow default)'];
  for (const denied of [...deniedReads].sort()) {
    lines.push(`(deny file-read* (subpath "${escapeSeatbeltString(denied)}"))`);
    lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(denied)}"))`);
  }
  if (wsReal !== null) {
    lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(wsReal)}"))`);
  }
  return lines.join('\n') + '\n';
}

export interface ReadDenyOverlaySession {
  readonly sandbox_applied: boolean;
  wrap(executable: string, argv: readonly string[]): { command: string; argv: string[] };
  cleanup(): void;
}

/** Materialize ONE reusable macOS Seatbelt read-deny overlay profile covering ALL subprocesses
 * spawned during a review or pre-launch probe (including `--version`, `--help`, and main execution).
 * Always validates overlap fail-closed; refuses unsandboxed execution with 0 spawns when Seatbelt
 * is unavailable unless `allow_unsandboxed_when_nested` is explicitly opted in for nested tests. */
export function prepareReadDenyOverlaySession(input: {
  workspace_dir?: string;
  denied_read_paths: readonly string[];
  allow_unsandboxed_when_nested?: boolean;
}): ReadDenyOverlaySession {
  // Always validate overlap before probing Seatbelt availability.
  const profile = renderReadDenyOverlayProfile({
    ...(input.workspace_dir ? { workspace_dir: input.workspace_dir } : {}),
    denied_read_paths: input.denied_read_paths,
  });

  if (isMacSeatbeltAvailable()) {
    const scratchDir = realpathSync(mkdtempSync(join(tmpdir(), 'mf-sbx-rd-')));
    const profilePath = join(scratchDir, 'read-deny.sb');
    const cleanup = () => rmSync(scratchDir, { recursive: true, force: true });
    try {
      writeFileSync(profilePath, profile, { mode: 0o600 });
      return {
        sandbox_applied: true,
        wrap(executable: string, argv: readonly string[]) {
          return {
            command: '/usr/bin/sandbox-exec',
            argv: ['-f', profilePath, executable, ...argv],
          };
        },
        cleanup,
      };
    } catch (err) {
      cleanup();
      throw err;
    }
  }

  if (input.allow_unsandboxed_when_nested) {
    return {
      sandbox_applied: false,
      wrap(executable: string, argv: readonly string[]) {
        return { command: executable, argv: [...argv] };
      },
      cleanup() {},
    };
  }

  throw new ProtocolError(
    'UNSUPPORTED_CAPABILITY',
    'OS Seatbelt read-deny sandbox (/usr/bin/sandbox-exec) is unavailable to enforce denied_read_paths; refusing unsandboxed reviewer execution.',
  );
}

/** Wrap a first-party CLI reviewer spawn with a macOS Seatbelt read-deny overlay when `denied_read_paths`
 * are required. Always validates overlap fail-closed; refuses unsandboxed execution when Seatbelt is unavailable
 * unless `allow_unsandboxed_when_nested` is explicitly opted in for nested test harnesses. */
export function prepareReadDenySandboxedSpawn(input: {
  executable: string;
  argv: readonly string[];
  workspace_dir: string;
  denied_read_paths: readonly string[];
  allow_unsandboxed_when_nested?: boolean;
}): {
  command: string;
  argv: string[];
  sandbox_applied: boolean;
  cleanup(): void;
} {
  const session = prepareReadDenyOverlaySession({
    workspace_dir: input.workspace_dir,
    denied_read_paths: input.denied_read_paths,
    ...(input.allow_unsandboxed_when_nested !== undefined
      ? { allow_unsandboxed_when_nested: input.allow_unsandboxed_when_nested }
      : {}),
  });
  const wrapped = session.wrap(input.executable, input.argv);
  return {
    command: wrapped.command,
    argv: wrapped.argv,
    sandbox_applied: session.sandbox_applied,
    cleanup: session.cleanup,
  };
}

import { mkdirSync } from 'node:fs';
function requireTmpDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return realpathSync(dir);
}
