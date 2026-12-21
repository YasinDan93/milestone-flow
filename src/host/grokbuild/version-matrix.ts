// Cursor / Grok Build host version matrix.
// Compatible range check (>= 1.0.0 and < 2.0.0); purely erasable TypeScript; zero regex literals.

export interface GrokBuildVersionAssessment {
  readonly matrixRevision: string;
  readonly status: "supported" | "unsupported";
  readonly version: string | null;
}

export const GROKBUILD_VERSION_MATRIX_REVISION = "mf-grokbuild-matrix-2026-12-20-v1";

export const SUPPORTED_GROKBUILD_VERSIONS: readonly string[] = Object.freeze([
  "1.0.67",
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

function isSupportedGrokBuildVersion(version: string): boolean {
  const parts = version.split(".");
  if (parts.length !== 3) {
    return false;
  }
  const major = parseStrictUint(parts[0]!);
  const minor = parseStrictUint(parts[1]!);
  const patch = parseStrictUint(parts[2]!);
  if (major === null || minor === null || patch === null) {
    return false;
  }
  return major === 1;
}

export function assessGrokBuildVersion(version: unknown): GrokBuildVersionAssessment {
  if (typeof version !== "string") {
    return {
      matrixRevision: GROKBUILD_VERSION_MATRIX_REVISION,
      status: "unsupported",
      version: null,
    };
  }
  if (isSupportedGrokBuildVersion(version)) {
    return {
      matrixRevision: GROKBUILD_VERSION_MATRIX_REVISION,
      status: "supported",
      version,
    };
  }
  return {
    matrixRevision: GROKBUILD_VERSION_MATRIX_REVISION,
    status: "unsupported",
    version,
  };
}
