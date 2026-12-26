// OpenCode host version matrix.
// Compatible range check (>= 1.0.0 and < 3.0.0); purely erasable TypeScript; zero regex literals.

export interface OpenCodeVersionAssessment {
  readonly matrixRevision: string;
  readonly status: "supported" | "unsupported";
  readonly version: string | null;
}

export const OPENCODE_VERSION_MATRIX_REVISION = "mf-opencode-matrix-2026-12-26-v2";

export const SUPPORTED_OPENCODE_VERSIONS: readonly string[] = Object.freeze([
  "1.0.0",
  "2.6.7",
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

function parseOpenCodeMajor(version: string): number | null {
  const parts = version.split(".");
  if (parts.length !== 3) {
    return null;
  }
  const major = parseStrictUint(parts[0]!);
  const minor = parseStrictUint(parts[1]!);
  const patch = parseStrictUint(parts[2]!);
  if (major === null || minor === null || patch === null) {
    return null;
  }
  return major;
}

function isSupportedOpenCodeVersion(version: string): boolean {
  const major = parseOpenCodeMajor(version);
  return major === 1 || major === 2;
}

export function isOpenCodeV2Version(version: unknown): boolean {
  if (typeof version !== "string") {
    return false;
  }
  return parseOpenCodeMajor(version) === 2;
}

export function assessOpenCodeVersion(version: unknown): OpenCodeVersionAssessment {
  if (typeof version !== "string") {
    return {
      matrixRevision: OPENCODE_VERSION_MATRIX_REVISION,
      status: "unsupported",
      version: null,
    };
  }
  if (isSupportedOpenCodeVersion(version)) {
    return {
      matrixRevision: OPENCODE_VERSION_MATRIX_REVISION,
      status: "supported",
      version,
    };
  }
  return {
    matrixRevision: OPENCODE_VERSION_MATRIX_REVISION,
    status: "unsupported",
    version,
  };
}
