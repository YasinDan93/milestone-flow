// Codex CLI host version matrix.
// Compatible range check (>= 0.174.0-alpha.17 and < 0.175.0, optional -alpha.N suffix); purely erasable TypeScript; zero regex literals.

export interface CodexVersionAssessment {
  readonly matrixRevision: string;
  readonly status: "supported" | "unsupported";
  readonly version: string | null;
}

export const CODEX_VERSION_MATRIX_REVISION = "mf-codex-cli-matrix-2026-12-10-v2";

export const SUPPORTED_CODEX_CLI_VERSIONS: readonly string[] = Object.freeze([
  "0.174.0-alpha.17",
]);

function parseStrictUint(part: string): number | null {
  if (part.length === 0) {
    return null;
  }
  if (part.length > 1 && part.charCodeAt(0) === 0x30) {
    return null;
  }
  for (let i = 0; i < part.length; i += 1) {
    const code = part.charCodeAt(i);
    if (code < 0x30 || code > 0x39) {
      return null;
    }
  }
  const value = Number(part);
  return Number.isSafeInteger(value) ? value : null;
}

function isSupportedCodexVersion(version: string): boolean {
  const dashIndex = version.indexOf("-");
  const core = dashIndex === -1 ? version : version.slice(0, dashIndex);
  let alpha: number | null = null;
  if (dashIndex !== -1) {
    const suffix = version.slice(dashIndex + 1);
    const prefix = "alpha.";
    if (!suffix.startsWith(prefix)) {
      return false;
    }
    alpha = parseStrictUint(suffix.slice(prefix.length));
    if (alpha === null) {
      return false;
    }
  }
  const parts = core.split(".");
  if (parts.length !== 3) {
    return false;
  }
  const major = parseStrictUint(parts[0]!);
  const minor = parseStrictUint(parts[1]!);
  const patch = parseStrictUint(parts[2]!);
  if (major === null || minor === null || patch === null) {
    return false;
  }
  if (major !== 0 || minor !== 174) {
    return false;
  }
  if (patch > 0) {
    return true;
  }
  return alpha === null || alpha >= 17;
}

export function assessCodexVersion(version: unknown): CodexVersionAssessment {
  if (typeof version !== "string") {
    return {
      matrixRevision: CODEX_VERSION_MATRIX_REVISION,
      status: "unsupported",
      version: null,
    };
  }
  if (isSupportedCodexVersion(version)) {
    return {
      matrixRevision: CODEX_VERSION_MATRIX_REVISION,
      status: "supported",
      version,
    };
  }
  return {
    matrixRevision: CODEX_VERSION_MATRIX_REVISION,
    status: "unsupported",
    version,
  };
}
