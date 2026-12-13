// Pure verification policy types and check network-policy validator (zero platform/codex-plugin dependencies).
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { ProtocolError } from "../protocol/errors.ts";

export type CheckNetworkPolicy = "none" | "loopback_only";

export interface CheckCommandSpec {
  id: string;
  executable: string;
  argv: string[];
  timeout_seconds: number;
  /** Optional explicit sandbox network policy for this check (defaults to `'none'`).
   * Use `'loopback_only'` only when the approved check must bind/connect on 127.0.0.1/localhost. */
  network_policy?: CheckNetworkPolicy;
}

export function validateCheckNetworkPolicy(policy: unknown, context: string): CheckNetworkPolicy {
  if (policy === undefined) return "none";
  if (policy === "none" || policy === "loopback_only") return policy;
  throw new ProtocolError(
    "INVALID_ARGUMENT",
    `Invalid check network_policy for ${context}: expected "none" or "loopback_only", received ${JSON.stringify(policy)}.`,
  );
}

export interface VerificationPolicy {
  external_review_mode: "optional" | "required";
  external_reviewer_configured: boolean;
  internal_independent_review_enabled: boolean;
}

const WORKER_ENV_KEYS = [
  "HOME",
  "PATH",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "CODEX_HOME",
] as const;

export function workerEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (let i = 0; i < WORKER_ENV_KEYS.length; i += 1) {
    const key = WORKER_ENV_KEYS[i]!;
    const value = source[key];
    if (
      typeof value === "string" &&
      !value.includes("\0") &&
      !value.includes("\n") &&
      !value.includes("\r")
    ) {
      env[key] = value;
    }
  }
  return env;
}
