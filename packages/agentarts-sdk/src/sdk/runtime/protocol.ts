import { createHash } from 'node:crypto';
import { validateHeaderName } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import {
  ExecutionError,
  boundedInteger,
  requireIdentifier,
  type ExecutionCoordinator,
  type ExecutionPrincipal,
} from './execution.js';
import type { Response } from './app.js';
import type { Logger } from '../utils/logging.js';

/** One bounded, explicit, value-free field path for a public protocol error. */
export interface ProtocolErrorDetail {
  readonly path: readonly (string | number)[];
  readonly code: string;
  readonly message: string;
  readonly limit?: number;
  readonly actual?: number;
}

const MAX_PROTOCOL_DETAIL_ITEMS = 8;
const MAX_PROTOCOL_DETAIL_PATH = 8;
const MAX_PROTOCOL_DETAIL_SEGMENT = 64;
const MAX_PROTOCOL_DETAIL_MESSAGE = 200;

/** Keep only reviewed public fields; never copy caller-controlled objects wholesale. */
function sanitizeProtocolErrorDetail(detail: unknown): readonly ProtocolErrorDetail[] | undefined {
  if (!Array.isArray(detail)) return undefined;
  const result: ProtocolErrorDetail[] = [];
  for (const item of detail.slice(0, MAX_PROTOCOL_DETAIL_ITEMS)) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const value = item as Record<string, unknown>;
    if (typeof value.code !== 'string' || typeof value.message !== 'string' || !Array.isArray(value.path)) {
      continue;
    }
    const path: Array<string | number> = [];
    for (const segment of value.path.slice(0, MAX_PROTOCOL_DETAIL_PATH)) {
      if (typeof segment === 'number') path.push(segment);
      else if (typeof segment === 'string') path.push(segment.slice(0, MAX_PROTOCOL_DETAIL_SEGMENT));
    }
    result.push({
      path,
      code: value.code.slice(0, 64),
      message: value.message.slice(0, MAX_PROTOCOL_DETAIL_MESSAGE),
      ...(typeof value.limit === 'number' && Number.isFinite(value.limit) ? { limit: value.limit } : {}),
      ...(typeof value.actual === 'number' && Number.isFinite(value.actual) ? { actual: value.actual } : {}),
    });
  }
  return result.length ? result : undefined;
}

export class ProtocolHttpError extends Error {
  readonly detail?: readonly ProtocolErrorDetail[];
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {},
    detail?: readonly ProtocolErrorDetail[],
  ) {
    super(message);
    this.name = 'ProtocolHttpError';
    this.detail = sanitizeProtocolErrorDetail(detail);
  }
}
export interface ProtocolRequest {
  readonly method: string;
  readonly path: string;
  /** Full request target, including any query string, when the transport provides it. */
  readonly url?: string;
  readonly headers: Readonly<IncomingHttpHeaders>;
  readonly signal: AbortSignal;
  json(maxBytes?: number, timeoutMs?: number, allowEmpty?: boolean): Promise<unknown>;
}
export interface ProtocolHost {
  readonly executions: ExecutionCoordinator;
  readonly logger: Logger;
  acquireSlot(): { release(): void };
}
export interface ProtocolRoute {
  readonly path: string;
  readonly methods: readonly string[];
}

export interface RuntimeProtocol {
  readonly authentication?: ProtocolAuthentication;
  readonly routes: readonly ProtocolRoute[];
  /** Use a per-registration HTTP limit instead of the runtime default pool. */
  readonly maxRequests?: number;
  handle(request: ProtocolRequest, host: ProtocolHost): Promise<Response>;
  shutdown?(): Promise<void>;
}

/** A native HTTP handler owns the body and response for its registered paths. */
export interface RuntimeHttpProtocol {
  readonly authentication?: ProtocolAuthentication;
  readonly routes: ReadonlyArray<ProtocolRoute & { readonly prefix?: boolean }>;
  readonly maxRequests: number;
  /** Optional wire envelope for route, method and capacity rejections issued by the host. */
  rejectionBody?(status: number, code: string): Record<string, unknown>;
  handleHttp(request: IncomingMessage, response: ServerResponse): void | Promise<void>;
  shutdown?(): Promise<void>;
}

export interface ProtocolRegistration {
  /** Stop dispatch immediately and wait for protocol and response cleanup. */
  dispose(): Promise<void>;
}
const MAX_PROVIDER_AUTHENTICATIONS = 64;
const MAX_HTTP_PROTOCOL_AUTHENTICATIONS = MAX_PROVIDER_AUTHENTICATIONS / 2;
type HttpAuthenticationProtocol = 'a2a-http' | 'ag-ui';
const authentications = new WeakMap<ProtocolAuthenticator, {
  total: number;
  'a2a-http': number;
  'ag-ui': number;
}>();
export type ProtocolAuthenticator = (
  request: Pick<ProtocolRequest, 'headers' | 'signal'>,
) => ExecutionPrincipal | null | Promise<ExecutionPrincipal | null>;
export interface ProtocolAuthentication {
  readonly authenticate: ProtocolAuthenticator;
  readonly protocol: HttpAuthenticationProtocol;
}

const registeredAuthenticators = new WeakMap<ProtocolAuthenticator, { 'a2a-http': number; 'ag-ui': number }>();

/** Reserve provider capacity when both protocol families are registered. */
export function registerProtocolAuthentication({ authenticate, protocol }: ProtocolAuthentication): () => void {
  const registered = registeredAuthenticators.get(authenticate) ?? { 'a2a-http': 0, 'ag-ui': 0 };
  registered[protocol]++;
  registeredAuthenticators.set(authenticate, registered);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    registered[protocol]--;
    if (!registered['a2a-http'] && !registered['ag-ui']) registeredAuthenticators.delete(authenticate);
  };
}

export interface ProtocolSessionOptions {
  /** Return a verified scope, undefined for no session, or throw to deny access. */
  resolveSessionScope?: (
    request: Pick<ProtocolRequest, 'headers' | 'signal'>,
    principal: ExecutionPrincipal,
  ) => string | undefined | Promise<string | undefined>;
  /** Additional explicit request header names for approved HTTP origins. */
  extraAllowedHeaders?: readonly string[];
}

export function protocolAllowedHeaders(defaults: readonly string[], extra: readonly string[] = []): string[] {
  if (!Array.isArray(extra)) throw new TypeError('Expected a list of CORS header names');
  const names = new Set(defaults);
  for (const name of extra) {
    validateHeaderName(name);
    if (name === '*') throw new TypeError('Wildcard CORS headers are not supported');
    names.add(name.toLowerCase());
  }
  return [...names];
}

/** Auth providers verify credentials; identity is never inferred from JSON or tenant query fields. */
export async function authenticateProtocol(
  request: Pick<ProtocolRequest, 'headers' | 'signal'>,
  authenticate: ProtocolAuthenticator,
  timeoutMs = 5000,
  protocol?: HttpAuthenticationProtocol,
): Promise<ExecutionPrincipal> {
  return (await authenticateProtocolSession(request, authenticate, undefined, protocol, timeoutMs)).principal;
}

/** Resolve the session under the same timeout, abort and provider capacity as authentication. */
export async function authenticateProtocolSession(
  request: Pick<ProtocolRequest, 'headers' | 'signal'>,
  authenticate: ProtocolAuthenticator,
  resolveSessionScope: ProtocolSessionOptions['resolveSessionScope'],
  protocol?: HttpAuthenticationProtocol,
  timeoutMs = 5000,
): Promise<{ principal: ExecutionPrincipal; session?: string }> {
  boundedInteger(timeoutMs, 'authentication timeout', 2147483647);
  if (request.signal.aborted)
    throw new ProtocolHttpError(408, 'REQUEST_ABORTED', 'Request aborted');
  const pending = authentications.get(authenticate) ?? { total: 0, 'a2a-http': 0, 'ag-ui': 0 };
  const registered = registeredAuthenticators.get(authenticate);
  const shared = registered && registered['a2a-http'] > 0 && registered['ag-ui'] > 0;
  if (pending.total >= MAX_PROVIDER_AUTHENTICATIONS ||
      (shared && protocol !== undefined && pending[protocol] >= MAX_HTTP_PROTOCOL_AUTHENTICATIONS))
    throw new ProtocolHttpError(503, 'AUTHENTICATION_CAPACITY', 'Authentication capacity reached');
  const controller = new AbortController();
  const abort = () => controller.abort();
  request.signal.addEventListener('abort', abort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: (() => void) | undefined;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      cancel = () => reject(new ProtocolHttpError(408, 'REQUEST_ABORTED', 'Request aborted'));
      request.signal.addEventListener('abort', cancel, { once: true });
      timer = setTimeout(() => {
        controller.abort();
        reject(new ProtocolHttpError(401, 'UNAUTHENTICATED', 'Authentication failed'));
      }, timeoutMs);
    });
    pending.total++;
    if (protocol !== undefined) pending[protocol]++;
    authentications.set(authenticate, pending);
    const operation = Promise.resolve()
      .then(async () => {
        if (controller.signal.aborted)
          throw new ProtocolHttpError(408, 'REQUEST_ABORTED', 'Request aborted');
        try {
          const principal = await authenticate({
            headers: request.headers,
            signal: controller.signal,
          });
          if (!principal) return null;
          // The provider owns its exceptions (including ProtocolHttpError) and
          // property accessors. None of their messages, codes or headers are public.
          const verified = Object.freeze({
            tenantId: requireIdentifier(principal.tenantId, 'tenantId'),
            subject: requireIdentifier(principal.subject, 'subject'),
          });
          if (resolveSessionScope === undefined) return { principal: verified };
          if (controller.signal.aborted) return null;
          const value = await resolveSessionScope({ headers: request.headers, signal: controller.signal }, verified);
          const session = createHash('sha256')
            .update(JSON.stringify(value === undefined ? [] : [requireIdentifier(value, 'sessionScope')]))
            .digest('hex');
          return { principal: verified, session };
        } catch {
          throw new ProtocolHttpError(401, 'UNAUTHENTICATED', 'Authentication failed');
        }
      })
      .finally(() => {
        // A timed-out or aborted request still occupies capacity until the
        // provider's operation actually settles.
        pending.total--;
        if (protocol !== undefined) pending[protocol]--;
        if (pending.total === 0) authentications.delete(authenticate);
      });
    const principal = await Promise.race([operation, timeout]);
    if (!principal) throw new ProtocolHttpError(401, 'UNAUTHENTICATED', 'Authentication required');
    return principal;
  } catch (error) {
    if (error instanceof ProtocolHttpError) throw error;
    // Provider exception messages can contain credentials; do not reflect or log them.
    throw new ProtocolHttpError(401, 'UNAUTHENTICATED', 'Authentication failed');
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener('abort', abort);
    if (cancel) request.signal.removeEventListener('abort', cancel);
  }
}

export function makeProtocolRequest(
  req: IncomingMessage,
  path: string,
  signal: AbortSignal,
  contentTypes: readonly string[] = ['application/json'],
): ProtocolRequest {
  let consumed = false;
  return {
    method: req.method ?? 'GET',
    path,
    url: req.url ?? path,
    headers: Object.freeze({ ...req.headers }),
    signal,
    json(maxBytes = 1024 * 1024, timeoutMs = 10000, allowEmpty = false) {
      boundedInteger(maxBytes, 'request byte limit', 16 * 1024 * 1024);
      boundedInteger(timeoutMs, 'body timeout', 2147483647);
      if (consumed)
        return Promise.reject(new ProtocolHttpError(400, 'INVALID_BODY', 'Body already consumed'));
      consumed = true;
      const contentType = req.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
      if (!allowEmpty && (!contentType || !contentTypes.includes(contentType)))
        return Promise.reject(
          new ProtocolHttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'application/json required'),
        );
      return new Promise<unknown>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        const fail = (status: number, code: string, message: string) => {
          cleanup();
          req.pause();
          reject(new ProtocolHttpError(status, code, message));
        };
        const data = (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > maxBytes) fail(413, 'BODY_TOO_LARGE', 'Request body too large');
          else chunks.push(chunk);
        };
        const end = () => {
          cleanup();
          if (allowEmpty && bytes === 0) { resolve({}); return; }
          if (!contentType || !contentTypes.includes(contentType)) {
            reject(new ProtocolHttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'application/json required'));
            return;
          }
          try {
            const value: unknown = JSON.parse(
              new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)),
            );
            let nodes = 0;
            const inspect = (item: unknown, depth: number): void => {
              if (depth > 64 || ++nodes > 20000) throw new Error('JSON complexity limit');
              if (item && typeof item === 'object')
                for (const key of Object.keys(item)) {
                  if (['__proto__', 'constructor', 'prototype'].includes(key))
                    throw new Error('Unsafe JSON key');
                  inspect((item as Record<string, unknown>)[key], depth + 1);
                }
            };
            inspect(value, 0);
            resolve(value);
          } catch {
            reject(new ProtocolHttpError(400, 'INVALID_JSON', 'Invalid JSON'));
          }
        };
        const aborted = () => fail(408, 'REQUEST_ABORTED', 'Request aborted');
        const failed = () => fail(400, 'INVALID_BODY', 'Cannot read request body');
        const timer = setTimeout(
          () => fail(408, 'BODY_TIMEOUT', 'Request body timed out'),
          timeoutMs,
        );
        function cleanup() {
          clearTimeout(timer);
          req.off('data', data);
          req.off('end', end);
          req.off('error', failed);
          signal.removeEventListener('abort', aborted);
        }
        req.on('data', data);
        req.once('end', end);
        req.once('error', failed);
        signal.addEventListener('abort', aborted, { once: true });
        if (signal.aborted || req.aborted) aborted();
        else if (req.readableEnded) end();
      });
    },
  };
}

export function protocolFailure(error: unknown): ProtocolHttpError {
  if (error instanceof ProtocolHttpError) return error;
  if (error instanceof ExecutionError) {
    const status =
      error.code === 'INPUT_LIMIT'
        ? 413
        : error.code === 'NOT_FOUND'
          ? 404
          : error.code === 'CONFLICT'
            ? 409
            : error.code === 'CAPACITY'
              ? 503
              : 400;
    return new ProtocolHttpError(status, error.code, error.message);
  }
  if (error instanceof Error && error.name === 'ConcurrencyLimitError')
    return new ProtocolHttpError(503, 'CONCURRENCY_LIMIT_EXCEEDED', 'Service busy');
  return new ProtocolHttpError(500, 'INTERNAL_ERROR', 'Internal error');
}

/** Explicit origins only. No wildcard origins or ambient-cookie credential grants. */
export function protocolOrigins(origins: readonly string[] = []): readonly string[] {
  if (origins.length > 32) throw new RangeError('Too many CORS origins');
  return Object.freeze(
    origins.map((value) => {
      const url = new URL(value);
      if (
        !['http:', 'https:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        url.pathname !== '/' ||
        url.hostname.includes('*')
      )
        throw new TypeError('Invalid CORS origin');
      return url.origin;
    }),
  );
}
export function protocolCors(
  request: ProtocolRequest,
  origins: readonly string[],
  methods: readonly string[],
  headers: readonly string[],
): Record<string, string> {
  const origin = request.headers.origin;
  if (origin === undefined && request.method !== 'OPTIONS') return {};
  if (typeof origin !== 'string' || !origins.includes(origin))
    throw new ProtocolHttpError(403, 'ORIGIN_NOT_ALLOWED', 'Origin not allowed');
  const cors: Record<string, string> = { 'access-control-allow-origin': origin, vary: 'Origin' };
  if (request.method === 'OPTIONS') {
    const method = request.headers['access-control-request-method'];
    const requested = request.headers['access-control-request-headers'];
    if (
      typeof method !== 'string' ||
      !methods.includes(method) ||
      (requested !== undefined &&
        (typeof requested !== 'string' ||
          requested.split(',').some((header) => !headers.includes(header.trim().toLowerCase()))))
    ) {
      throw new ProtocolHttpError(403, 'PREFLIGHT_NOT_ALLOWED', 'Preflight not allowed');
    }
    cors['access-control-allow-methods'] = methods.join(', ');
    cors['access-control-allow-headers'] = headers.join(', ');
    cors['access-control-max-age'] = '600';
  }
  return cors;
}
