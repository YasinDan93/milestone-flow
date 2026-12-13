// Hardened Docker/Podman container check runner for Milestone Flow (M2 cross-platform isolation).
// Imports ONLY node:* built-ins so it stays self-contained in the OSS export.
// Purely erasable TypeScript (Node 22.18+/24 & Bun 1.3.14+ compatible). Zero regular expressions.

import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const CONTAINER_OUTPUT_DEFAULT_MAX_BYTES = 8192;
export const CONTAINER_OUTPUT_HARD_MAX_BYTES = 65_536;
export const CONTAINER_TIMEOUT_MIN_MS = 1000;
export const CONTAINER_TIMEOUT_MAX_MS = 300_000;
export const MILESTONE_FLOW_STATE_SUBDIR = ".milestone-flow";

/** Remote daemon / context environment variables stripped from container CLI invocations
 * and rejected if set in the caller environment. */
export const CONTAINER_REMOTE_OVERRIDE_ENV_KEYS: readonly string[] = Object.freeze([
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_TLS_VERIFY",
  "DOCKER_CERT_PATH",
  "DOCKER_API_VERSION",
  "DOCKER_CONFIG",
  "CONTAINER_HOST",
  "CONTAINER_CONNECTION",
  "CONTAINER_SSHKEY",
  "PODMAN_CONNECTIONS_CONF",
]);

const PROBE_TIMEOUT_MAX_MS = 5000;
const KILL_TIMEOUT_MS = 5000;
const PROBE_BUFFER_BYTES = 65_536;
const RUN_BUFFER_BYTES = 524_288;
const MAX_IMAGE_CHARS = 256;
const MAX_ARGV_ITEMS = 32;
const MAX_ARG_BYTES = 1024;
const MAX_CONTAINER_NAME_CHARS = 64;
const MAX_HIDDEN_SUBDIRS = 8;
const MAX_SUBDIR_CHARS = 255;
const MAX_ENDPOINT_CHARS = 512;
const MAX_WIN_PATH_CHARS = 4096;
const SHA256_PREFIX = "sha256:";
const SHA256_HEX_LEN = 64;

export type ContainerRuntime = "docker" | "podman";
export type ContainerNetworkPolicy = "none" | "loopback_only";
export type ContainerMountTarget = "local" | "wsl2";

export interface ContainerProcessResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly spawnError: "not_found" | "other" | null;
}

export type ContainerProcessExecutor = (
  args: readonly string[],
  options: { readonly timeoutMs: number; readonly maxBufferBytes: number },
) => ContainerProcessResult;

export interface VerifiedWorkspaceContainerMount {
  readonly ok: true;
  readonly workspaceHostPath: string;
  readonly bindSource: string;
  readonly target: ContainerMountTarget;
  readonly hiddenSubdirs: readonly string[];
}

export type PreparedWorkspaceMount =
  | VerifiedWorkspaceContainerMount
  | { readonly ok: false; readonly reason: "workspace_not_mountable" };

interface VerifiedMountInternal {
  readonly workspaceHostPath: string;
  readonly bindSource: string;
  readonly target: ContainerMountTarget;
  readonly hiddenSubdirs: readonly string[];
}

// Module-private WeakMap: shallow copies ({ ...mount }), Object.create(mount), and plain objects
// are NOT in this map and cannot forge or detach a verified mount source.
const VERIFIED_MOUNTS = new WeakMap<VerifiedWorkspaceContainerMount, VerifiedMountInternal>();

export interface ContainerRunArgsInput {
  readonly runtime?: ContainerRuntime;
  readonly networkPolicy?: ContainerNetworkPolicy;
  readonly image: string;
  readonly mount: VerifiedWorkspaceContainerMount;
  readonly argv: readonly string[];
  readonly timeoutMs: number;
  readonly containerName: string;
}

export interface ContainerRunRequest {
  readonly runtime?: ContainerRuntime;
  readonly networkPolicy?: ContainerNetworkPolicy;
  readonly mountTarget?: ContainerMountTarget;
  readonly image: string;
  readonly workspacePath: string;
  readonly extraHiddenSubdirs?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly argv: readonly string[];
  readonly timeoutMs: number;
  readonly containerName: string;
  readonly maxOutputBytes?: number;
}

export type ContainerRunFailureReason =
  | "invalid_request"
  | "unsupported_network_policy"
  | "workspace_not_mountable"
  | "untrusted_endpoint"
  | "runtime_unavailable"
  | "container_start_failed"
  | "timeout"
  | "internal_error";

export type ContainerRunOutcome =
  | {
      readonly ok: true;
      readonly exitCode: number;
      readonly outputExcerpt: string;
      readonly truncated: boolean;
      readonly durationMs: number;
    }
  | {
      readonly ok: false;
      readonly reason: ContainerRunFailureReason;
      readonly cleanupConfirmed: boolean;
    };

export type EndpointVerificationResult =
  | { readonly ok: true; readonly endpoint: string; readonly pinArgs: readonly string[] }
  | { readonly ok: false; readonly reason: "runtime_unavailable" | "untrusted_endpoint" };

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isAsciiLower(code: number): boolean {
  return code >= 0x61 && code <= 0x7a;
}

function isAsciiUpper(code: number): boolean {
  return code >= 0x41 && code <= 0x5a;
}

function isAsciiAlpha(code: number): boolean {
  return isAsciiLower(code) || isAsciiUpper(code);
}

function isAsciiAlnum(code: number): boolean {
  return isAsciiAlpha(code) || isAsciiDigit(code);
}

function isLowerHex(code: number): boolean {
  return isAsciiDigit(code) || (code >= 0x61 && code <= 0x66);
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

function hasWhitespaceOrControl(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f || code === 0x2028 || code === 0x2029 || value[i]!.trim().length === 0) {
      return true;
    }
  }
  return false;
}

export function isValidContainerRuntime(value: unknown): value is ContainerRuntime {
  return value === "docker" || value === "podman";
}

/** Convert a strict Windows drive-letter workspace path (e.g. `C:\work\dev\repo`) into a WSL2
 * `/mnt/<drive>/...` mount path. Rejects relative paths, bare drive roots (`C:\`), UNC paths
 * (`\\server\share`), `.` / `..` traversal segments, commas (Docker `--mount` CSV injection),
 * colons inside segments, and control characters. */
export function windowsPathToWslPath(winPath: unknown): string | null {
  if (typeof winPath !== "string" || winPath.length < 4 || winPath.length > MAX_WIN_PATH_CHARS) {
    return null;
  }
  if (hasControlChar(winPath) || winPath.includes(",")) {
    return null;
  }
  if (winPath.startsWith("\\\\") || winPath.startsWith("//")) {
    return null;
  }
  const driveCode = winPath.charCodeAt(0);
  if (!isAsciiAlpha(driveCode) || winPath.charCodeAt(1) !== 0x3a /* : */) {
    return null;
  }
  const sepCode = winPath.charCodeAt(2);
  if (sepCode !== 0x5c /* \ */ && sepCode !== 0x2f /* / */) {
    return null;
  }

  const drive = String.fromCharCode(driveCode).toLowerCase();
  const restRaw = winPath.slice(3);
  const normalized = restRaw.split("\\").join("/");
  let end = normalized.length;
  while (end > 0 && normalized.charCodeAt(end - 1) === 0x2f) {
    end -= 1;
  }
  const trimmed = normalized.slice(0, end);
  if (trimmed.length === 0) {
    return null;
  }
  const segments = trimmed.split("/");
  const cleanSegments: string[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg.length === 0 || seg === "." || seg === ".." || seg.includes(":")) {
      return null;
    }
    cleanSegments.push(seg);
  }
  if (cleanSegments.length === 0) {
    return null;
  }
  return `/mnt/${drive}/${cleanSegments.join("/")}`;
}

export function isTrustedLocalUnixEndpointUri(value: unknown): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_ENDPOINT_CHARS) {
    return false;
  }
  if (hasWhitespaceOrControl(value) || value.includes("..")) {
    return false;
  }
  if (!value.startsWith("unix:///")) {
    return false;
  }
  const sockPath = value.slice("unix://".length);
  return sockPath.length > 1 && sockPath.startsWith("/") && !sockPath.includes("\\");
}

export function isTrustedLocalEndpointUri(value: unknown): boolean {
  if (isTrustedLocalUnixEndpointUri(value)) {
    return true;
  }
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_ENDPOINT_CHARS) {
    return false;
  }
  if (hasWhitespaceOrControl(value) || value.includes("..")) {
    return false;
  }
  const npipePrefix = "npipe:////./pipe/";
  if (!value.startsWith(npipePrefix)) {
    return false;
  }
  const pipeName = value.slice(npipePrefix.length);
  if (pipeName.length === 0 || pipeName.includes("/") || pipeName.includes("\\")) {
    return false;
  }
  for (let i = 0; i < pipeName.length; i += 1) {
    const c = pipeName.charCodeAt(i);
    if (!(isAsciiAlnum(c) || c === 0x2e || c === 0x5f || c === 0x2d)) {
      return false;
    }
  }
  return true;
}

function isTrustedLocalSocketPath(value: string): boolean {
  if (value.length === 0 || value.length > MAX_ENDPOINT_CHARS) {
    return false;
  }
  if (hasWhitespaceOrControl(value) || value.includes("..")) {
    return false;
  }
  if (isTrustedLocalEndpointUri(value)) {
    return true;
  }
  return value.startsWith("/") && value.length > 1 && !value.includes("\\");
}

export function hasUntrustedContainerEnvOverride(env: Readonly<Record<string, string | undefined>>): boolean {
  for (let i = 0; i < CONTAINER_REMOTE_OVERRIDE_ENV_KEYS.length; i += 1) {
    const key = CONTAINER_REMOTE_OVERRIDE_ENV_KEYS[i]!;
    const val = env[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return true;
    }
  }
  return false;
}

export function buildSanitizedContainerEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string | undefined> {
  const blocked = new Set<string>(CONTAINER_REMOTE_OVERRIDE_ENV_KEYS);
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    if (!blocked.has(k)) {
      out[k] = v;
    }
  }
  return out;
}

export function isPinnedImageRef(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_IMAGE_CHARS) {
    return false;
  }
  if (hasWhitespaceOrControl(value)) {
    return false;
  }
  const at = value.indexOf("@");
  if (at <= 0 || value.indexOf("@", at + 1) !== -1) {
    return false;
  }
  const namePart = value.slice(0, at);
  if (!isAsciiAlnum(namePart.charCodeAt(0)) || namePart.endsWith("/") || namePart.endsWith(":") || namePart.includes("..")) {
    return false;
  }
  for (let i = 0; i < namePart.length; i += 1) {
    const c = namePart.charCodeAt(i);
    const allowed =
      isAsciiAlnum(c) || c === 0x2e /* . */ || c === 0x5f /* _ */ || c === 0x2d /* - */ || c === 0x2f /* / */ || c === 0x3a /* : */;
    if (!allowed) {
      return false;
    }
  }
  const digest = value.slice(at + 1);
  if (!digest.startsWith(SHA256_PREFIX)) {
    return false;
  }
  const hex = digest.slice(SHA256_PREFIX.length);
  if (hex.length !== SHA256_HEX_LEN) {
    return false;
  }
  for (let i = 0; i < hex.length; i += 1) {
    if (!isLowerHex(hex.charCodeAt(i))) {
      return false;
    }
  }
  return true;
}

export function isValidCheckArgv(value: unknown): value is readonly string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_ARGV_ITEMS) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item !== "string" || item.length === 0) {
      return false;
    }
    if (hasControlChar(item) || Buffer.byteLength(item, "utf8") > MAX_ARG_BYTES) {
      return false;
    }
  }
  const first = value[0] as string;
  return first.trim().length > 0 && !first.startsWith("-");
}

export function isValidContainerName(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > MAX_CONTAINER_NAME_CHARS) {
    return false;
  }
  if (!isAsciiAlnum(value.charCodeAt(0))) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (!(isAsciiLower(c) || isAsciiDigit(c) || c === 0x2d /* - */)) {
      return false;
    }
  }
  return true;
}

export function isValidHiddenSubdirName(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > MAX_SUBDIR_CHARS) {
    return false;
  }
  if (value === "." || value === ".." || hasControlChar(value)) {
    return false;
  }
  if (value.includes("/") || value.includes("\\") || value.includes(",")) {
    return false;
  }
  return true;
}

function isSafeBindSourcePath(value: string): boolean {
  if (value.length === 0 || value.includes(",") || hasControlChar(value)) {
    return false;
  }
  const isPosix = value.startsWith("/");
  if (!isPosix && !isAbsolute(value)) {
    return false;
  }
  if (isPosix) {
    const parts = value.split("/").filter((s) => s.length > 0);
    if (parts.length === 0) return false;
    for (let i = 0; i < parts.length; i += 1) {
      if (parts[i] === "." || parts[i] === "..") return false;
    }
    if (parts[0] === "mnt" && parts.length <= 2) {
      return false;
    }
    return true;
  }
  return dirname(value) !== value;
}

function isEqualOrWithin(realTarget: string, realRoot: string): boolean {
  const rel = relative(realRoot, realTarget);
  return rel === "" || (!isAbsolute(rel) && rel.split(sep)[0] !== "..");
}

function canonicalizePath(rawPath: string, depth = 0): string | null {
  if (depth > 20 || rawPath.length === 0) return null;
  const resolved = resolve(rawPath);
  if (existsSync(resolved)) {
    try {
      return realpathSync(resolved);
    } catch {
      return null;
    }
  }
  const tail: string[] = [];
  let cursor = resolved;
  while (true) {
    if (existsSync(cursor)) {
      try {
        const base = realpathSync(cursor);
        return tail.length > 0 ? join(base, ...tail) : base;
      } catch {
        return null;
      }
    }
    try {
      if (lstatSync(cursor).isSymbolicLink()) {
        const expanded = resolve(dirname(cursor), readlinkSync(cursor));
        return canonicalizePath(tail.length > 0 ? join(expanded, ...tail) : expanded, depth + 1);
      }
    } catch {
      // Missing entry; continue walking upward.
    }
    const parent = dirname(cursor);
    if (parent === cursor) return resolved;
    tail.unshift(basename(cursor));
    cursor = parent;
  }
}

/** Validate a local host workspace for safe read-only container bind-mounting, automatically compute
 * required tmpfs masks (`.milestone-flow` + optional subdirectories), and register the resulting
 * object in a module-private WeakMap so neither the mount source nor the masks can be forged or detached. */
export function prepareWorkspaceContainerMount(
  workspacePath: string,
  options: {
    readonly target?: ContainerMountTarget;
    readonly extraHiddenSubdirs?: readonly string[];
    readonly env?: Readonly<Record<string, string | undefined>>;
  } = {},
): PreparedWorkspaceMount {
  const target: ContainerMountTarget = options.target ?? "local";
  if (target !== "local" && target !== "wsl2") {
    return { ok: false, reason: "workspace_not_mountable" };
  }
  if (typeof workspacePath !== "string" || workspacePath.length === 0 || hasControlChar(workspacePath)) {
    return { ok: false, reason: "workspace_not_mountable" };
  }
  let wsReal: string;
  try {
    wsReal = realpathSync(resolve(workspacePath));
    if (!statSync(wsReal).isDirectory()) {
      return { ok: false, reason: "workspace_not_mountable" };
    }
  } catch {
    return { ok: false, reason: "workspace_not_mountable" };
  }

  const envMap = options.env ?? process.env;
  const rawHome = envMap["HOME"] ?? envMap["USERPROFILE"];
  const homeReal = canonicalizePath(typeof rawHome === "string" && rawHome.length > 0 ? rawHome : homedir());

  if (
    dirname(wsReal) === wsReal ||
    wsReal.includes(",") ||
    hasControlChar(wsReal) ||
    (homeReal !== null && isEqualOrWithin(homeReal, wsReal))
  ) {
    return { ok: false, reason: "workspace_not_mountable" };
  }

  const requested: string[] = [MILESTONE_FLOW_STATE_SUBDIR];
  if (options.extraHiddenSubdirs) {
    for (let i = 0; i < options.extraHiddenSubdirs.length; i += 1) {
      const sub = options.extraHiddenSubdirs[i];
      if (!isValidHiddenSubdirName(sub)) {
        return { ok: false, reason: "workspace_not_mountable" };
      }
      if (!requested.includes(sub)) {
        requested.push(sub);
      }
    }
  }
  if (requested.length > MAX_HIDDEN_SUBDIRS) {
    return { ok: false, reason: "workspace_not_mountable" };
  }

  const hiddenSubdirs: string[] = [];
  for (let i = 0; i < requested.length; i += 1) {
    const sub = requested[i]!;
    const subPath = join(wsReal, sub);
    try {
      const st = lstatSync(subPath);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return { ok: false, reason: "workspace_not_mountable" };
      }
      hiddenSubdirs.push(sub);
    } catch (err: unknown) {
      if ((err as { readonly code?: unknown } | null)?.code !== "ENOENT") {
        return { ok: false, reason: "workspace_not_mountable" };
      }
    }
  }

  let bindSource: string;
  if (target === "wsl2") {
    const wslBind = windowsPathToWslPath(wsReal);
    if (wslBind === null || !isSafeBindSourcePath(wslBind)) {
      return { ok: false, reason: "workspace_not_mountable" };
    }
    bindSource = wslBind;
  } else {
    if (!isSafeBindSourcePath(wsReal)) {
      return { ok: false, reason: "workspace_not_mountable" };
    }
    bindSource = wsReal;
  }

  const frozenHidden = Object.freeze([...hiddenSubdirs]);
  const verified: VerifiedWorkspaceContainerMount = Object.freeze({
    ok: true as const,
    workspaceHostPath: wsReal,
    bindSource,
    target,
    hiddenSubdirs: frozenHidden,
  });
  VERIFIED_MOUNTS.set(verified, {
    workspaceHostPath: wsReal,
    bindSource,
    target,
    hiddenSubdirs: frozenHidden,
  });
  return verified;
}

export function truncateUtf8(
  text: string,
  maxBytes: number = CONTAINER_OUTPUT_DEFAULT_MAX_BYTES,
): { readonly text: string; readonly truncated: boolean } {
  const limit = maxBytes < 0 ? 0 : Math.floor(maxBytes);
  let used = 0;
  let i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const bytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (used + bytes > limit) {
      return { text: text.slice(0, i), truncated: true };
    }
    used += bytes;
    i += step;
  }
  return { text, truncated: false };
}

function stripOutputControlChars(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if ((code <= 0x1f && code !== 0x09 && code !== 0x0a) || code === 0x7f) {
      continue;
    }
    out += raw[i]!;
  }
  return out;
}

function isTokenChar(code: number): boolean {
  return isAsciiAlnum(code) || code === 0x2d /* - */ || code === 0x5f /* _ */ || code === 0x2e /* . */;
}

const REDACT_CTRL_PREFIX = ["mf-", "ctrl-"].join("");
const REDACT_EFF_PREFIX = ["mf-", "eff-"].join("");
const REDACT_SK_PREFIX = ["sk", "-"].join("");
const REDACT_PEM_KEY_SUFFIX = ["PRIVATE ", "KEY-----"].join("");

function redactTokenPrefix(text: string, prefix: string, minTailLen: number, caseInsensitive = false): string {
  const hay = caseInsensitive ? text.toLowerCase() : text;
  const needle = caseInsensitive ? prefix.toLowerCase() : prefix;
  let cursor = 0;
  let out = "";
  while (cursor < text.length) {
    const idx = hay.indexOf(needle, cursor);
    if (idx === -1) {
      out += text.slice(cursor);
      break;
    }
    if (prefix === REDACT_SK_PREFIX && idx > 0 && isAsciiAlnum(text.charCodeAt(idx - 1))) {
      out += text.slice(cursor, idx + prefix.length);
      cursor = idx + prefix.length;
      continue;
    }
    let end = idx + prefix.length;
    while (end < text.length && isTokenChar(text.charCodeAt(end))) {
      end += 1;
    }
    if (end - (idx + prefix.length) >= minTailLen) {
      out += `${text.slice(cursor, idx)}[REDACTED]`;
      cursor = end;
    } else {
      out += text.slice(cursor, idx + prefix.length);
      cursor = idx + prefix.length;
    }
  }
  return out;
}

function redactPemPrivateKeys(text: string): string {
  const startMarker = "-----BEGIN ";
  let cursor = 0;
  let out = "";
  while (cursor < text.length) {
    const startIdx = text.indexOf(startMarker, cursor);
    if (startIdx === -1) {
      out += text.slice(cursor);
      break;
    }
    const lineEnd = text.indexOf("\n", startIdx);
    const headerSlice = lineEnd === -1 ? text.slice(startIdx) : text.slice(startIdx, lineEnd);
    if (!headerSlice.includes(REDACT_PEM_KEY_SUFFIX)) {
      out += text.slice(cursor, startIdx + startMarker.length);
      cursor = startIdx + startMarker.length;
      continue;
    }
    const endTagStart = text.indexOf("-----END ", startIdx + headerSlice.length);
    if (endTagStart === -1) {
      out += `${text.slice(cursor, startIdx)}[REDACTED]`;
      break;
    }
    const endKeyPos = text.indexOf(REDACT_PEM_KEY_SUFFIX, endTagStart);
    if (endKeyPos === -1) {
      out += `${text.slice(cursor, startIdx)}[REDACTED]`;
      break;
    }
    out += `${text.slice(cursor, startIdx)}[REDACTED]`;
    cursor = endKeyPos + REDACT_PEM_KEY_SUFFIX.length;
  }
  return out;
}

/** Zero-regex sensitive token & private-key redaction for container check output excerpts. */
export function redactContainerOutput(raw: string): string {
  let out = redactPemPrivateKeys(raw);
  out = redactTokenPrefix(out, REDACT_CTRL_PREFIX, 8);
  out = redactTokenPrefix(out, REDACT_EFF_PREFIX, 8);
  out = redactTokenPrefix(out, "Bearer ", 12, true);
  out = redactTokenPrefix(out, REDACT_SK_PREFIX, 16);
  return out;
}

export function buildContainerRunArgs(req: ContainerRunArgsInput): string[] {
  if (typeof req !== "object" || req === null || Array.isArray(req)) {
    throw new Error("invalid_request");
  }
  if (req.networkPolicy !== undefined && req.networkPolicy !== "none") {
    throw new Error("unsupported_network_policy");
  }
  if (req.runtime !== undefined && !isValidContainerRuntime(req.runtime)) {
    throw new Error("invalid_request");
  }
  // Only exact object references registered by prepareWorkspaceContainerMount are accepted.
  const internalMount =
    typeof req.mount === "object" && req.mount !== null ? VERIFIED_MOUNTS.get(req.mount) : undefined;
  if (internalMount === undefined) {
    throw new Error("unverified_mount");
  }
  if (!isPinnedImageRef(req.image) || !isValidCheckArgv(req.argv) || !isValidContainerName(req.containerName)) {
    throw new Error("invalid_request");
  }
  if (
    typeof req.timeoutMs !== "number" ||
    !Number.isInteger(req.timeoutMs) ||
    req.timeoutMs < CONTAINER_TIMEOUT_MIN_MS ||
    req.timeoutMs > CONTAINER_TIMEOUT_MAX_MS
  ) {
    throw new Error("invalid_request");
  }

  const args: string[] = [
    "run",
    "--rm",
    "--init",
    "--pull=never",
    "--name",
    req.containerName,
    "--network=none",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=64m",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--pids-limit=128",
    "--memory=512m",
    "--cpus=1",
    "--user",
    "65534:65534",
    "--mount",
    `type=bind,source=${internalMount.bindSource},target=/workspace,readonly`,
  ];
  const seen = new Set<string>();
  for (let i = 0; i < internalMount.hiddenSubdirs.length; i += 1) {
    const sub = internalMount.hiddenSubdirs[i]!;
    if (seen.has(sub)) continue;
    seen.add(sub);
    args.push("--mount", `type=tmpfs,destination=/workspace/${sub},readonly`);
  }
  args.push("--workdir", "/workspace", "--entrypoint", req.argv[0]!, req.image, ...req.argv.slice(1));
  return args;
}

export function createContainerCliExecutor(
  runtime: ContainerRuntime = "docker",
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): ContainerProcessExecutor {
  if (!isValidContainerRuntime(runtime)) {
    throw new Error("invalid_runtime");
  }
  return (args, options) => {
    const res = spawnSync(runtime, args, {
      shell: false,
      env: buildSanitizedContainerEnv(baseEnv),
      encoding: "utf8",
      timeout: options.timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: options.maxBufferBytes,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const code = (res.error as { readonly code?: string } | undefined)?.code;
    const stdout = typeof res.stdout === "string" ? res.stdout : "";
    const stderr = typeof res.stderr === "string" ? res.stderr : "";
    if (code === "ENOENT") {
      return { status: null, stdout: "", stderr: "", timedOut: false, spawnError: "not_found" };
    }
    if (code === "ETIMEDOUT") {
      return { status: null, stdout, stderr, timedOut: true, spawnError: null };
    }
    if (code === "ENOBUFS") {
      return { status: null, stdout, stderr, timedOut: false, spawnError: null };
    }
    if (res.error) {
      return { status: null, stdout: "", stderr: "", timedOut: false, spawnError: "other" };
    }
    return {
      status: typeof res.status === "number" ? res.status : null,
      stdout,
      stderr,
      timedOut: false,
      spawnError: null,
    };
  };
}

export const dockerCliExecutor: ContainerProcessExecutor = createContainerCliExecutor("docker");

/** Verify that the active container runtime points strictly to a trusted local endpoint
 * (local Unix socket or Windows named pipe, never tcp://, ssh://, http://, or remote Podman),
 * and return the exact CLI flags (`pinArgs`) that bind all subsequent session calls to that endpoint. */
export function verifyTrustedContainerEndpoint(
  runtime: ContainerRuntime,
  executor: ContainerProcessExecutor,
  options: { readonly timeoutMs?: number; readonly unixOnly?: boolean } = {},
): EndpointVerificationResult {
  const timeoutMs = Math.min(options.timeoutMs ?? PROBE_TIMEOUT_MAX_MS, PROBE_TIMEOUT_MAX_MS);
  const unixOnly = options.unixOnly === true;

  if (runtime === "docker") {
    const ctxRes = executor(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], {
      timeoutMs,
      maxBufferBytes: PROBE_BUFFER_BYTES,
    });
    if (ctxRes.spawnError !== null || ctxRes.timedOut || ctxRes.status !== 0) {
      return { ok: false, reason: "runtime_unavailable" };
    }
    const raw = ctxRes.stdout.replaceAll("\u0000", "").trim();
    if (raw.includes("\n") || raw.includes("\r")) {
      return { ok: false, reason: "untrusted_endpoint" };
    }
    const trusted = unixOnly ? isTrustedLocalUnixEndpointUri(raw) : isTrustedLocalEndpointUri(raw);
    return trusted
      ? { ok: true, endpoint: raw, pinArgs: Object.freeze(["-H", raw]) }
      : { ok: false, reason: "untrusted_endpoint" };
  }

  const infoRes = executor(["info", "--format", "{{.Host.ServiceIsRemote}}|{{.Host.RemoteSocket.Path}}"], {
    timeoutMs,
    maxBufferBytes: PROBE_BUFFER_BYTES,
  });
  if (infoRes.spawnError !== null || infoRes.timedOut || infoRes.status !== 0) {
    return { ok: false, reason: "runtime_unavailable" };
  }
  const line = infoRes.stdout.replaceAll("\u0000", "").trim();
  if (line.includes("\n") || line.includes("\r")) {
    return { ok: false, reason: "untrusted_endpoint" };
  }
  const sepIdx = line.indexOf("|");
  if (sepIdx === -1 || line.indexOf("|", sepIdx + 1) !== -1) {
    return { ok: false, reason: "untrusted_endpoint" };
  }
  const isRemote = line.slice(0, sepIdx).trim();
  const socketPath = line.slice(sepIdx + 1).trim();
  if (isRemote === "false") {
    if (socketPath.length === 0) {
      return { ok: true, endpoint: "local-podman", pinArgs: Object.freeze(["--remote=false"]) };
    }
    const okSock = unixOnly
      ? isTrustedLocalUnixEndpointUri(socketPath) ||
        (socketPath.startsWith("/") && !socketPath.includes("..") && !hasWhitespaceOrControl(socketPath))
      : isTrustedLocalSocketPath(socketPath);
    return okSock
      ? { ok: true, endpoint: socketPath, pinArgs: Object.freeze(["--remote=false"]) }
      : { ok: false, reason: "untrusted_endpoint" };
  }
  if (isRemote === "true") {
    const okSock = unixOnly ? isTrustedLocalUnixEndpointUri(socketPath) : isTrustedLocalEndpointUri(socketPath);
    return okSock
      ? { ok: true, endpoint: socketPath, pinArgs: Object.freeze(["--remote", "--url", socketPath]) }
      : { ok: false, reason: "untrusted_endpoint" };
  }
  return { ok: false, reason: "untrusted_endpoint" };
}

function tryKillContainer(executor: ContainerProcessExecutor, containerName: string): boolean {
  try {
    const res = executor(["kill", containerName], {
      timeoutMs: KILL_TIMEOUT_MS,
      maxBufferBytes: PROBE_BUFFER_BYTES,
    });
    if (res.spawnError === null && !res.timedOut && res.status === 0) {
      return true;
    }
    if (res.spawnError !== null || res.timedOut) {
      return false;
    }
    // `kill` can exit non-zero if the container remained in `Created` state or was already stopped
    // and removed by `--rm` when the client process (e.g. `wsl.exe`) exited on timeout. Force-remove
    // first, then verify absence authoritatively via `ps -a` on the same pinned daemon endpoint.
    const rmRes = executor(["rm", "-f", containerName], {
      timeoutMs: KILL_TIMEOUT_MS,
      maxBufferBytes: PROBE_BUFFER_BYTES,
    });
    if (rmRes.spawnError !== null || rmRes.timedOut) {
      return false;
    }
    const psRes = executor(["ps", "-a", "--format", "{{.Names}}"], {
      timeoutMs: KILL_TIMEOUT_MS,
      maxBufferBytes: PROBE_BUFFER_BYTES,
    });
    if (psRes.spawnError !== null || psRes.timedOut || psRes.status !== 0) {
      return false;
    }
    const lines = psRes.stdout.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!.trim();
      if (line.length === 0) continue;
      const aliases = line.split(",");
      for (let j = 0; j < aliases.length; j += 1) {
        const name = aliases[j]!.trim();
        if (name === containerName || name === `/${containerName}`) {
          return false;
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function runHardenedContainerCheck(
  req: ContainerRunRequest,
  executor?: ContainerProcessExecutor,
): ContainerRunOutcome {
  let launched = false;
  let cleanupExec: ContainerProcessExecutor | null = null;
  let containerNameToClean: string | null = null;

  try {
    if (typeof req !== "object" || req === null || Array.isArray(req)) {
      return { ok: false, reason: "invalid_request", cleanupConfirmed: true };
    }
    if (executor !== undefined && typeof executor !== "function") {
      return { ok: false, reason: "invalid_request", cleanupConfirmed: true };
    }
    if (req.networkPolicy !== undefined && req.networkPolicy !== "none") {
      return { ok: false, reason: "unsupported_network_policy", cleanupConfirmed: true };
    }
    const runtime: ContainerRuntime = req.runtime ?? "docker";
    if (!isValidContainerRuntime(runtime)) {
      return { ok: false, reason: "invalid_request", cleanupConfirmed: true };
    }
    const mountTarget: ContainerMountTarget = req.mountTarget ?? "local";
    if (mountTarget !== "local" && mountTarget !== "wsl2") {
      return { ok: false, reason: "invalid_request", cleanupConfirmed: true };
    }
    if (!isPinnedImageRef(req.image) || !isValidCheckArgv(req.argv) || !isValidContainerName(req.containerName)) {
      return { ok: false, reason: "invalid_request", cleanupConfirmed: true };
    }
    if (
      typeof req.timeoutMs !== "number" ||
      !Number.isInteger(req.timeoutMs) ||
      req.timeoutMs < CONTAINER_TIMEOUT_MIN_MS ||
      req.timeoutMs > CONTAINER_TIMEOUT_MAX_MS
    ) {
      return { ok: false, reason: "invalid_request", cleanupConfirmed: true };
    }
    if (req.maxOutputBytes !== undefined) {
      if (
        typeof req.maxOutputBytes !== "number" ||
        !Number.isInteger(req.maxOutputBytes) ||
        req.maxOutputBytes < 0 ||
        req.maxOutputBytes > CONTAINER_OUTPUT_HARD_MAX_BYTES
      ) {
        return { ok: false, reason: "invalid_request", cleanupConfirmed: true };
      }
    }
    if (typeof req.workspacePath !== "string" || req.workspacePath.length === 0) {
      return { ok: false, reason: "invalid_request", cleanupConfirmed: true };
    }

    const envMap = req.env ?? process.env;
    if (hasUntrustedContainerEnvOverride(envMap)) {
      return { ok: false, reason: "untrusted_endpoint", cleanupConfirmed: true };
    }

    // Always validate workspace and derive bindSource + .milestone-flow masks from the same call.
    const prep = prepareWorkspaceContainerMount(req.workspacePath, {
      target: mountTarget,
      ...(req.extraHiddenSubdirs !== undefined ? { extraHiddenSubdirs: req.extraHiddenSubdirs } : {}),
      env: envMap,
    });
    if (!prep.ok) {
      return { ok: false, reason: "workspace_not_mountable", cleanupConfirmed: true };
    }

    const execFn = executor ?? createContainerCliExecutor(runtime, envMap);
    const runArgs = buildContainerRunArgs({
      runtime,
      networkPolicy: "none",
      image: req.image,
      mount: prep,
      argv: req.argv,
      timeoutMs: req.timeoutMs,
      containerName: req.containerName,
    });
    const maxOutputBytes = req.maxOutputBytes ?? CONTAINER_OUTPUT_DEFAULT_MAX_BYTES;
    const probeTimeoutMs = Math.min(req.timeoutMs, PROBE_TIMEOUT_MAX_MS);

    const endpointCheck = verifyTrustedContainerEndpoint(runtime, execFn, {
      timeoutMs: probeTimeoutMs,
      unixOnly: mountTarget === "wsl2",
    });
    if (!endpointCheck.ok) {
      return { ok: false, reason: endpointCheck.reason, cleanupConfirmed: true };
    }

    // Pin the verified local daemon endpoint to every subsequent command (version, run, kill) in this session.
    const pinnedExec: ContainerProcessExecutor = (args, opts) =>
      execFn([...endpointCheck.pinArgs, ...args], opts);

    const probe = pinnedExec(["version", "--format", "{{.Server.Version}}"], {
      timeoutMs: probeTimeoutMs,
      maxBufferBytes: PROBE_BUFFER_BYTES,
    });
    if (probe.spawnError !== null || probe.timedOut || probe.status !== 0) {
      return { ok: false, reason: "runtime_unavailable", cleanupConfirmed: true };
    }

    launched = true;
    cleanupExec = pinnedExec;
    containerNameToClean = req.containerName;

    const startedAt = Date.now();
    const res = pinnedExec(runArgs, {
      timeoutMs: req.timeoutMs,
      maxBufferBytes: RUN_BUFFER_BYTES,
    });
    const durationMs = Math.max(0, Date.now() - startedAt);

    if (res.spawnError !== null) {
      return { ok: false, reason: "runtime_unavailable", cleanupConfirmed: true };
    }
    if (res.timedOut) {
      const cleanupConfirmed = tryKillContainer(pinnedExec, req.containerName);
      return { ok: false, reason: "timeout", cleanupConfirmed };
    }
    if (res.status === null || !Number.isInteger(res.status)) {
      const cleanupConfirmed = tryKillContainer(pinnedExec, req.containerName);
      return { ok: false, reason: "internal_error", cleanupConfirmed };
    }
    if (res.status === 125) {
      return { ok: false, reason: "container_start_failed", cleanupConfirmed: true };
    }

    const cleaned = redactContainerOutput(stripOutputControlChars(`${res.stdout ?? ""}${res.stderr ?? ""}`));
    const cut = truncateUtf8(cleaned, maxOutputBytes);
    return {
      ok: true,
      exitCode: res.status,
      outputExcerpt: cut.text,
      truncated: cut.truncated,
      durationMs,
    };
  } catch {
    if (!launched || cleanupExec === null || containerNameToClean === null) {
      return { ok: false, reason: "internal_error", cleanupConfirmed: true };
    }
    const cleanupConfirmed = tryKillContainer(cleanupExec, containerNameToClean);
    return { ok: false, reason: "internal_error", cleanupConfirmed };
  }
}
