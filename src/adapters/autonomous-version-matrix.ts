// Autonomous execution CLI version compatibility matrices (aligned with the host version-matrix model).
// Purely erasable TypeScript; zero regex literals; zero external dependencies.
//
// Compatible ranges allow patch/minor upgrades within a verified major/minor family to reuse an existing
// cryptographically verified behavioral qualification receipt after passing a 0-model-call offline CLI
// surface check, while failing closed on out-of-range versions, silent downgrades, path changes, or
// runtime circuit-breaker revocations.

export type AutonomousAdapterFamily = 'agy' | 'codex' | 'claude' | 'grok' | 'opencode';

export interface ParsedAutonomousVersion {
  readonly canonical: string;
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly alpha: number | null;
  readonly alphaSub?: number | null;
}

export interface AutonomousVersionAssessment {
  readonly adapter: AutonomousAdapterFamily;
  readonly matrixRevision: string;
  readonly compatibleRange: string;
  readonly verifiedVersions: readonly string[];
  readonly status: 'supported' | 'unsupported';
  readonly version: string | null;
  readonly parsed: ParsedAutonomousVersion | null;
}

export interface AutonomousVersionUpgradeCheck {
  readonly compatible: boolean;
  readonly adapter: AutonomousAdapterFamily;
  readonly matrixRevision: string;
  readonly compatibleRange: string;
  readonly receiptVersion: string | null;
  readonly observedVersion: string | null;
  readonly reason: string | null;
}

export const AGY_AUTONOMOUS_VERSION_MATRIX_REVISION = 'mf-agy-autonomous-matrix-2026-12-17-v1';
export const AGY_AUTONOMOUS_COMPATIBLE_RANGE = '>= 1.5.32 and < 2.0.0';
export const AGY_AUTONOMOUS_VERIFIED_VERSIONS: readonly string[] = Object.freeze([
  '1.5.32',
]);

export const CODEX_AUTONOMOUS_VERSION_MATRIX_REVISION = 'mf-codex-autonomous-matrix-2026-12-17-v1';
export const CODEX_AUTONOMOUS_COMPATIBLE_RANGE = '>= 0.174.0-alpha.17 and < 1.0.0 (release or -alpha.N[.M] suffix only)';
export const CODEX_AUTONOMOUS_VERIFIED_VERSIONS: readonly string[] = Object.freeze([
  '0.177.4',
]);

export const CLAUDE_AUTONOMOUS_VERSION_MATRIX_REVISION = 'mf-claude-autonomous-matrix-2026-12-17-v1';
export const CLAUDE_AUTONOMOUS_COMPATIBLE_RANGE = '>= 2.1.285 and < 3.0.0';
export const CLAUDE_AUTONOMOUS_VERIFIED_VERSIONS: readonly string[] = Object.freeze([
  '2.1.285',
  '2.1.351',
]);

export const GROK_AUTONOMOUS_VERSION_MATRIX_REVISION = 'mf-grok-autonomous-matrix-2026-12-17-v1';
export const GROK_AUTONOMOUS_COMPATIBLE_RANGE = '>= 1.0.67 and < 2.0.0';
export const GROK_AUTONOMOUS_VERIFIED_VERSIONS: readonly string[] = Object.freeze([
  '1.0.67',
]);

export const OPENCODE_AUTONOMOUS_VERSION_MATRIX_REVISION = 'mf-opencode-autonomous-matrix-2026-12-26-v2';
export const OPENCODE_AUTONOMOUS_COMPATIBLE_RANGE = '>= 1.0.0 and < 3.0.0';
export const OPENCODE_AUTONOMOUS_VERIFIED_VERSIONS: readonly string[] = Object.freeze([
  '1.0.0',
  '2.6.7',
]);

function parseStrictUint(part: string): number | null {
  if (part.length === 0) return null;
  if (part.length > 1 && part.charCodeAt(0) === 0x30) return null;
  for (let i = 0; i < part.length; i += 1) {
    const code = part.charCodeAt(i);
    if (code < 0x30 || code > 0x39) return null;
  }
  const value = Number(part);
  return Number.isSafeInteger(value) ? value : null;
}

function stripOptionalPrefix(raw: string, prefixes: readonly string[]): string {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  for (let i = 0; i < prefixes.length; i += 1) {
    const prefix = prefixes[i]!;
    if (lower.startsWith(prefix)) {
      return trimmed.slice(prefix.length).trim();
    }
  }
  return trimmed;
}

/** Parse a strict `MAJOR.MINOR.PATCH` version for Antigravity (`agy --version`), optionally prefixed with `agy `. */
export function parseAgyAutonomousVersion(raw: unknown): ParsedAutonomousVersion | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\r') || trimmed.includes('\n')) {
    return null;
  }
  const core = stripOptionalPrefix(trimmed, ['antigravity ', 'agy ']);
  const parts = core.split('.');
  if (parts.length !== 3) return null;
  const major = parseStrictUint(parts[0]!);
  const minor = parseStrictUint(parts[1]!);
  const patch = parseStrictUint(parts[2]!);
  if (major === null || minor === null || patch === null) return null;
  return {
    canonical: `${major}.${minor}.${patch}`,
    major,
    minor,
    patch,
    alpha: null,
  };
}

/** Parse a strict `MAJOR.MINOR.PATCH[-alpha.N[.M]]` version for Codex CLI (`codex --version`),
 * optionally prefixed with `codex-cli ` or `codex `. */
export function parseCodexAutonomousVersion(raw: unknown): ParsedAutonomousVersion | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\r') || trimmed.includes('\n')) {
    return null;
  }
  const stripped = stripOptionalPrefix(trimmed, ['codex-cli ', 'codex ']);
  const dashIndex = stripped.indexOf('-');
  const core = dashIndex === -1 ? stripped : stripped.slice(0, dashIndex);
  let alpha: number | null = null;
  let alphaSub: number | null = null;
  if (dashIndex !== -1) {
    const suffix = stripped.slice(dashIndex + 1);
    const alphaPrefix = 'alpha.';
    if (!suffix.startsWith(alphaPrefix)) return null;
    const alphaParts = suffix.slice(alphaPrefix.length).split('.');
    if (alphaParts.length < 1 || alphaParts.length > 2) return null;
    alpha = parseStrictUint(alphaParts[0]!);
    if (alpha === null) return null;
    if (alphaParts.length === 2) {
      alphaSub = parseStrictUint(alphaParts[1]!);
      if (alphaSub === null) return null;
    }
  }
  const parts = core.split('.');
  if (parts.length !== 3) return null;
  const major = parseStrictUint(parts[0]!);
  const minor = parseStrictUint(parts[1]!);
  const patch = parseStrictUint(parts[2]!);
  if (major === null || minor === null || patch === null) return null;
  const canonical =
    alpha === null
      ? `${major}.${minor}.${patch}`
      : alphaSub === null
        ? `${major}.${minor}.${patch}-alpha.${alpha}`
        : `${major}.${minor}.${patch}-alpha.${alpha}.${alphaSub}`;
  return {
    canonical,
    major,
    minor,
    patch,
    alpha,
    alphaSub,
  };
}

function isStrictAsciiAlnum(part: string): boolean {
  if (part.length === 0 || part.length > 64) return false;
  for (let i = 0; i < part.length; i += 1) {
    const code = part.charCodeAt(i);
    const isDigit = code >= 0x30 && code <= 0x39;
    const isUpper = code >= 0x41 && code <= 0x5a;
    const isLower = code >= 0x61 && code <= 0x7a;
    if (!isDigit && !isUpper && !isLower) return false;
  }
  return true;
}

/** Parse a strict `MAJOR.MINOR.PATCH` version for Claude Code (`claude --version`),
 * accepting optional leading `claude ` / `claude code ` or trailing ` (Claude Code)`. */
export function parseClaudeAutonomousVersion(raw: unknown): ParsedAutonomousVersion | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\r') || trimmed.includes('\n')) {
    return null;
  }
  let core = stripOptionalPrefix(trimmed, ['claude code ', 'claude ']);
  const suffix = ' (claude code)';
  if (core.toLowerCase().endsWith(suffix)) {
    core = core.slice(0, core.length - suffix.length).trim();
  }
  const parts = core.split('.');
  if (parts.length !== 3) return null;
  const major = parseStrictUint(parts[0]!);
  const minor = parseStrictUint(parts[1]!);
  const patch = parseStrictUint(parts[2]!);
  if (major === null || minor === null || patch === null) return null;
  return {
    canonical: `${major}.${minor}.${patch}`,
    major,
    minor,
    patch,
    alpha: null,
  };
}

/** Parse a strict `MAJOR.MINOR.PATCH` version for Grok CLI (`grok version` / `grok --version`),
 * accepting optional leading `grok ` and optional trailing build commit parenthetical ` (<alnum>)`. */
export function parseGrokAutonomousVersion(raw: unknown): ParsedAutonomousVersion | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\r') || trimmed.includes('\n')) {
    return null;
  }
  let core = stripOptionalPrefix(trimmed, ['grok-cli ', 'grok ']);
  const openIdx = core.indexOf(' (');
  if (openIdx !== -1) {
    if (!core.endsWith(')')) return null;
    const buildToken = core.slice(openIdx + 2, core.length - 1);
    if (!isStrictAsciiAlnum(buildToken)) return null;
    core = core.slice(0, openIdx).trim();
  }
  const parts = core.split('.');
  if (parts.length !== 3) return null;
  const major = parseStrictUint(parts[0]!);
  const minor = parseStrictUint(parts[1]!);
  const patch = parseStrictUint(parts[2]!);
  if (major === null || minor === null || patch === null) return null;
  return {
    canonical: `${major}.${minor}.${patch}`,
    major,
    minor,
    patch,
    alpha: null,
  };
}

/** Parse a strict `MAJOR.MINOR.PATCH` version for OpenCode CLI (`opencode --version`),
 * accepting optional leading `opencode-cli `, `opencode `, or `v`. */
export function parseOpenCodeAutonomousVersion(raw: unknown): ParsedAutonomousVersion | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\r') || trimmed.includes('\n')) {
    return null;
  }
  let core = stripOptionalPrefix(trimmed, ['opencode-cli ', 'opencode ']);
  if ((core.startsWith('v') || core.startsWith('V')) && core.length > 1) {
    core = core.slice(1);
  }
  const parts = core.split('.');
  if (parts.length !== 3) return null;
  const major = parseStrictUint(parts[0]!);
  const minor = parseStrictUint(parts[1]!);
  const patch = parseStrictUint(parts[2]!);
  if (major === null || minor === null || patch === null) return null;
  return {
    canonical: `${major}.${minor}.${patch}`,
    major,
    minor,
    patch,
    alpha: null,
  };
}

export function parseAutonomousVersion(
  adapter: AutonomousAdapterFamily,
  raw: unknown,
): ParsedAutonomousVersion | null {
  if (adapter === 'agy') return parseAgyAutonomousVersion(raw);
  if (adapter === 'codex') return parseCodexAutonomousVersion(raw);
  if (adapter === 'claude') return parseClaudeAutonomousVersion(raw);
  if (adapter === 'opencode') return parseOpenCodeAutonomousVersion(raw);
  return parseGrokAutonomousVersion(raw);
}

/** SemVer 2.0 comparison: returns negative if `a < b`, 0 if equal, positive if `a > b`.
 * Release (`alpha === null`) sorts strictly higher than prerelease (`alpha !== null`) on the same triple. */
export function compareAutonomousVersions(a: ParsedAutonomousVersion, b: ParsedAutonomousVersion): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.alpha === b.alpha) {
    const aSub = a.alphaSub ?? null;
    const bSub = b.alphaSub ?? null;
    if (aSub === bSub) return 0;
    if (aSub === null) return -1;
    if (bSub === null) return 1;
    return aSub - bSub;
  }
  if (a.alpha === null) return 1;
  if (b.alpha === null) return -1;
  return a.alpha - b.alpha;
}

/** Assess whether an AGY CLI version is inside the autonomous compatible range (`>= 1.5.32 and < 2.0.0`).
 * Versions below `1.5.32` (such as `1.4.10`, `1.5.27`, `1.5.31`) are intentionally excluded because they
 * predate the live-verified `.agents/hooks.json` read/write/BypassSandbox fence baseline. */
export function assessAgyAutonomousVersion(raw: unknown): AutonomousVersionAssessment {
  const parsed = parseAgyAutonomousVersion(raw);
  const supported = Boolean(
    parsed &&
      parsed.major === 1 &&
      (parsed.minor > 5 || (parsed.minor === 5 && parsed.patch >= 32)),
  );
  return {
    adapter: 'agy',
    matrixRevision: AGY_AUTONOMOUS_VERSION_MATRIX_REVISION,
    compatibleRange: AGY_AUTONOMOUS_COMPATIBLE_RANGE,
    verifiedVersions: AGY_AUTONOMOUS_VERIFIED_VERSIONS,
    status: supported ? 'supported' : 'unsupported',
    version: parsed ? parsed.canonical : null,
    parsed,
  };
}

/** Assess whether a Codex CLI version is inside the autonomous compatible range
 * (`>= 0.174.0-alpha.17 and < 1.0.0`, release or `-alpha.N` suffix only). */
export function assessCodexAutonomousVersion(raw: unknown): AutonomousVersionAssessment {
  const parsed = parseCodexAutonomousVersion(raw);
  const supported = Boolean(
    parsed &&
      parsed.major === 0 &&
      (parsed.minor > 174 ||
        (parsed.minor === 174 &&
          (parsed.patch > 0 || parsed.alpha === null || parsed.alpha >= 17))),
  );
  return {
    adapter: 'codex',
    matrixRevision: CODEX_AUTONOMOUS_VERSION_MATRIX_REVISION,
    compatibleRange: CODEX_AUTONOMOUS_COMPATIBLE_RANGE,
    verifiedVersions: CODEX_AUTONOMOUS_VERIFIED_VERSIONS,
    status: supported ? 'supported' : 'unsupported',
    version: parsed ? parsed.canonical : null,
    parsed,
  };
}

/** Assess whether a Claude Code CLI version is inside the autonomous compatible range (`>= 2.1.285 and < 3.0.0`). */
export function assessClaudeAutonomousVersion(raw: unknown): AutonomousVersionAssessment {
  const parsed = parseClaudeAutonomousVersion(raw);
  const supported = Boolean(
    parsed &&
      parsed.major === 2 &&
      (parsed.minor > 1 || (parsed.minor === 1 && parsed.patch >= 285)),
  );
  return {
    adapter: 'claude',
    matrixRevision: CLAUDE_AUTONOMOUS_VERSION_MATRIX_REVISION,
    compatibleRange: CLAUDE_AUTONOMOUS_COMPATIBLE_RANGE,
    verifiedVersions: CLAUDE_AUTONOMOUS_VERIFIED_VERSIONS,
    status: supported ? 'supported' : 'unsupported',
    version: parsed ? parsed.canonical : null,
    parsed,
  };
}

/** Assess whether a Grok CLI version is inside the autonomous compatible range (`>= 1.0.67 and < 2.0.0`). */
export function assessGrokAutonomousVersion(raw: unknown): AutonomousVersionAssessment {
  const parsed = parseGrokAutonomousVersion(raw);
  const supported = Boolean(
    parsed &&
      parsed.major === 1 &&
      (parsed.minor > 0 || (parsed.minor === 0 && parsed.patch >= 67)),
  );
  return {
    adapter: 'grok',
    matrixRevision: GROK_AUTONOMOUS_VERSION_MATRIX_REVISION,
    compatibleRange: GROK_AUTONOMOUS_COMPATIBLE_RANGE,
    verifiedVersions: GROK_AUTONOMOUS_VERIFIED_VERSIONS,
    status: supported ? 'supported' : 'unsupported',
    version: parsed ? parsed.canonical : null,
    parsed,
  };
}

/** Assess whether an OpenCode CLI version is inside the autonomous compatible range (`>= 1.0.0 and < 3.0.0`). */
export function assessOpenCodeAutonomousVersion(raw: unknown): AutonomousVersionAssessment {
  const parsed = parseOpenCodeAutonomousVersion(raw);
  const supported = Boolean(parsed && (parsed.major === 1 || parsed.major === 2));
  return {
    adapter: 'opencode',
    matrixRevision: OPENCODE_AUTONOMOUS_VERSION_MATRIX_REVISION,
    compatibleRange: OPENCODE_AUTONOMOUS_COMPATIBLE_RANGE,
    verifiedVersions: OPENCODE_AUTONOMOUS_VERIFIED_VERSIONS,
    status: supported ? 'supported' : 'unsupported',
    version: parsed ? parsed.canonical : null,
    parsed,
  };
}

export function assessAutonomousVersion(
  adapter: AutonomousAdapterFamily,
  raw: unknown,
): AutonomousVersionAssessment {
  if (adapter === 'agy') return assessAgyAutonomousVersion(raw);
  if (adapter === 'codex') return assessCodexAutonomousVersion(raw);
  if (adapter === 'claude') return assessClaudeAutonomousVersion(raw);
  if (adapter === 'opencode') return assessOpenCodeAutonomousVersion(raw);
  return assessGrokAutonomousVersion(raw);
}

/** Verify whether a previously verified qualification receipt (`receiptVersion`) may authorize a live binary
 * (`observedVersion`) within the adapter's autonomous compatible range:
 * 1. Both versions must parse strictly and fall within the adapter's compatible range;
 * 2. Anti-downgrade: `observedVersion >= receiptVersion` (silent downgrades are never authorized via range matching). */
export function isAutonomousVersionRangeUpgradeCompatible(
  adapter: AutonomousAdapterFamily,
  receiptVersion: unknown,
  observedVersion: unknown,
): AutonomousVersionUpgradeCheck {
  const rec = assessAutonomousVersion(adapter, receiptVersion);
  const obs = assessAutonomousVersion(adapter, observedVersion);

  if (!rec.parsed || rec.status !== 'supported') {
    return {
      compatible: false,
      adapter,
      matrixRevision: rec.matrixRevision,
      compatibleRange: rec.compatibleRange,
      receiptVersion: rec.version,
      observedVersion: obs.version,
      reason: 'receipt_version_outside_compatible_range',
    };
  }
  if (!obs.parsed || obs.status !== 'supported') {
    return {
      compatible: false,
      adapter,
      matrixRevision: obs.matrixRevision,
      compatibleRange: obs.compatibleRange,
      receiptVersion: rec.version,
      observedVersion: obs.version,
      reason: 'observed_version_outside_compatible_range',
    };
  }
  if (compareAutonomousVersions(obs.parsed, rec.parsed) < 0) {
    return {
      compatible: false,
      adapter,
      matrixRevision: obs.matrixRevision,
      compatibleRange: obs.compatibleRange,
      receiptVersion: rec.version,
      observedVersion: obs.version,
      reason: 'observed_version_downgrade_rejected',
    };
  }
  return {
    compatible: true,
    adapter,
    matrixRevision: obs.matrixRevision,
    compatibleRange: obs.compatibleRange,
    receiptVersion: rec.version,
    observedVersion: obs.version,
    reason: null,
  };
}
