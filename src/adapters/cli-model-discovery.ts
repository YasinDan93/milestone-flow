import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  isValidReasoningEffort,
  VALID_REASONING_EFFORTS,
  type ReasoningEffort,
} from '../domain/execution/adapters.ts';

const execFileAsync = promisify(execFile);

const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;
const CACHE_FILENAME = 'cli-model-catalog-cache.json';
const LIVE_CLI_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours for live `models` subcommands unless forced
const MAX_BINARY_SCAN_BYTES = 1024 * 1024 * 1024; // 1 GiB safety guard (handles Bun/Rust SEA binaries > 300 MiB)
const CHUNK_SCAN_BYTES = 8 * 1024 * 1024; // 8 MiB sliding window for low-memory streaming binary scans
const CHUNK_OVERLAP_BYTES = 128;
const CHUNK_BOUNDARY_GUARD_BYTES = 32; // Skip matches ending inside the last 32B of a non-final chunk (re-scanned in full via 128B overlap)
const CODEX_CATALOG_WINDOW_BYTES = 3_000_000;
const CODEX_NEEDLE_PRETTY = Buffer.from('{\n  "models": [', 'latin1');
const CODEX_NEEDLE_COMPACT = Buffer.from('{"models":[', 'latin1');

export interface DiscoveredCliModelOption {
  id: string;
  label: string;
  label_zh: string;
  supported_efforts?: ReasoningEffort[];
  default_effort?: ReasoningEffort | null;
}

export interface DiscoveredCliFamilyCatalog {
  family: string;
  executable_path: string;
  executable_sha256: string | null;
  observed_version: string | null;
  source: string;
  default_model: string | null;
  default_efforts: ReasoningEffort[];
  models: DiscoveredCliModelOption[];
  discovered_at: string;
}

export interface PersistedCliModelCatalogCache {
  version: 1;
  updated_at: string;
  families: Record<string, DiscoveredCliFamilyCatalog>;
}

export interface CapabilityReportLike {
  adapter_id?: string;
  probe?: {
    adapter_id?: string;
    available?: boolean;
    executable_path?: string | null;
    executable?: string | null;
    observed_version?: string | null;
  };
}

function canonicalEffortOrder(efforts: Iterable<string>): ReasoningEffort[] {
  const seen = new Set<ReasoningEffort>();
  for (const raw of efforts) {
    const trimmed = String(raw || '').trim().toLowerCase();
    if (isValidReasoningEffort(trimmed)) seen.add(trimmed);
  }
  return VALID_REASONING_EFFORTS.filter((e) => seen.has(e));
}

function sanitizeModelId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('..') || !MODEL_ID_RE.test(trimmed)) return null;
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return null;
  if (trimmed.includes('/')) {
    const segs = trimmed.split('/');
    if (segs.some((s) => s.length === 0 || s === '.' || s === '..')) return null;
  }
  return trimmed;
}

function sanitizeDisplayLabel(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(/[\r\n\t\0]+/g, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.slice(0, 120);
}

export function cliFamilyForAdapterId(adapterId: string): string {
  const id = String(adapterId || '').toLowerCase();
  if (id.startsWith('codex')) return 'codex';
  if (id.startsWith('agy')) return 'agy';
  if (id.startsWith('claude')) return 'claude';
  if (id.startsWith('grok')) return 'grok';
  if (id.startsWith('opencode')) return 'opencode';
  return id.replace(/-reviewer$/, '') || 'other';
}

function streamFileInChunks(
  executablePath: string,
  onChunk: (chunkBuf: Buffer, isLastChunk: boolean, chunkFileOffset: number, fd: number, fileSize: number) => void,
  options?: { chunkBytes?: number; overlapBytes?: number },
): string | null {
  let fd: number | null = null;
  try {
    // Use statSync (follows symlinks like /opt/homebrew/bin/codex -> real binary).
    const st = statSync(executablePath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_BINARY_SCAN_BYTES) return null;
    fd = openSync(executablePath, 'r');
    const chunkBytes = Math.max(256, options?.chunkBytes ?? CHUNK_SCAN_BYTES);
    const overlapBytes = Math.min(Math.floor(chunkBytes / 2), Math.max(32, options?.overlapBytes ?? CHUNK_OVERLAP_BYTES));
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(Math.min(chunkBytes, st.size));
    let fileOffset = 0;
    let carryLen = 0;
    while (fileOffset < st.size) {
      const toRead = Math.min(buf.length - carryLen, st.size - fileOffset);
      const n = readSync(fd, buf, carryLen, toRead, fileOffset);
      if (n <= 0) break;
      hash.update(buf.subarray(carryLen, carryLen + n));
      fileOffset += n;
      const totalLen = carryLen + n;
      const isLastChunk = fileOffset >= st.size;
      const chunkFileOffset = fileOffset - totalLen;
      onChunk(buf.subarray(0, totalLen), isLastChunk, chunkFileOffset, fd, st.size);
      if (isLastChunk) break;
      const nextCarry = Math.min(overlapBytes, totalLen);
      buf.copy(buf, 0, totalLen - nextCarry, totalLen);
      carryLen = nextCarry;
    }
    return hash.digest('hex');
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function computeFileSha256(executablePath: string): string | null {
  return streamFileInChunks(executablePath, () => {});
}

function scanBufferInChunks(
  buf: Buffer,
  onTextChunk: (text: string, isLastChunk: boolean) => void,
  options?: { chunkBytes?: number; overlapBytes?: number },
): void {
  const chunkBytes = Math.max(256, options?.chunkBytes ?? CHUNK_SCAN_BYTES);
  const overlapBytes = Math.min(Math.floor(chunkBytes / 2), Math.max(32, options?.overlapBytes ?? CHUNK_OVERLAP_BYTES));
  if (buf.length <= chunkBytes) {
    onTextChunk(buf.toString('latin1'), true);
    return;
  }
  const step = chunkBytes - overlapBytes;
  for (let offset = 0; offset < buf.length; offset += step) {
    const end = Math.min(buf.length, offset + chunkBytes);
    const isLastChunk = end >= buf.length;
    onTextChunk(buf.subarray(offset, end).toString('latin1'), isLastChunk);
    if (isLastChunk) break;
  }
}

export function buildSanitizedChildEnv(sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  // Preserve PATH/HOME/LANG/TMPDIR for local CLI resolution while stripping ALL Milestone Flow env vars.
  const env: NodeJS.ProcessEnv = { ...sourceEnv, NO_COLOR: '1', AGY_CLI_DISABLE_AUTO_UPDATE: '1' };
  for (const key of Object.keys(env)) {
    if (/^(?:MF_|MILESTONE_FLOW_)/i.test(key)) {
      delete env[key];
    }
  }
  return env;
}

async function runBoundedCliCommand(
  executablePath: string,
  args: string[],
  timeoutMs: number,
  options?: {
    cwd?: string;
    extraEnv?: NodeJS.ProcessEnv;
    stripEnvKeys?: readonly string[];
  },
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const childEnv = buildSanitizedChildEnv();
    if (options?.stripEnvKeys) {
      for (const k of options.stripEnvKeys) {
        delete childEnv[k];
      }
    }
    if (options?.extraEnv) {
      Object.assign(childEnv, options.extraEnv);
    }
    const res = await execFileAsync(executablePath, args, {
      ...(options?.cwd ? { cwd: options.cwd } : {}),
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      encoding: 'utf8',
      env: childEnv,
    });
    return { ok: true, stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
  } catch (err) {
    const e = err as { stdout?: unknown; stderr?: unknown };
    return {
      ok: false,
      stdout: typeof e?.stdout === 'string' ? e.stdout : '',
      stderr: typeof e?.stderr === 'string' ? e.stderr : '',
    };
  }
}

/** Parse `--effort` / `--reasoning-effort` parenthesized choice list from CLI `--help` output. */
export function parseEffortLevelsFromHelpText(helpText: string): ReasoningEffort[] {
  const lines = helpText.split(/\r?\n/);
  const found: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!/(?:--effort|--reasoning-effort)\b/i.test(line)) continue;
    const windowText = [line, lines[i + 1] ?? '', lines[i + 2] ?? ''].join(' ');
    const parenMatches = windowText.matchAll(/\(([^()]{3,120})\)/g);
    for (const m of parenMatches) {
      const tokens = m[1]!
        .split(/[|,\s/]+/)
        .map((t) => t.replace(/^["'`]+|["'`]+$/g, '').trim().toLowerCase())
        .filter(Boolean);
      const valid = tokens.filter((t) => isValidReasoningEffort(t));
      if (valid.length >= 2) {
        found.push(...valid);
      }
    }
  }
  return canonicalEffortOrder(found);
}

/** Parse Codex CLI's embedded JSON models catalog (100% offline, 0 child processes, 0 tokens). */
export function parseCodexEmbeddedModelsFromBuffer(buf: Buffer): {
  models: DiscoveredCliModelOption[];
  default_efforts: ReasoningEffort[];
  default_model: string | null;
} | null {
  // Search directly on raw Buffer bytes so we never allocate a 300MB JS string.
  let start = buf.indexOf(Buffer.from('{\n  "models": [', 'latin1'));
  if (start === -1) start = buf.indexOf(Buffer.from('{"models":[', 'latin1'));
  if (start === -1) return null;

  const text = buf.subarray(start, Math.min(buf.length, start + 3_000_000)).toString('utf8');
  let depth = 0;
  let end = -1;
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (ch === 0x5c) {
        escaped = true;
      } else if (ch === 0x22) {
        inStr = false;
      }
      continue;
    }
    if (ch === 0x22) {
      inStr = true;
    } else if (ch === 0x7b) {
      depth += 1;
    } else if (ch === 0x7d) {
      depth -= 1;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end === -1) return null;

  let parsed: { models?: unknown };
  try {
    parsed = JSON.parse(text.slice(0, end)) as { models?: unknown };
  } catch {
    return null;
  }
  if (!Array.isArray(parsed.models)) return null;

  interface RawCodexEntry {
    slug?: unknown;
    display_name?: unknown;
    visibility?: unknown;
    priority?: unknown;
    default_reasoning_level?: unknown;
    supported_reasoning_levels?: unknown;
  }

  const rawEntries = parsed.models as RawCodexEntry[];
  const visible = rawEntries.filter(
    (m) => m && typeof m === 'object' && m.visibility !== 'hide' && m.slug !== 'codex-auto-review',
  );
  const pool = visible.length > 0 ? visible : rawEntries.filter((m) => m && typeof m === 'object');
  const sorted = [...pool].sort((a, b) => {
    const pa = typeof a.priority === 'number' ? a.priority : 999;
    const pb = typeof b.priority === 'number' ? b.priority : 999;
    return pa - pb;
  });

  const seen = new Set<string>();
  const allEfforts: string[] = [];
  const models: DiscoveredCliModelOption[] = [];

  for (const m of sorted) {
    const slug = sanitizeModelId(m.slug);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    const disp = sanitizeDisplayLabel(m.display_name, slug);
    const rawEfforts = Array.isArray(m.supported_reasoning_levels)
      ? m.supported_reasoning_levels
          .map((e) => (e && typeof e === 'object' ? (e as { effort?: unknown }).effort : null))
          .filter((e): e is string => typeof e === 'string')
      : [];
    const efforts = canonicalEffortOrder(rawEfforts);
    allEfforts.push(...efforts);
    const defEff =
      typeof m.default_reasoning_level === 'string' && isValidReasoningEffort(m.default_reasoning_level)
        ? m.default_reasoning_level
        : efforts.includes('medium')
          ? 'medium'
          : efforts[0] ?? null;
    const maxEff = efforts.at(-1);
    models.push({
      id: slug,
      label: maxEff ? `${disp} (up to ${maxEff})` : disp,
      label_zh: maxEff ? `${disp}（最高支持 ${maxEff}）` : disp,
      ...(efforts.length > 0 ? { supported_efforts: efforts } : {}),
      default_effort: defEff,
    });
  }

  if (models.length === 0) return null;
  const defaultEfforts = canonicalEffortOrder(allEfforts);
  return {
    models,
    default_efforts: defaultEfforts.length > 0 ? defaultEfforts : ['low', 'medium', 'high', 'xhigh'],
    default_model: models[0]!.id,
  };
}

function readSliceExact(fd: number, offset: number, length: number): Buffer {
  const out = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = readSync(fd, out, total, length - total, offset + total);
    if (n <= 0) break;
    total += n;
  }
  return total === length ? out : out.subarray(0, total);
}

function discoverCodexEmbeddedModelsFromFile(
  executablePath: string,
  options?: { chunkBytes?: number },
): {
  sha256: string;
  parsed: ReturnType<typeof parseCodexEmbeddedModelsFromBuffer>;
} | null {
  let found: ReturnType<typeof parseCodexEmbeddedModelsFromBuffer> = null;
  const triedOffsets = new Set<number>();
  const sha256 = streamFileInChunks(
    executablePath,
    (chunkBuf, _isLastChunk, chunkFileOffset, fd, fileSize) => {
      if (found) return;
      for (const needle of [CODEX_NEEDLE_PRETTY, CODEX_NEEDLE_COMPACT]) {
        let searchFrom = 0;
        while (!found && searchFrom < chunkBuf.length) {
          const idx = chunkBuf.indexOf(needle, searchFrom);
          if (idx === -1) break;
          searchFrom = idx + 1;
          const absOffset = chunkFileOffset + idx;
          if (triedOffsets.has(absOffset)) continue;
          triedOffsets.add(absOffset);
          const windowLen = Math.min(CODEX_CATALOG_WINDOW_BYTES, fileSize - absOffset);
          if (windowLen <= 0) continue;
          const slice = readSliceExact(fd, absOffset, windowLen);
          const candidate = parseCodexEmbeddedModelsFromBuffer(slice);
          if (candidate && candidate.models.length > 0) {
            found = candidate;
            return;
          }
        }
      }
    },
    options,
  );
  if (!sha256) return null;
  return { sha256, parsed: found };
}

/** Parse `agy models` tabular stdout (`<model-id>\t<Display Name>`). */
export function parseAgyModelsStdout(stdout: string, efforts: ReasoningEffort[]): DiscoveredCliModelOption[] {
  const models: DiscoveredCliModelOption[] = [];
  const seen = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    const tabIdx = line.indexOf('\t');
    if (tabIdx <= 0) continue;
    const id = sanitizeModelId(line.slice(0, tabIdx));
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const disp = sanitizeDisplayLabel(line.slice(tabIdx + 1), id);
    const defaultEff: ReasoningEffort = id.endsWith('-xhigh')
      ? 'xhigh'
      : id.endsWith('-high')
        ? 'high'
        : id.endsWith('-low')
          ? 'low'
          : 'medium';
    models.push({
      id,
      label: disp,
      label_zh: disp,
      supported_efforts: efforts,
      default_effort: efforts.includes(defaultEff) ? defaultEff : 'medium',
    });
  }
  return models;
}

function compareClaudeModelDesc(a: string, b: string): number {
  const tierRank = (id: string): number => {
    if (id.startsWith('claude-fable-')) return 0;
    if (id.startsWith('claude-opus-')) return 1;
    if (id.startsWith('claude-sonnet-')) return 2;
    if (id.startsWith('claude-haiku-')) return 3;
    return 4;
  };
  const verTuple = (id: string): [number, number] => {
    const m = id.match(/^claude-[a-z]+-(\d+)(?:-(\d+))?$/);
    if (!m) return [0, 0];
    return [Number(m[1] || 0), Number(m[2] || 0)];
  };
  const [aMaj, aMin] = verTuple(a);
  const [bMaj, bMin] = verTuple(b);
  if (aMaj !== bMaj) return bMaj - aMaj;
  if (aMin !== bMin) return bMin - aMin;
  return tierRank(a) - tierRank(b);
}

function formatClaudeDisplayName(id: string): string {
  const m = id.match(/^claude-(fable|opus|sonnet|haiku)-(\d+)(?:-(\d+))?$/);
  if (!m) return id;
  const tier = m[1]![0]!.toUpperCase() + m[1]!.slice(1);
  return m[3] !== undefined ? `Claude ${tier} ${m[2]}.${m[3]}` : `Claude ${tier} ${m[2]}`;
}

function collectClaudeModelsFromTextChunk(text: string, isLastChunk: boolean, seen: Set<string>): void {
  // Note: Bun SEA binaries pack adjacent JS string literals back-to-back with no NUL separator
  // (e.g. `claude-haiku-5-5claude-sonnet-5-5us.anthropic...`), so match without `\b` or trailing `[a-zA-Z]` rejection,
  // using `(?![0-9])` to reject 8-digit date stamps like `-4-20250514`.
  // On non-final chunks, skip matches ending inside the trailing 32-byte boundary guard so a chunk cut
  // cannot split `-4-20250514` into a fake `-4-20` model ID (the 128-byte overlap re-scans it in full).
  const re = /claude-(fable|opus|sonnet|haiku)-([4-9]|[1-9]\d)-([0-9]{1,2})(?![0-9])/g;
  const maxSafeEnd = isLastChunk ? text.length : Math.max(0, text.length - CHUNK_BOUNDARY_GUARD_BYTES);
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index + m[0].length > maxSafeEnd) continue;
    const id = sanitizeModelId(m[0]);
    if (!id) continue;
    const maj = Number(m[2]);
    const min = Number(m[3]);
    if (maj === 4 && min < 5) continue;
    seen.add(id);
  }
}

function finalizeClaudeModelOptions(seen: Iterable<string>, efforts: ReasoningEffort[]): DiscoveredCliModelOption[] {
  const sorted = [...seen].sort(compareClaudeModelDesc);
  return sorted.map((id) => {
    const disp = formatClaudeDisplayName(id);
    const defaultEff: ReasoningEffort = id.includes('haiku')
      ? 'low'
      : id.includes('sonnet')
        ? 'medium'
        : 'high';
    return {
      id,
      label: disp,
      label_zh: disp,
      supported_efforts: efforts,
      default_effort: efforts.includes(defaultEff) ? defaultEff : 'medium',
    };
  });
}

/** Extract clean, active Claude Code model IDs from the local Claude binary (100% offline, 0 tokens). */
export function parseClaudeModelsFromBuffer(
  buf: Buffer,
  efforts: ReasoningEffort[],
  options?: { chunkBytes?: number; overlapBytes?: number },
): DiscoveredCliModelOption[] {
  const seen = new Set<string>();
  scanBufferInChunks(buf, (text, isLastChunk) => {
    collectClaudeModelsFromTextChunk(text, isLastChunk, seen);
  }, options);
  return finalizeClaudeModelOptions(seen, efforts);
}

function discoverClaudeModelsFromFile(
  executablePath: string,
  efforts: ReasoningEffort[],
  options?: { chunkBytes?: number; overlapBytes?: number },
): { sha256: string; models: DiscoveredCliModelOption[] } | null {
  const seen = new Set<string>();
  const sha256 = streamFileInChunks(
    executablePath,
    (chunkBuf, isLastChunk) => {
      collectClaudeModelsFromTextChunk(chunkBuf.toString('latin1'), isLastChunk, seen);
    },
    options,
  );
  if (!sha256) return null;
  return { sha256, models: finalizeClaudeModelOptions(seen, efforts) };
}

function compareGrokModelDesc(a: string, b: string): number {
  const parse = (id: string): [number, number, number, number] => {
    const m = id.match(/^grok-(\d+)(?:\.(\d+))?/);
    if (!m) return [0, 1, 0, 9];
    const maj = Number.parseInt(m[1] || '0', 10);
    const min = m[2] !== undefined ? Number.parseInt(m[2], 10) : 0;
    const isDatedPreview = /-\d{4}-reasoning$/.test(id) ? 1 : 0;
    const suffixRank = id.includes('high-fast') ? 1 : id.includes('reasoning') ? 2 : 0;
    return [
      Number.isFinite(maj) ? maj : 0,
      isDatedPreview,
      Number.isFinite(min) ? min : 0,
      suffixRank,
    ];
  };
  const [aMaj, aDated, aMin, aSuf] = parse(a);
  const [bMaj, bDated, bMin, bSuf] = parse(b);
  if (aMaj !== bMaj) return bMaj - aMaj;
  if (aDated !== bDated) return aDated - bDated;
  if (aMin !== bMin) return bMin - aMin;
  if (aSuf !== bSuf) return aSuf - bSuf;
  return a.localeCompare(b);
}

function collectGrokModelsFromTextChunk(text: string, isLastChunk: boolean, seen: Set<string>): void {
  const re = /\bgrok-([4-9]|[1-9]\d)(?:\.([0-9]{1,2}))?(?:-(?:[0-9]{4}-reasoning|high-fast|reasoning))?(?![0-9a-zA-Z._-])/g;
  const maxSafeEnd = isLastChunk ? text.length : Math.max(0, text.length - CHUNK_BOUNDARY_GUARD_BYTES);
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index + m[0].length > maxSafeEnd) continue;
    const id = sanitizeModelId(m[0]);
    if (!id || id === 'grok-4') continue;
    seen.add(id);
  }
}

function collectGrokModelsFromStdout(stdout: string, seen: Set<string>): string | null {
  let cliDefault: string | null = null;
  for (const line of stdout.split(/\r?\n/)) {
    const defM = line.match(/Default model:\s*([A-Za-z0-9][A-Za-z0-9._:-]{1,119})/i);
    if (defM) {
      cliDefault = sanitizeModelId(defM[1]);
      if (cliDefault) seen.add(cliDefault);
      continue;
    }
    const itemM = line.match(/^\s*[-*]\s+([A-Za-z0-9][A-Za-z0-9._:-]{1,119})/);
    if (itemM) {
      const id = sanitizeModelId(itemM[1]);
      if (id) seen.add(id);
    }
  }
  return cliDefault;
}

function finalizeGrokModels(
  seen: Iterable<string>,
  cliDefault: string | null,
  efforts: ReasoningEffort[],
): { models: DiscoveredCliModelOption[]; default_model: string | null } {
  const sorted = [...seen].sort(compareGrokModelDesc);
  const models: DiscoveredCliModelOption[] = sorted.map((id) => {
    const disp = id
      .replace(/^grok-/, 'Grok ')
      .replace(/-high-fast$/, ' High Fast')
      .replace(/-reasoning$/, ' Reasoning');
    return {
      id,
      label: disp,
      label_zh: disp,
      supported_efforts: efforts,
      default_effort: id.includes('high') || id.includes('reasoning') ? 'high' : 'medium',
    };
  });
  return {
    models,
    default_model: models[0]?.id ?? cliDefault,
  };
}

/** Parse `grok models` stdout + active binary model IDs (0 model calls). */
export function parseGrokModels(
  stdout: string,
  buf: Buffer | null,
  efforts: ReasoningEffort[],
  options?: { chunkBytes?: number; overlapBytes?: number },
): {
  models: DiscoveredCliModelOption[];
  default_model: string | null;
} {
  const seen = new Set<string>();
  const cliDefault = collectGrokModelsFromStdout(stdout, seen);
  if (buf) {
    scanBufferInChunks(buf, (text, isLastChunk) => {
      collectGrokModelsFromTextChunk(text, isLastChunk, seen);
    }, options);
  }
  return finalizeGrokModels(seen, cliDefault, efforts);
}

function discoverGrokModelsFromFile(
  stdout: string,
  executablePath: string,
  efforts: ReasoningEffort[],
  options?: { chunkBytes?: number; overlapBytes?: number },
): { sha256: string | null; models: DiscoveredCliModelOption[]; default_model: string | null } {
  const seen = new Set<string>();
  const cliDefault = collectGrokModelsFromStdout(stdout, seen);
  const sha256 = streamFileInChunks(
    executablePath,
    (chunkBuf, isLastChunk) => {
      collectGrokModelsFromTextChunk(chunkBuf.toString('latin1'), isLastChunk, seen);
    },
    options,
  );
  const finalized = finalizeGrokModels(seen, cliDefault, efforts);
  return { sha256, ...finalized };
}

/** Parse `opencode models` stdout (`provider/model` per line, 0 model calls). */
export function parseOpenCodeModelsStdout(
  stdout: string,
  efforts: ReasoningEffort[],
): DiscoveredCliModelOption[] {
  const seen = new Set<string>();
  const models: DiscoveredCliModelOption[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
      continue;
    }
    const token = trimmed.split(/\s+/)[0] ?? '';
    if (!token.includes('/')) continue;
    const segments = token.split('/');
    if (
      segments.length < 2 ||
      segments[0]!.includes(':') ||
      segments.some((s) => s.length === 0 || s === '.' || s === '..')
    ) {
      continue;
    }
    const id = sanitizeModelId(token);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      label: id,
      label_zh: id,
      supported_efforts: efforts,
      default_effort: efforts.includes('medium') ? 'medium' : efforts[0] ?? null,
    });
  }
  return models;
}

/** Parse generic third-party CLI `models` stdout (tabular `id\tlabel` or bullet `- id`). */
export function parseGenericModelsStdout(stdout: string, efforts: ReasoningEffort[]): DiscoveredCliModelOption[] {
  const seen = new Set<string>();
  const models: DiscoveredCliModelOption[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.replace(/^\s*[-*]\s+/, '');
    let id: string | null = null;
    let disp = '';
    const tabIdx = line.indexOf('\t');
    if (tabIdx > 0) {
      id = sanitizeModelId(line.slice(0, tabIdx));
      disp = sanitizeDisplayLabel(line.slice(tabIdx + 1), id ?? '');
    } else if (/^\s*[-*]\s+/.test(rawLine)) {
      const itemM = rawLine.match(/^\s*[-*]\s+([A-Za-z0-9][A-Za-z0-9._:-]{1,119})(?:\s+(.*))?$/);
      if (itemM) {
        id = sanitizeModelId(itemM[1]);
        disp = sanitizeDisplayLabel(itemM[2], id ?? '');
      }
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      label: disp || id,
      label_zh: disp || id,
      supported_efforts: efforts,
      default_effort: efforts.includes('medium') ? 'medium' : efforts[0] ?? null,
    });
  }
  return models;
}

export async function discoverCliFamilyCatalog(input: {
  family: string;
  executablePath: string;
  observedVersion: string | null;
}): Promise<DiscoveredCliFamilyCatalog | null> {
  const { family, executablePath, observedVersion } = input;
  if (!executablePath || !existsSync(executablePath)) return null;
  const now = new Date().toISOString();

  if (family === 'codex') {
    const streamed = discoverCodexEmbeddedModelsFromFile(executablePath);
    if (!streamed || !streamed.parsed || streamed.parsed.models.length === 0) return null;
    return {
      family: 'codex',
      executable_path: executablePath,
      executable_sha256: streamed.sha256,
      observed_version: observedVersion,
      source: 'codex_embedded_catalog',
      default_model: streamed.parsed.default_model,
      default_efforts: streamed.parsed.default_efforts,
      models: streamed.parsed.models,
      discovered_at: now,
    };
  }

  if (family === 'agy') {
    const sha = computeFileSha256(executablePath);
    const [helpRes, modelsRes] = await Promise.all([
      runBoundedCliCommand(executablePath, ['--help'], 4000),
      runBoundedCliCommand(executablePath, ['models'], 12000),
    ]);
    const helpEfforts = parseEffortLevelsFromHelpText(`${helpRes.stdout}\n${helpRes.stderr}`);
    const efforts: ReasoningEffort[] =
      helpEfforts.length > 0 ? helpEfforts : ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
    const models = parseAgyModelsStdout(modelsRes.stdout, efforts);
    if (models.length === 0) return null;
    const defModel = models.some((m) => m.id === 'gemini-4-neon-medium')
      ? 'gemini-4-neon-medium'
      : models[0]!.id;
    return {
      family: 'agy',
      executable_path: executablePath,
      executable_sha256: sha,
      observed_version: observedVersion,
      source: 'agy_models_cli',
      default_model: defModel,
      default_efforts: efforts,
      models,
      discovered_at: now,
    };
  }

  if (family === 'claude') {
    const helpRes = await runBoundedCliCommand(executablePath, ['--help'], 4000);
    const helpEfforts = parseEffortLevelsFromHelpText(`${helpRes.stdout}\n${helpRes.stderr}`);
    const efforts: ReasoningEffort[] =
      helpEfforts.length > 0 ? helpEfforts : ['low', 'medium', 'high', 'xhigh', 'max'];
    const streamed = discoverClaudeModelsFromFile(executablePath, efforts);
    if (!streamed || streamed.models.length === 0) return null;
    const defModel =
      streamed.models.find((m) => m.id.startsWith('claude-sonnet-'))?.id ?? streamed.models[0]!.id;
    return {
      family: 'claude',
      executable_path: executablePath,
      executable_sha256: streamed.sha256,
      observed_version: observedVersion,
      source: 'claude_binary_and_help',
      default_model: defModel,
      default_efforts: efforts,
      models: streamed.models,
      discovered_at: now,
    };
  }

  if (family === 'grok') {
    const modelsRes = await runBoundedCliCommand(executablePath, ['models'], 4000);
    const efforts: ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh'];
    const streamed = discoverGrokModelsFromFile(modelsRes.stdout, executablePath, efforts);
    if (streamed.models.length === 0) return null;
    return {
      family: 'grok',
      executable_path: executablePath,
      executable_sha256: streamed.sha256,
      observed_version: observedVersion,
      source: modelsRes.stdout.trim() ? 'grok_models_cli' : 'grok_binary_catalog',
      default_model: streamed.default_model,
      default_efforts: efforts,
      models: streamed.models,
      discovered_at: now,
    };
  }

  if (family === 'opencode') {
    const sha = computeFileSha256(executablePath);
    const scratchDir = realpathSync(mkdtempSync(join(tmpdir(), 'mf-oc-models-')));
    try {
      const ocConfigDir = join(scratchDir, 'opencode-config');
      const xdgConfigDir = join(scratchDir, 'xdg-config');
      mkdirSync(ocConfigDir, { recursive: true, mode: 0o700 });
      mkdirSync(xdgConfigDir, { recursive: true, mode: 0o700 });
      const ocRunOpts = {
        cwd: scratchDir,
        stripEnvKeys: ['OPENCODE_CONFIG', 'OPENCODE_TUI_CONFIG'],
        extraEnv: {
          OPENCODE_PURE: '1',
          OPENCODE_CONFIG_PROJECT_DISABLE: '1',
          OPENCODE_DISABLE_PROJECT_CONFIG: '1',
          OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
          OPENCODE_DISABLE_CLAUDE_CODE: '1',
          OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: '1',
          OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: '1',
          OPENCODE_DISABLE_AUTOUPDATE: '1',
          OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
          OPENCODE_DISABLE_MODELS_FETCH: '1',
          OPENCODE_CONFIG_DIR: ocConfigDir,
          XDG_CONFIG_HOME: xdgConfigDir,
        },
      };
      const helpRes = await runBoundedCliCommand(executablePath, ['run', '--help'], 4000, ocRunOpts);
      const useStandalone = `${helpRes.stdout}\n${helpRes.stderr}`.includes('--standalone');
      const modelsRes = await runBoundedCliCommand(
        executablePath,
        useStandalone ? ['models', '--standalone'] : ['models'],
        6000,
        ocRunOpts,
      );
      const helpEfforts = parseEffortLevelsFromHelpText(`${helpRes.stdout}\n${helpRes.stderr}`);
      const efforts: ReasoningEffort[] = helpEfforts.length > 0 ? helpEfforts : ['low', 'medium', 'high'];
      const models = parseOpenCodeModelsStdout(modelsRes.stdout, efforts);
      if (models.length === 0) return null;
      return {
        family: 'opencode',
        executable_path: executablePath,
        executable_sha256: sha,
        observed_version: observedVersion,
        source: 'opencode_models_cli',
        default_model: models[0]!.id,
        default_efforts: efforts,
        models,
        discovered_at: now,
      };
    } finally {
      try { rmSync(scratchDir, { recursive: true, force: true }); } catch { /* best-effort */ }
    }
  }

  // Generic future CLI discovery (`--help` effort levels + optional `models` subcommand)
  const sha = computeFileSha256(executablePath);
  const helpRes = await runBoundedCliCommand(executablePath, ['--help'], 3000);
  const combinedHelp = `${helpRes.stdout}\n${helpRes.stderr}`;
  const helpEfforts = parseEffortLevelsFromHelpText(combinedHelp);
  const efforts: ReasoningEffort[] = helpEfforts.length > 0 ? helpEfforts : ['low', 'medium', 'high'];
  let models: DiscoveredCliModelOption[] = [];
  if (/\bmodels\b/i.test(combinedHelp)) {
    const modelsRes = await runBoundedCliCommand(executablePath, ['models'], 4000);
    models = parseGenericModelsStdout(modelsRes.stdout, efforts);
  }
  if (models.length === 0 && helpEfforts.length === 0) return null;
  return {
    family,
    executable_path: executablePath,
    executable_sha256: sha,
    observed_version: observedVersion,
    source: 'generic_cli_probe',
    default_model: models[0]?.id ?? null,
    default_efforts: efforts,
    models,
    discovered_at: now,
  };
}

function emptyCache(): PersistedCliModelCatalogCache {
  return { version: 1, updated_at: '', families: {} };
}

export function readDiscoveredCliCatalogCache(controlRoot: string | null | undefined): PersistedCliModelCatalogCache {
  if (!controlRoot) return emptyCache();
  const filePath = join(controlRoot, CACHE_FILENAME);
  try {
    if (!existsSync(filePath) || lstatSync(filePath).isSymbolicLink()) return emptyCache();
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<PersistedCliModelCatalogCache>;
    if (!raw || typeof raw !== 'object' || raw.version !== 1 || !raw.families || typeof raw.families !== 'object') {
      return emptyCache();
    }
    const cleanFamilies: Record<string, DiscoveredCliFamilyCatalog> = {};
    for (const [fam, entry] of Object.entries(raw.families)) {
      if (!entry || typeof entry !== 'object' || !Array.isArray(entry.models)) continue;
      const cleanModels: DiscoveredCliModelOption[] = [];
      for (const m of entry.models) {
        if (!m || typeof m !== 'object') continue;
        const id = sanitizeModelId((m as { id?: unknown }).id);
        if (!id) continue;
        const label = sanitizeDisplayLabel((m as { label?: unknown }).label, id);
        const labelZh = sanitizeDisplayLabel((m as { label_zh?: unknown }).label_zh, label);
        const rawEffs = Array.isArray((m as { supported_efforts?: unknown }).supported_efforts)
          ? ((m as { supported_efforts: unknown[] }).supported_efforts as string[])
          : [];
        const effs = canonicalEffortOrder(rawEffs);
        const defEff =
          typeof (m as { default_effort?: unknown }).default_effort === 'string' &&
          isValidReasoningEffort((m as { default_effort: string }).default_effort)
            ? ((m as { default_effort: ReasoningEffort }).default_effort)
            : null;
        cleanModels.push({
          id,
          label,
          label_zh: labelZh,
          ...(effs.length > 0 ? { supported_efforts: effs } : {}),
          default_effort: defEff,
        });
      }
      const defEfforts = canonicalEffortOrder(
        Array.isArray(entry.default_efforts) ? (entry.default_efforts as string[]) : [],
      );
      cleanFamilies[fam] = {
        family: fam,
        executable_path: typeof entry.executable_path === 'string' ? entry.executable_path : '',
        executable_sha256: typeof entry.executable_sha256 === 'string' ? entry.executable_sha256 : null,
        observed_version: typeof entry.observed_version === 'string' ? entry.observed_version : null,
        source: typeof entry.source === 'string' ? entry.source : 'cached',
        default_model: sanitizeModelId(entry.default_model),
        default_efforts: defEfforts.length > 0 ? defEfforts : ['low', 'medium', 'high'],
        models: cleanModels,
        discovered_at: typeof entry.discovered_at === 'string' ? entry.discovered_at : '',
      };
    }
    return {
      version: 1,
      updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : '',
      families: cleanFamilies,
    };
  } catch {
    return emptyCache();
  }
}

export function writeDiscoveredCliCatalogCache(
  controlRoot: string,
  cache: PersistedCliModelCatalogCache,
): void {
  mkdirSync(controlRoot, { recursive: true, mode: 0o700 });
  const target = join(controlRoot, CACHE_FILENAME);
  if (existsSync(target) && lstatSync(target).isSymbolicLink()) return;
  const tmp = join(controlRoot, `.${CACHE_FILENAME}.${randomUUID()}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(cache, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, target);
}

const catalogCacheCommitQueues = new Map<string, Promise<void>>();
const familyCommitSeq = new Map<string, number>();
let globalDiscoverySeq = 0;

async function withCatalogCacheCommitLock<T>(controlRoot: string, fn: () => Promise<T> | T): Promise<T> {
  const key = join(controlRoot, '.');
  const prev = catalogCacheCommitQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  catalogCacheCommitQueues.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (catalogCacheCommitQueues.get(key) === tail) {
      catalogCacheCommitQueues.delete(key);
    }
  }
}

/** Discover & persist live CLI model catalogs for every family present in `capabilityReports`.
 * - R1-06: Skips pre-hashing on `force: true` or cache miss so large binaries are read strictly once.
 * - R1-04: Serializes read-merge-write commits per `controlRoot` and merges only newly discovered families
 *   with monotonic sequence ordering so concurrent refreshes never clobber other families or newer results. */
export async function refreshDiscoveredCliCatalogs(
  controlRoot: string | null | undefined,
  capabilityReports: readonly CapabilityReportLike[],
  options?: { force?: boolean },
): Promise<PersistedCliModelCatalogCache> {
  const existing = readDiscoveredCliCatalogCache(controlRoot);
  const force = Boolean(options?.force);

  // Deduplicate executable path per CLI family from capability reports
  const targets = new Map<string, { executablePath: string; observedVersion: string | null }>();
  for (const rep of capabilityReports) {
    const probe = rep.probe;
    const aid = rep.adapter_id || probe?.adapter_id || '';
    if (!aid) continue;
    const fam = cliFamilyForAdapterId(aid);
    const exePath = probe?.executable_path || probe?.executable || null;
    if (!exePath || !existsSync(exePath)) continue;
    if (!targets.has(fam)) {
      targets.set(fam, { executablePath: exePath, observedVersion: probe?.observed_version ?? null });
    }
  }

  const discoveredThisRun = new Map<string, { catalog: DiscoveredCliFamilyCatalog; seq: number }>();
  await Promise.all(
    [...targets.entries()].map(async ([family, target]) => {
      try {
        const cached = existing.families[family];
        const ageMs = cached?.discovered_at ? Date.now() - Date.parse(cached.discovered_at) : Infinity;
        const isLiveSubcmd =
          cached?.source === 'agy_models_cli' ||
          cached?.source === 'grok_models_cli' ||
          cached?.source === 'opencode_models_cli';
        const metadataEligible =
          !force &&
          Boolean(cached) &&
          cached!.models.length > 0 &&
          cached!.executable_path === target.executablePath &&
          cached!.observed_version === target.observedVersion &&
          (!isLiveSubcmd || (Number.isFinite(ageMs) && ageMs < LIVE_CLI_CACHE_TTL_MS));
        // R1-06: Only hash the executable up front when metadata indicates a potential cache hit!
        if (metadataEligible) {
          const liveSha = computeFileSha256(target.executablePath);
          if (cached!.executable_sha256 === liveSha) return;
        }

        const seq = ++globalDiscoverySeq;
        const discovered = await discoverCliFamilyCatalog({
          family,
          executablePath: target.executablePath,
          observedVersion: target.observedVersion,
        });
        if (discovered && discovered.models.length > 0) {
          discoveredThisRun.set(family, { catalog: discovered, seq });
        }
      } catch {
        // Non-fatal per family: preserve prior cache or built-in static baseline.
      }
    }),
  );

  if (discoveredThisRun.size === 0) {
    return controlRoot ? readDiscoveredCliCatalogCache(controlRoot) : existing;
  }

  if (!controlRoot) {
    const nextFamilies: Record<string, DiscoveredCliFamilyCatalog> = { ...existing.families };
    for (const [fam, entry] of discoveredThisRun.entries()) {
      nextFamilies[fam] = entry.catalog;
    }
    return {
      version: 1,
      updated_at: new Date().toISOString(),
      families: nextFamilies,
    };
  }

  // R1-04: Serialized read-merge-write under per-controlRoot lock so concurrent family probes never clobber each other!
  return withCatalogCacheCommitLock(controlRoot, () => {
    const latestDisk = readDiscoveredCliCatalogCache(controlRoot);
    const mergedFamilies: Record<string, DiscoveredCliFamilyCatalog> = { ...latestDisk.families };
    let mutated = false;
    for (const [fam, entry] of discoveredThisRun.entries()) {
      const seqKey = `${controlRoot}::${fam}`;
      const prevSeq = familyCommitSeq.get(seqKey) ?? 0;
      const diskTs = Date.parse(mergedFamilies[fam]?.discovered_at || '');
      const entryTs = Date.parse(entry.catalog.discovered_at || '');
      // Guard against out-of-order completion for the same family
      if (entry.seq < prevSeq && Number.isFinite(diskTs) && Number.isFinite(entryTs) && entryTs <= diskTs) {
        continue;
      }
      mergedFamilies[fam] = entry.catalog;
      familyCommitSeq.set(seqKey, Math.max(prevSeq, entry.seq));
      mutated = true;
    }
    const mergedCache: PersistedCliModelCatalogCache = {
      version: 1,
      updated_at: mutated ? new Date().toISOString() : latestDisk.updated_at,
      families: mergedFamilies,
    };
    if (mutated) {
      try {
        writeDiscoveredCliCatalogCache(controlRoot, mergedCache);
      } catch {
        // Non-fatal if control root is read-only in a test sandbox.
      }
    }
    return mergedCache;
  });
}
