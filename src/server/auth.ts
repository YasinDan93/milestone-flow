import { createHash, timingSafeEqual } from 'node:crypto';
import type { HttpRequest } from './http-compat.ts';
import type { ActorContext } from '../storage/command-results.ts';
import { ProtocolError } from '../protocol/errors.ts';

export interface Credential {
  actor_kind: 'model' | 'browser' | 'control';
  actor: ActorContext;
  scopes: readonly string[];
  csrf_token?: string;
  allowed_origin?: string;
  /** Optional explicit project restriction inherited by delegated browser sessions. */
  authorized_project_ids?: readonly string[] | null;
  /** Optional per-project operation grant map (enforces least-privilege per project!). */
  project_scopes?: Readonly<Record<string, readonly string[]>>;
}
export interface Authentication {
  resolveCredential(token: string): Credential | null | Promise<Credential | null>;
  resolveCookieCredential?(
    cookieToken: string,
    originKey: string,
    onRenewed?: (maxAgeSeconds: number) => void,
  ): Credential | null | Promise<Credential | null>;
  mcpCredential?: string;
}
export function equalSecret(left: string, right: string): boolean {
  return timingSafeEqual(createHash('sha256').update(left).digest(), createHash('sha256').update(right).digest());
}
export function isLoopback(address: string | undefined): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}
export function forbidden(): never { throw new ProtocolError('FORBIDDEN', 'Credential or connection is not authorized.'); }
export async function resolveCredential(auth: Authentication | undefined, token: string | undefined): Promise<Credential> {
  if (!auth || !token || token.length > 4096) forbidden();
  const credential = await auth.resolveCredential(token);
  if (!credential || !['model', 'browser', 'control'].includes(credential.actor_kind)) forbidden();
  // The resolver is a trusted port, but detach its mutable objects from this request.
  return structuredClone(credential);
}
export const UI_SESSION_COOKIE_NAME = 'mf_ui_session';
export const UI_ORIGIN_KEY_HEADER = 'x-mf-origin-key';

export type RequestSessionDescriptor =
  | { kind: 'bearer'; bearer_token: string }
  | { kind: 'cookie'; cookie_token: string; origin_key: string };

export function extractCookieValue(cookieHeader: string | undefined, name: string): string | undefined {
  if (typeof cookieHeader !== 'string' || !cookieHeader.trim()) return undefined;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key !== name) continue;
    const rawVal = part.slice(idx + 1).trim();
    if (!rawVal) return undefined;
    try {
      const decoded = decodeURIComponent(rawVal);
      return decoded.length > 0 && decoded.length <= 4096 ? decoded : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function extractBearerToken(request: HttpRequest): string | undefined {
  const match = /^Bearer ([^\s]+)$/.exec(request.headers.authorization ?? '');
  return match?.[1] && match[1].length <= 4096 ? match[1] : undefined;
}

export function extractOriginKey(request: HttpRequest): string | undefined {
  const raw = request.headers[UI_ORIGIN_KEY_HEADER];
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 && trimmed.length <= 4096 ? trimmed : undefined;
}

export function extractRequestSessionDescriptor(request: HttpRequest): RequestSessionDescriptor | null {
  const bearer = extractBearerToken(request);
  if (bearer) return { kind: 'bearer', bearer_token: bearer };
  const cookieToken = extractCookieValue(request.headers.cookie, UI_SESSION_COOKIE_NAME);
  const originKey = extractOriginKey(request);
  if (cookieToken && originKey) {
    return { kind: 'cookie', cookie_token: cookieToken, origin_key: originKey };
  }
  return null;
}

export function extractRequestSessionToken(request: HttpRequest): string | undefined {
  return extractBearerToken(request);
}

export async function authenticate(
  request: HttpRequest,
  auth?: Authentication,
  onCookieRenewed?: (cookieToken: string, maxAgeSeconds: number) => void,
): Promise<Credential> {
  if (!isLoopback(request.socket.remoteAddress)) forbidden();
  const bearerToken = extractBearerToken(request);
  let credential: Credential;
  if (bearerToken) {
    // Explicit Bearer header resolves strictly via Bearer/control/model resolvers — NEVER cookie tokens.
    credential = await resolveCredential(auth, bearerToken);
  } else {
    const cookieToken = extractCookieValue(request.headers.cookie, UI_SESSION_COOKIE_NAME);
    const originKey = extractOriginKey(request);
    if (!cookieToken || !originKey || !auth?.resolveCookieCredential) forbidden();
    const resolved = await auth.resolveCookieCredential(
      cookieToken,
      originKey,
      onCookieRenewed ? (maxAgeSeconds) => onCookieRenewed(cookieToken, maxAgeSeconds) : undefined,
    );
    if (!resolved || resolved.actor_kind !== 'browser') forbidden();
    credential = structuredClone(resolved);
    // HttpOnly browser cookies are strictly scoped to same-origin, port-bound loopback browser sessions only.
    const secFetchSite = request.headers['sec-fetch-site'];
    if (secFetchSite === 'cross-site') forbidden();
    if (credential.allowed_origin) {
      const host = request.headers.host;
      let expectedHost: string | null = null;
      try { expectedHost = new URL(credential.allowed_origin).host; } catch { expectedHost = null; }
      if (!host || !expectedHost || host.toLowerCase() !== expectedHost.toLowerCase()) forbidden();
    }
  }
  const origin = request.headers.origin;
  const write = !['GET', 'HEAD', 'OPTIONS'].includes(request.method);
  if (origin !== undefined && (!credential.allowed_origin || origin !== credential.allowed_origin)) forbidden();
  if (write && (credential.actor_kind === 'browser' || origin !== undefined)) {
    const csrf = request.headers['x-csrf-token'];
    if (!origin || origin !== credential.allowed_origin || typeof csrf !== 'string' ||
        !credential.csrf_token || !equalSecret(csrf, credential.csrf_token)) forbidden();
  }
  return credential;
}
export function authorizeOperation(credential: Credential, operation: string): void {
  if (operation === 'accept_user_decision' || operation === 'maintenance_callback' ||
      !credential.scopes.includes(operation) || !credential.actor.permissions.includes(operation)) forbidden();
}
