import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, posix, resolve, sep, win32 } from 'node:path';
import { isAbsoluteCrossOsPath } from '../reviewers/codex-reviewer-sandbox.ts';
import {
  requireSupportedCapability,
  validateAdapterManifest,
  validateWorkerLaunchRequest,
  type AdapterEnvironmentProbe,
  type AdapterManifest,
  type ObservedUsage,
  type WorkerAdapter,
  type WorkerCancelResult,
  type WorkerHandle,
  type WorkerLaunchRequest,
  type WorkerResult,
} from '../../domain/execution/adapters.ts';
import { ProtocolError } from '../../protocol/errors.ts';
import { workerEnvironment } from '../../application/verification-policy.ts';

/** Dynamically locate an installed Codex CLI executable without pinning a single vendor path. */
export function resolveCodexExecutable(preferred?: string): string {
  const candidates: string[] = [];
  for (const explicit of [preferred, process.env.MILESTONE_FLOW_CODEX_CLI, process.env.CODEX_CLI]) {
    if (typeof explicit === 'string' && explicit.trim()) candidates.push(explicit.trim());
  }
  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(delimiter)) {
    if (dir && isAbsolute(dir)) candidates.push(join(dir, 'codex'));
  }
  candidates.push(
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
  );
  for (const candidate of candidates) {
    try {
      const resolved = realpathSync(candidate);
      accessSync(resolved, constants.X_OK);
      if (lstatSync(resolved).isFile()) return resolved;
    } catch { /* try next candidate */ }
  }
  throw new ProtocolError('UNSUPPORTED_CAPABILITY', 'No executable Codex CLI found in configuration, PATH, or standard macOS locations.');
}

export const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MCP_PARENT_SECTION = /^\s*\[\s*mcp_servers\s*\]\s*(?:#.*)?$/;
const ANY_SECTION_HEADER = /^\s*\[/;
const MCP_SECTION_HEADER = /^\s*\[\s*mcp_servers\s*\.\s*("[^"]+"|'[^']+'|[^\s.\]]+)\s*(?:\.[^\]]+)?\]\s*(?:#.*)?$/;
const MCP_DOTTED_ASSIGN = /^\s*mcp_servers\s*\.\s*("[^"]+"|'[^']+'|[^\s.=]+)(?:\s*\.\s*[^\s=]+)*\s*=/;
const MCP_INLINE_TABLE = /^\s*mcp_servers\s*=\s*\{([\s\S]*?)\}\s*(?:#.*)?$/;
const DIRECT_KEY_ASSIGN = /^\s*("[^"]+"|'[^']+'|[A-Za-z0-9_-]+)\s*=/;

function sanitizeMcpName(raw: string): string | null {
  const trimmed = raw.trim();
  const isQuoted = (trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"));
  const unquoted = isQuoted ? trimmed.slice(1, -1) : trimmed;
  if (!unquoted || unquoted.includes('\0') || unquoted.includes('\n') || unquoted.includes('\r')) return null;
  if (!isQuoted && !/^[A-Za-z0-9_-]+$/.test(unquoted)) return null;
  return unquoted;
}

export function formatCodexMcpDisableFlag(serverName: string): string {
  const key = /^[A-Za-z0-9_-]+$/.test(serverName)
    ? serverName
    : JSON.stringify(serverName);
  return `mcp_servers.${key}.enabled=false`;
}

/** Fail-closed MCP server name discovery from Codex config.toml.
 * Supports [mcp_servers.<name>], parent [mcp_servers] table keys, dotted assignments,
 * inline tables, and quoted keys. Fails closed if config.toml is symlinked, unreadable, or malformed. */
export function discoverCodexMcpServerNames(codexHome?: string): string[] {
  const home = codexHome ?? process.env.CODEX_HOME ?? join(homedir(), '.codex');
  const configPath = join(home, 'config.toml');
  if (!existsSync(configPath)) return [];

  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(configPath);
  } catch {
    throw new ProtocolError('FORBIDDEN', 'Unable to inspect Codex config.toml for MCP isolation; refusing fail-open launch.');
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size > 1024 * 1024) {
    throw new ProtocolError('FORBIDDEN', 'Codex config.toml is symlinked, non-regular, or oversized; refusing fail-open MCP launch.');
  }

  let raw: string;
  try {
    raw = readFileSync(configPath, 'utf8');
  } catch {
    throw new ProtocolError('FORBIDDEN', 'Codex config.toml is unreadable; refusing fail-open MCP launch.');
  }

  const names = new Set<string>();
  let inParentMcpSection = false;
  let inInlineMcpBlock = false;
  let inlineBuffer = '';

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (inInlineMcpBlock) {
      inlineBuffer += ' ' + trimmed;
      if (trimmed.includes('}')) {
        inInlineMcpBlock = false;
        const m = MCP_INLINE_TABLE.exec(inlineBuffer);
        if (!m) throw new ProtocolError('FORBIDDEN', 'Malformed mcp_servers inline table in Codex config.toml.');
        extractInlineMcpKeys(m[1]!, names);
        inlineBuffer = '';
      }
      continue;
    }

    if (MCP_PARENT_SECTION.test(line)) {
      inParentMcpSection = true;
      continue;
    }

    const sec = MCP_SECTION_HEADER.exec(line);
    if (sec) {
      inParentMcpSection = false;
      const name = sanitizeMcpName(sec[1]!);
      if (!name) throw new ProtocolError('FORBIDDEN', 'Unrecognized mcp_servers table header in Codex config.toml.');
      names.add(name);
      continue;
    }

    if (ANY_SECTION_HEADER.test(line)) {
      inParentMcpSection = false;
      continue;
    }

    if (inParentMcpSection) {
      const direct = DIRECT_KEY_ASSIGN.exec(line);
      if (direct) {
        const name = sanitizeMcpName(direct[1]!);
        if (!name) throw new ProtocolError('FORBIDDEN', 'Unrecognized entry inside [mcp_servers] table.');
        names.add(name);
      }
      continue;
    }

    const dotted = MCP_DOTTED_ASSIGN.exec(line);
    if (dotted) {
      const name = sanitizeMcpName(dotted[1]!);
      if (!name) throw new ProtocolError('FORBIDDEN', 'Unrecognized dotted mcp_servers key in Codex config.toml.');
      names.add(name);
      continue;
    }

    if (/^\s*mcp_servers\s*=\s*\{/.test(line)) {
      const single = MCP_INLINE_TABLE.exec(line);
      if (single) {
        extractInlineMcpKeys(single[1]!, names);
      } else {
        inInlineMcpBlock = true;
        inlineBuffer = trimmed;
      }
    }
  }

  if (inInlineMcpBlock) {
    throw new ProtocolError('FORBIDDEN', 'Unclosed mcp_servers inline table in Codex config.toml; refusing fail-open launch.');
  }

  return [...names].sort();
}

function extractInlineMcpKeys(body: string, names: Set<string>): void {
  // Match top-level keys inside mcp_servers = { alpha = { ... }, "beta-1" = { ... } }
  let depth = 0;
  let token = '';
  let inStr: string | null = null;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (inStr) {
      token += ch;
      if (ch === inStr && body[i - 1] !== '\\') inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      token += ch;
      continue;
    }
    if (ch === '{' || ch === '[') {
      depth++;
      token = '';
      continue;
    }
    if (ch === '}' || ch === ']') {
      depth = Math.max(0, depth - 1);
      token = '';
      continue;
    }
    if (depth === 0 && ch === '=') {
      const name = sanitizeMcpName(token.trim());
      if (name) names.add(name);
      token = '';
    } else if (depth === 0 && ch === ',') {
      token = '';
    } else if (depth === 0) {
      token += ch;
    }
  }
}

/** Validate a workspace directory before handing it to an external CLI worker.
 * Rejects missing paths, symlinks, non-canonical paths, filesystem roots (`/`, `C:\`, `\\server\share\`),
 * `$HOME`, and optionally enforces containment within an authorized service-owned workspaces root. */
export function assertSafeWorkspaceDir(
  workspaceDir: string,
  allowedRoot?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (
    !workspaceDir ||
    /[\x00-\x1f\x7f]/.test(workspaceDir) ||
    !isAbsoluteCrossOsPath(workspaceDir, platform)
  ) {
    throw new ProtocolError('INVALID_ARGUMENT', 'Worker workspace_dir must be an absolute path.');
  }
  const pathImpl = platform === 'win32' ? win32 : posix;
  const normalized = pathImpl.resolve(workspaceDir);
  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(normalized);
  } catch {
    throw new ProtocolError('INVALID_ARGUMENT', 'Worker workspace_dir does not exist.');
  }
  if (lst.isSymbolicLink()) {
    throw new ProtocolError('FORBIDDEN', 'Worker workspace_dir must not be a symbolic link.');
  }
  if (!lst.isDirectory()) {
    throw new ProtocolError('INVALID_ARGUMENT', 'Worker workspace_dir must be a directory.');
  }
  const real = realpathSync(normalized);
  const pathsEqual = (a: string, b: string): boolean =>
    platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  if (!pathsEqual(real, normalized)) {
    throw new ProtocolError('FORBIDDEN', 'Worker workspace_dir must be a canonical path without symlink components.');
  }
  const resolvedHome = (() => {
    try { return realpathSync(homedir()); } catch { return pathImpl.resolve(homedir()); }
  })();
  if (real === '/' || pathImpl.dirname(real) === real || pathsEqual(real, resolvedHome)) {
    throw new ProtocolError('FORBIDDEN', 'Refusing to run worker directly in filesystem root or user home directory.');
  }
  if (allowedRoot) {
    const allowedReal = realpathSync(allowedRoot);
    const cmpReal = platform === 'win32' ? real.toLowerCase() : real;
    const cmpAllowed = platform === 'win32' ? allowedReal.toLowerCase() : allowedReal;
    const rel = pathImpl.relative(cmpAllowed, cmpReal);
    if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${pathImpl.sep}`) || pathImpl.isAbsolute(rel)) {
      throw new ProtocolError('FORBIDDEN', 'Worker workspace_dir must reside inside the authorized workspaces root.');
    }
  }
  return real;
}

export function probeExecutableVersion(executable: string, env: NodeJS.ProcessEnv): string | null {
  try {
    const r = spawnSync(executable, ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
      env,
      shell: false,
    });
    if (r.error || r.status !== 0) return null;
    const pickLine = (s: string | null | undefined): string | null => {
      if (!s) return null;
      const lines = s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const nonWarning = lines.find((l) => !/^warning:/i.test(l));
      return nonWarning ?? lines[0] ?? null;
    };
    return pickLine(r.stdout) ?? pickLine(r.stderr);
  } catch {
    return null;
  }
}

