// Antigravity / AGY host version matrix.
// Compatible ranges (>= 1.4.10 < 2.0.0 or >= 2.39.0 < 3.0.0); purely erasable TypeScript; zero regex literals.

export interface AgyVersionAssessment {
  readonly matrixRevision: string;
  readonly status: "supported" | "unsupported";
  readonly version: string | null;
}

export const AGY_VERSION_MATRIX_REVISION = "mf-agy-matrix-2026-12-10-v2";

export const SUPPORTED_AGY_VERSIONS: readonly string[] = Object.freeze([
  "1.4.10",
  "2.39.0",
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

function isSupportedAgyVersion(version: string): boolean {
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
  if (major === 1) {
    return minor > 4 || (minor === 4 && patch >= 10);
  }
  if (major === 2) {
    return minor >= 39;
  }
  return false;
}

export function assessAgyVersion(version: unknown): AgyVersionAssessment {
  if (typeof version !== "string") {
    return {
      matrixRevision: AGY_VERSION_MATRIX_REVISION,
      status: "unsupported",
      version: null,
    };
  }
  if (isSupportedAgyVersion(version)) {
    return {
      matrixRevision: AGY_VERSION_MATRIX_REVISION,
      status: "supported",
      version,
    };
  }
  return {
    matrixRevision: AGY_VERSION_MATRIX_REVISION,
    status: "unsupported",
    version,
  };
}
