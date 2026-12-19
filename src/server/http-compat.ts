// Zero-dependency cross-runtime HTTP compatibility layer built on node:http.
// Compatible with Node >=22.18, Bun >=1.3.14, and Bun single-file compiled binaries,
// while structurally matching FastifyInstance/FastifyRequest/FastifyReply so all Web UI
// and multi-project routes run identically in both private Fastify and OSS standalone builds.
// Purely erasable TypeScript.

import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface HttpRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly query: unknown;
  readonly params: unknown;
  readonly body: unknown;
  readonly socket: { readonly remoteAddress?: string | undefined };
  readonly routeOptions: { readonly url?: string | undefined };
}

export interface HttpReply {
  header(name: string, value: string | number | readonly string[]): unknown;
  code(statusCode: number): HttpReply;
  type(contentType: string): HttpReply;
  send(payload?: unknown): unknown;
}

export type HttpRouteHandler = (request: HttpRequest, reply: HttpReply) => unknown;

export interface HttpApp {
  get(path: string, handler: HttpRouteHandler): unknown;
  post(path: string, handler: HttpRouteHandler): unknown;
}

export interface StandaloneHttpInjectOptions {
  readonly method?: string;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string | string[] | undefined>>;
  readonly payload?: unknown;
  readonly remoteAddress?: string;
}

export interface StandaloneHttpInjectResponse {
  readonly statusCode: number;
  readonly headers: Readonly<Record<string, string | string[]>>;
  readonly body: string;
  json<T = unknown>(): T;
}

export interface StandaloneHttpApp extends HttpApp {
  addHook(event: 'onRequest', fn: (request: HttpRequest, reply: HttpReply) => void | Promise<void>): void;
  addHook(event: 'onClose', fn: () => void | Promise<void>): void;
  setErrorHandler(fn: (error: unknown, request: HttpRequest, reply: HttpReply) => void | Promise<void>): void;
  listen(opts: { readonly host: string; readonly port: number }): Promise<string>;
  close(): Promise<void>;
  inject(opts: StandaloneHttpInjectOptions): Promise<StandaloneHttpInjectResponse>;
}

interface CompiledRoute {
  readonly method: 'GET' | 'POST';
  readonly pattern: string;
  readonly segments: readonly string[];
  readonly handler: HttpRouteHandler;
}

function splitPathSegments(pathname: string): string[] {
  if (pathname === '/' || pathname === '') return [];
  const trimmed = pathname.startsWith('/') ? pathname.slice(1) : pathname;
  return trimmed.split('/');
}

function matchRoute(
  routes: readonly CompiledRoute[],
  method: string,
  pathname: string,
): { readonly route: CompiledRoute; readonly params: Record<string, string> } | null {
  const incoming = splitPathSegments(pathname);
  for (const route of routes) {
    if (route.method !== method) continue;
    if (route.segments.length !== incoming.length) continue;
    const params: Record<string, string> = {};
    let matched = true;
    for (let i = 0; i < route.segments.length; i += 1) {
      const expected = route.segments[i]!;
      const actual = incoming[i]!;
      if (expected.startsWith(':')) {
        try {
          params[expected.slice(1)] = decodeURIComponent(actual);
        } catch {
          matched = false;
          break;
        }
      } else if (expected !== actual) {
        matched = false;
        break;
      }
    }
    if (matched) return { route, params };
  }
  return null;
}

function parseQueryObject(searchParams: URLSearchParams): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of searchParams.entries()) {
    out[k] = v;
  }
  return out;
}

function normalizeHeaders(
  raw: Readonly<Record<string, string | string[] | undefined>> | undefined,
): Record<string, string | string[] | undefined> {
  const out: Record<string, string | string[] | undefined> = {};
  if (!raw) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined) out[k.toLowerCase()] = v;
  }
  return out;
}

interface InternalReplyState {
  statusCode: number;
  headers: Record<string, string | string[]>;
  sent: boolean;
  sentPayload: unknown;
}

function createReplyHandle(): { readonly reply: HttpReply; readonly state: InternalReplyState } {
  const state: InternalReplyState = {
    statusCode: 200,
    headers: {},
    sent: false,
    sentPayload: undefined,
  };
  const reply: HttpReply = {
    header(name, value) {
      const key = name.toLowerCase();
      const val = Array.isArray(value) ? [...value] : String(value);
      if (key === 'set-cookie') {
        const existing = state.headers[key];
        const nextList = Array.isArray(val) ? val : [val];
        if (existing === undefined) {
          state.headers[key] = nextList.length === 1 ? nextList[0]! : nextList;
        } else {
          const prevList = Array.isArray(existing) ? existing : [existing];
          state.headers[key] = [...prevList, ...nextList];
        }
      } else {
        state.headers[key] = val;
      }
      return reply;
    },
    code(statusCode) {
      state.statusCode = statusCode;
      return reply;
    },
    type(contentType) {
      state.headers['content-type'] = contentType;
      return reply;
    },
    send(payload) {
      state.sent = true;
      state.sentPayload = payload;
      return reply;
    },
  };
  return { reply, state };
}

function serializePayload(state: InternalReplyState): { readonly body: string; readonly headers: Record<string, string | string[]> } {
  const headers = { ...state.headers };
  const payload = state.sentPayload;
  if (payload === undefined || payload === null) {
    return { body: '', headers };
  }
  if (typeof payload === 'string') {
    if (!headers['content-type']) headers['content-type'] = 'text/plain; charset=utf-8';
    return { body: payload, headers };
  }
  if (Buffer.isBuffer(payload)) {
    return { body: payload.toString('utf8'), headers };
  }
  if (!headers['content-type']) headers['content-type'] = 'application/json; charset=utf-8';
  return { body: JSON.stringify(payload), headers };
}

function readRawBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const rawContentLength = req.headers['content-length'];
    if (typeof rawContentLength === 'string' && rawContentLength.trim().length > 0) {
      const declared = Number(rawContentLength.trim());
      if (Number.isFinite(declared) && declared > maxBytes) {
        req.resume();
        rejectBody(Object.assign(new Error('Request body exceeds size limit.'), { statusCode: 413 }));
        return;
      }
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        chunks.length = 0;
        req.resume();
        rejectBody(Object.assign(new Error('Request body exceeds size limit.'), { statusCode: 413 }));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolveBody(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      rejectBody(err);
    });
  });
}

export function createStandaloneHttpApp(options: { readonly bodyLimit?: number } = {}): StandaloneHttpApp {
  const bodyLimit = options.bodyLimit ?? 262144;
  const routes: CompiledRoute[] = [];
  const onRequestHooks: Array<(request: HttpRequest, reply: HttpReply) => void | Promise<void>> = [];
  const onCloseHooks: Array<() => void | Promise<void>> = [];
  let errorHandler: ((error: unknown, request: HttpRequest, reply: HttpReply) => void | Promise<void>) | null = null;
  let server: Server | null = null;

  const dispatch = async (input: {
    method: string;
    rawUrl: string;
    headers: Record<string, string | string[] | undefined>;
    rawBodyText?: string;
    parsedBodyOverride?: unknown;
    hasBodyOverride?: boolean;
    remoteAddress?: string | undefined;
  }): Promise<{ readonly statusCode: number; readonly headers: Record<string, string | string[]>; readonly body: string }> => {
    const method = input.method.toUpperCase();
    let parsedUrl: URL;
    if (
      typeof input.rawUrl !== 'string' ||
      !input.rawUrl.startsWith('/') ||
      input.rawUrl.startsWith('//') ||
      input.rawUrl.includes('\0') ||
      input.rawUrl.includes('\r') ||
      input.rawUrl.includes('\n')
    ) {
      return {
        statusCode: 400,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        body: JSON.stringify({ code: 'INVALID_ARGUMENT', message: 'Malformed request target.' }),
      };
    }
    try {
      parsedUrl = new URL(input.rawUrl, 'http://127.0.0.1');
    } catch {
      return {
        statusCode: 400,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        body: JSON.stringify({ code: 'INVALID_ARGUMENT', message: 'Malformed request target.' }),
      };
    }
    const matched = matchRoute(routes, method, parsedUrl.pathname);
    const { reply, state } = createReplyHandle();

    let parsedBody: unknown = undefined;
    let bodyParseError: unknown = null;
    if (input.hasBodyOverride) {
      if (typeof input.parsedBodyOverride === 'string') {
        const trimmed = input.parsedBodyOverride.trim();
        if (trimmed.length > 0) {
          try {
            parsedBody = JSON.parse(trimmed);
          } catch (err) {
            bodyParseError = err;
          }
        }
      } else {
        parsedBody = input.parsedBodyOverride;
      }
    } else if (typeof input.rawBodyText === 'string' && input.rawBodyText.trim().length > 0) {
      const ct = String(input.headers['content-type'] ?? '').toLowerCase();
      if (ct.includes('application/json') || ct === '') {
        try {
          parsedBody = JSON.parse(input.rawBodyText);
        } catch (err) {
          bodyParseError = err;
        }
      } else {
        parsedBody = input.rawBodyText;
      }
    }

    const request: HttpRequest = {
      method,
      url: input.rawUrl,
      headers: input.headers,
      query: parseQueryObject(parsedUrl.searchParams),
      params: matched ? matched.params : {},
      body: parsedBody,
      socket: { remoteAddress: input.remoteAddress ?? '127.0.0.1' },
      routeOptions: { url: matched ? matched.route.pattern : undefined },
    };

    try {
      for (const hook of onRequestHooks) {
        await hook(request, reply);
        if (state.sent) break;
      }
      if (!state.sent) {
        if (bodyParseError) {
          throw bodyParseError;
        }
        if (!matched) {
          reply.code(404).send({ error: 'Not Found', statusCode: 404 });
        } else {
          const returned = await matched.route.handler(request, reply);
          if (!state.sent && returned !== undefined) {
            reply.send(returned);
          }
        }
      }
    } catch (err) {
      if (errorHandler) {
        await errorHandler(err, request, reply);
      } else {
        reply.code(500).send({ error: 'Internal Server Error' });
      }
    }

    const serialized = serializePayload(state);
    return {
      statusCode: state.statusCode,
      headers: serialized.headers,
      body: serialized.body,
    };
  };

  return {
    get(path, handler) {
      routes.push({ method: 'GET', pattern: path, segments: splitPathSegments(path), handler });
    },
    post(path, handler) {
      routes.push({ method: 'POST', pattern: path, segments: splitPathSegments(path), handler });
    },
    addHook(event: 'onRequest' | 'onClose', fn: ((...args: never[]) => unknown)) {
      if (event === 'onRequest') {
        onRequestHooks.push(fn as (request: HttpRequest, reply: HttpReply) => void | Promise<void>);
      } else {
        onCloseHooks.push(fn as () => void | Promise<void>);
      }
    },
    setErrorHandler(fn) {
      errorHandler = fn;
    },
    async listen(opts) {
      const host = opts.host;
      if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost') {
        throw new Error('Standalone Milestone Flow HTTP server refuses non-loopback bind addresses.');
      }
      let closingServer: Server | null = null;
      const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
        res.once('finish', () => {
          if (closingServer && typeof closingServer.closeIdleConnections === 'function') {
            closingServer.closeIdleConnections();
          }
        });
        void (async () => {
          const method = req.method ?? 'GET';
          const rawUrl = req.url ?? '/';
          const headers = normalizeHeaders(req.headers);
          let rawBodyText = '';
          if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
            try {
              rawBodyText = await readRawBody(req, bodyLimit);
            } catch (err) {
              const code = err && typeof err === 'object' && 'statusCode' in err ? Number((err as { statusCode?: number }).statusCode) || 400 : 400;
              res.writeHead(code, {
                'content-type': 'application/json; charset=utf-8',
                'cache-control': 'no-store',
                connection: 'close',
              });
              res.end(
                JSON.stringify({
                  code: code === 413 ? 'PAYLOAD_TOO_LARGE' : 'INVALID_ARGUMENT',
                  message: code === 413 ? 'Request body exceeds maximum allowed size.' : 'Request body rejected.',
                }),
              );
              return;
            }
          }
          const out = await dispatch({
            method,
            rawUrl,
            headers,
            rawBodyText,
            remoteAddress: req.socket.remoteAddress ?? undefined,
          });
          const outHeaders = closingServer ? { ...out.headers, connection: 'close' } : out.headers;
          res.writeHead(out.statusCode, outHeaders);
          res.end(out.body);
        })().catch(() => {
          if (!res.headersSent) {
            res.writeHead(500, {
              'content-type': 'application/json; charset=utf-8',
              ...(closingServer ? { connection: 'close' } : {}),
            });
          }
          res.end(JSON.stringify({ code: 'INTERNAL_ERROR' }));
        });
      });
      server = srv;
      (srv as Server & { __mfMarkClosing?: () => void }).__mfMarkClosing = () => {
        closingServer = srv;
      };

      await new Promise<void>((resolveListen, rejectListen) => {
        server!.once('error', (err) => {
          server = null;
          rejectListen(err);
        });
        server!.listen({ host, port: opts.port, exclusive: true }, () => {
          server!.removeAllListeners('error');
          resolveListen();
        });
      });
      const addr = server!.address() as AddressInfo;
      return `http://${host}:${addr.port}`;
    },
    async close() {
      if (server) {
        const closing = server as Server & { __mfMarkClosing?: () => void };
        server = null;
        closing.__mfMarkClosing?.();
        await new Promise<void>((resolveClose) => {
          closing.close(() => resolveClose());
          if (typeof closing.closeIdleConnections === 'function') {
            closing.closeIdleConnections();
          }
        });
      }
      for (const hook of onCloseHooks) {
        await hook();
      }
    },
    async inject(opts) {
      const hasBody = opts.payload !== undefined;
      if (hasBody) {
        const serializedBytes =
          typeof opts.payload === 'string'
            ? Buffer.byteLength(opts.payload, 'utf8')
            : Buffer.byteLength(JSON.stringify(opts.payload), 'utf8');
        if (serializedBytes > bodyLimit) {
          const body = JSON.stringify({
            code: 'PAYLOAD_TOO_LARGE',
            message: 'Request body exceeds maximum allowed size.',
          });
          return {
            statusCode: 413,
            headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
            body,
            json<T = unknown>() {
              return JSON.parse(body) as T;
            },
          };
        }
      }
      const out = await dispatch({
        method: opts.method ?? 'GET',
        rawUrl: opts.url,
        headers: normalizeHeaders(opts.headers),
        parsedBodyOverride: opts.payload,
        hasBodyOverride: hasBody,
        remoteAddress: opts.remoteAddress ?? '127.0.0.1',
      });
      return {
        statusCode: out.statusCode,
        headers: out.headers,
        body: out.body,
        json<T = unknown>() {
          return JSON.parse(out.body) as T;
        },
      };
    },
  };
}
