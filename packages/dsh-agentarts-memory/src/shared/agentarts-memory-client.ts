import { setTimeout as delay } from 'node:timers/promises';
import type { BasicCredentials } from '@huaweicloud/huaweicloud-sdk-core';
// Desktop 0.4.0-rc.1 can reload the SDK's CommonJS modules while the ESM
// import of this base class is still pending. Evaluate it before the SDK
// entry points so ClientRequestException always has a defined superclass.
import '@huaweicloud/huaweicloud-sdk-core/exception/ServiceResponseException.js';
import { MemoryHttpService } from '@huaweicloud/agentarts-sdk/sdk/memory';
import {
  BaseHTTPClient,
  MemoryAPIException,
  SignMode,
} from '@huaweicloud/agentarts-sdk/sdk/service';

import type { Credentials } from './credential-provider.js';
import { SessionStoreError } from './session-store-error.js';

/** HTTP attempts one retriable request may take. */
const MAX_ATTEMPTS = 5;

/** Credentials narrowed to the IAM shape the V11 signer needs. */
interface IamCredentials extends Credentials {
  authType: 'IAM';
  ak: string;
  sk: string;
  securityToken: string;
}

/** A request body sent to the data plane as JSON. */
export type RequestBody = Record<string, unknown>;

/** A page of items returned by a list call. */
export interface ListPage<T> {
  items: T[];
  total: number;
  offset: number;
  [key: string]: unknown;
}

/** Options of {@link AgentArtsMemoryClient.listSessions}. */
export interface ListSessionsOptions {
  /** An interactive settings check should never retry. */
  singleAttempt?: boolean;
  limit?: number;
  offset?: number;
  signal?: AbortSignal;
}

/** Options of {@link AgentArtsMemoryClient.listMessages}. */
export interface ListMessagesOptions {
  offset: number;
  limit: number;
  signal?: AbortSignal;
  /** A recovery probe: a single HTTP attempt, independent of the retry budget. */
  recovery?: boolean;
}

export type MemoryTarget = { endpoint: URL; space: string };

/**
 * One live connection as captured at a moment: the backend target plus the
 * authentication selection. Creation and append flows pin every request of
 * one logical operation to the connection that was live when the operation
 * started, so a settings switch mid-flight cannot move any part of it —
 * writes, retries, recovery reads and failure cleanup included — to another
 * backend. A pinned request whose live connection has moved by dispatch is
 * refused with {@link MemoryNamespaceSwitchError} instead of being sent.
 */
export interface PinnedConnection {
  target: MemoryTarget;
  authentication: readonly string[];
}

/** Signs requests with V11-HMAC-SHA256 using fixed credentials. */
class MemoryRequestSigner extends BaseHTTPClient {
  constructor(region: string, credentials: IamCredentials) {
    super(undefined, true, SignMode.V11_HMAC_SHA256, region);
    // Supplying credentials here bypasses the SDK's default credential chain.
    this._credentials = credentials as unknown as BasicCredentials;
  }

  async sign(
    method: string,
    url: string,
    headers: Record<string, string>,
  ): Promise<Record<string, string>> {
    const signed = await this._signRequest(method, url, { headers });
    return (signed as { headers: Record<string, string> }).headers;
  }
}

/** The AgentArts memory HTTP service with journal cancellation wired in. */
class AgentArtsMemoryService extends MemoryHttpService {
  #signer?: MemoryRequestSigner;
  declare response?: Response;
  signal?: AbortSignal;

  constructor(
    endpoint: string,
    credentials: Credentials,
    signal: AbortSignal | undefined,
    private readonly checkDispatch: () => void,
  ) {
    super({ endpoint, endpointType: 'data', apiKey: credentials.apiKey });
    this.signal = signal;
    if (credentials.authType === 'IAM') {
      this.#signer = new MemoryRequestSigner(this.regionName, credentials as IamCredentials);
    }
  }

  // The SDK resolves by region and space. Use the configured data-plane origin.
  override _getBaseUrl(): string {
    return this._endpoint as string;
  }

  override _getHeaders(): Record<string, string> {
    return this.#signer ? { 'Content-Type': 'application/json' } : super._getHeaders();
  }

  protected override async _send(
    method: string,
    url: string,
    headers: Record<string, string>,
    body: string | null,
  ): Promise<Response> {
    if (this.#signer) {
      const { 'User-Agent': userAgent, ...requestHeaders } = headers;
      const signed = await this.#signer.sign(method, url, requestHeaders);
      headers = userAgent ? { ...signed, 'User-Agent': userAgent } : signed;
    }
    this.checkDispatch();
    // The client encodes query parameters in the path before signing. Keep
    // cancellation and redirect policy on fetch, independent of the host's
    // undici dispatcher API. The SDK handles the response and error mapping.
    const timeout = AbortSignal.timeout(Math.max(1, Math.round(this.timeout * 1000)));
    this.response = await fetch(url, {
      method,
      headers,
      body,
      signal: this.signal ? AbortSignal.any([this.signal, timeout]) : timeout,
      redirect: 'manual',
    });
    return this.response;
  }
}

/**
 * The live connection changed before a pinned request could be dispatched.
 * The memory layer treats this as a conflict, independent of backend health.
 */
export class MemoryNamespaceSwitchError extends SessionStoreError {
  constructor() {
    super('request_failed', 'The memory connection changed before the request could be sent', {
      code: 'MEMORY_CONNECTION_CHANGED',
    });
    this.name = 'MemoryNamespaceSwitchError';
  }
}

function requestError(error: MemoryAPIException, retryAfter: string | null): SessionStoreError {
  const { statusCode: status, errorCode: code, errorMsg } = error;
  let kind: SessionStoreError['kind'] = 'request_failed';
  if (code === 'AgentArts.01020101') kind = 'already_exists';
  else if (status === 404) kind = 'not_found';
  else if (status === 409) kind = 'conflict';
  else if (status === 400 && /Message id already exists/i.test(errorMsg))
    kind = 'duplicate_message';
  // A severed or timed-out request (the SDK reports statusCode 0 with no
  // response) may or may not have committed; the queue treats it like the
  // transient HTTP statuses and reconciles by looking the message back up.
  else if (status === 0 || [408, 429, 500, 502, 503, 504].includes(status)) kind = 'unavailable';
  const failure = new SessionStoreError(kind, errorMsg || 'HTTP ' + status, {
    code,
    status,
    retryAfter,
  });
  if (retryAfter !== null && retryAfter !== undefined) {
    const seconds = Number(retryAfter);
    const until = Number.isFinite(seconds) ? Date.now() + seconds * 1000 : Date.parse(retryAfter);
    if (Number.isFinite(until))
      (failure as SessionStoreError & { retryAt?: number }).retryAt = until;
  }
  return failure;
}

// Each retry waits between one and two times its exponential base.
function jitteredBackoff(attempt: number): number {
  const base = 0.25 * 2 ** attempt;
  return base + Math.random() * base;
}

function pathSegment(id: string): string {
  // Fetch normalizes dot segments even when the dots are percent-encoded.
  if (typeof id !== 'string' || !id || id === '.' || id === '..') {
    throw new TypeError('Invalid AgentArts resource ID');
  }
  return encodeURIComponent(id);
}

const sessionPath = (id: string): string => '/sessions/' + pathSegment(id);
const messagesPath = (id: string): string => sessionPath(id) + '/messages';

/** Validate and normalize a data-plane endpoint into an HTTPS (or local HTTP) origin. */
export function resolveMemoryEndpoint(value: string | undefined): URL {
  if (!value)
    throw new Error('Set AGENTARTS_MEMORY_DATA_ENDPOINT for the AgentArts memory endpoint');
  const url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(value) ? value : `https://${value}`);
  const local =
    url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (!local && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error('AgentArts memory endpoint must be an HTTPS origin');
  }
  return url;
}

/** The AgentArts memory data-plane client used by the session journal. */
export class AgentArtsMemoryClient {
  #endpointOf: () => URL;
  #spaceOf: () => string;
  #credentialProvider: { getCredentials(signal?: AbortSignal): Promise<Credentials> };

  /**
   * The endpoint and Space are accepted as fixed values or as live readers:
   * each request holds one target across credential resolution and retries.
   * The authentication reader snapshots the selected credential source so an
   * edit cannot mix a pending request with credentials from another setup.
   */
  constructor(
    endpoint: URL | (() => URL),
    space: string | (() => string),
    credentialProvider: { getCredentials(signal?: AbortSignal): Promise<Credentials> },
    private readonly authenticationSelection: () => readonly string[] = () => [],
  ) {
    this.#endpointOf = typeof endpoint === 'function' ? endpoint : () => endpoint;
    this.#spaceOf = typeof space === 'function' ? space : () => space;
    this.#credentialProvider = credentialProvider;
  }

  // Consumers can scope durable bootstrap records without reading credentials.
  get storageNamespace(): string {
    return this.#origin + this.#spacePath;
  }

  get #origin(): string {
    return this.#endpointOf().origin;
  }

  get #spacePath(): string {
    return '/v1/core/spaces/' + pathSegment(this.#spaceOf());
  }

  createSession(session: RequestBody, connection?: PinnedConnection): Promise<any> {
    if (session.id !== undefined && session.id !== '') pathSegment(session.id as string);
    return this.#request('POST', '/sessions', session, false, undefined, undefined, connection);
  }

  getSession(id: string, signal?: AbortSignal, connection?: PinnedConnection): Promise<any> {
    return this.#request(
      'GET',
      sessionPath(id),
      undefined,
      false,
      signal,
      undefined,
      connection,
    );
  }

  listSessions({ limit, offset, signal, singleAttempt }: ListSessionsOptions = {}): Promise<ListPage<any>> {
    const query = new URLSearchParams();
    if (limit !== undefined) query.set('limit', String(limit));
    if (offset !== undefined) query.set('offset', String(offset));
    const path = query.size ? '/sessions?' + query : '/sessions';
    return this.#request('GET', path, undefined, false, signal, singleAttempt ? 1 : undefined);
  }

  deleteSession(id: string, connection?: PinnedConnection): Promise<void> {
    return this.#request('DELETE', sessionPath(id), undefined, false, undefined, undefined, connection);
  }

  listMessages(
    id: string,
    { offset, limit, signal, recovery = false }: ListMessagesOptions,
    connection?: PinnedConnection,
  ): Promise<ListPage<any>> {
    const query = new URLSearchParams({
      sort_by: 'seq',
      order: 'asc',
      offset: String(offset),
      limit: String(limit),
    });
    return this.#request(
      'GET',
      messagesPath(id) + '?' + query,
      undefined,
      false,
      signal,
      recovery ? 1 : MAX_ATTEMPTS,
      connection,
    );
  }

  getMessage(id: string, messageId: string, connection?: PinnedConnection): Promise<any> {
    return this.#request(
      'GET',
      messagesPath(id) + '/' + pathSegment(messageId),
      undefined,
      false,
      undefined,
      undefined,
      connection,
    );
  }

  appendMessages(
    id: string,
    body: RequestBody,
    checkIdentity?: () => void,
    connection?: PinnedConnection,
  ): Promise<any> {
    return this.#request(
      'POST',
      messagesPath(id),
      body,
      true,
      undefined,
      MAX_ATTEMPTS,
      connection,
      checkIdentity,
    );
  }

  /**
   * Semantic memory search over the space (data plane, single attempt).
   *
   * The memory features call this with their own deadline and degrade on
   * failure, so no retry budget is spent here — unlike the journal's writes.
   *
   * @param body - search request body (`MemorySearchFilter` shape)
   * @param signal - cancellation carrying the caller's deadline
   * @param target - optionally pin this request to one backend (endpoint +
   *   space) captured when the caller captured its cooldown/cache namespace.
   *   A live settings switch mid-flight would otherwise send the request to
   *   whichever backend the credential await resolves under, while the
   *   caller attributes the outcome to the old one. If the live backend moved
   *   before this request is dispatched, the send is refused with
   *   {@link MemoryNamespaceSwitchError} — a dedicated non-transient error,
   *   never a network failure. Without a pin, the request captures its own.
   */
  searchMemories(
    body: RequestBody,
    signal?: AbortSignal,
    target?: MemoryTarget | null,
  ): Promise<any> {
    return this.#request('POST', '/memories/search', body, false, signal, 1, { target });
  }

  /**
   * The backend (endpoint + space) this instance would send to right now, as
   * the pin callers pass to {@link searchMemories}.
   */
  currentTarget(): MemoryTarget {
    return { endpoint: this.#endpointOf(), space: this.#spaceOf() };
  }

  /**
   * The whole live connection — backend target plus authentication
   * selection — as the pin callers pass to the session operations. Capture
   * it once where a logical operation starts and pass it to every request
   * of that operation, cleanup included.
   */
  captureConnection(): PinnedConnection {
    return { target: this.currentTarget(), authentication: this.authenticationSelection() };
  }

  /**
   * The cooldown/cache namespace of one backend target, as consumed by the
   * memory features: endpoint origin + the space path.
   */
  static namespaceOf(target: MemoryTarget): string {
    return target.endpoint.origin + '/v1/core/spaces/' + pathSegment(target.space);
  }

  /**
   * Delete one memory record (data plane, single attempt, never retried).
   *
   * @param memoryId - cloud memory record id
   */
  deleteMemory(memoryId: string): Promise<void> {
    return this.#request('DELETE', '/memories/' + pathSegment(memoryId));
  }

  async #request(
    method: string,
    path: string,
    body?: RequestBody,
    retry = false,
    signal?: AbortSignal,
    maxAttempts: number = MAX_ATTEMPTS,
    pin?: { target?: MemoryTarget | null; authentication?: readonly string[] | null },
    checkIdentity?: () => void,
  ): Promise<any> {
    const bytes = body === undefined ? undefined : JSON.stringify(body);
    const pinnedTarget = pin?.target ?? this.currentTarget();
    const origin = pinnedTarget.endpoint.origin;
    const namespace = AgentArtsMemoryClient.namespaceOf(pinnedTarget);
    const requestPath = namespace.slice(origin.length) + path;
    const authentication = pin?.authentication ?? this.authenticationSelection();
    const checkDispatch = () => {
      signal?.throwIfAborted();
      let currentNamespace: string | undefined;
      try {
        currentNamespace = this.storageNamespace;
      } catch {
        // The new settings may be incomplete or invalid.
      }
      const currentAuth = this.authenticationSelection();
      if (
        namespace !== currentNamespace ||
        authentication.length !== currentAuth.length ||
        authentication.some((value, index) => value !== currentAuth[index])
      ) {
        throw new MemoryNamespaceSwitchError();
      }
      checkIdentity?.();
    };
    // Retry only what repeating cannot corrupt: idempotent reads, and message
    // posts that carry an idempotency key. Creation and deletes are never
    // replayed — an ambiguous outcome there must stay ambiguous.
    const safe =
      method === 'GET' ||
      (retry &&
        typeof body?.idempotency_key === 'string' &&
        (body.idempotency_key as string).trim().length > 0);
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      try {
        return await this.#requestOnce(method, origin, requestPath, bytes, signal, checkDispatch);
      } catch (error) {
        if (
          !(error instanceof SessionStoreError) ||
          error.kind !== 'unavailable' ||
          !safe ||
          attempt + 1 >= maxAttempts ||
          signal?.aborted
        ) {
          throw error;
        }
        // Honor Retry-After in seconds or as a date; a demand past 30s ends the
        // round so the queue's later flush can retry instead of blocking here.
        const retryAt = (error as SessionStoreError & { retryAt?: number }).retryAt;
        const seconds = Math.max(jitteredBackoff(attempt), ((retryAt ?? 0) - Date.now()) / 1000);
        if (seconds > 30) throw error;
        try {
          await delay(seconds * 1000, undefined, { signal });
        } catch (cause) {
          signal?.throwIfAborted();
          throw cause;
        }
      }
    }
  }

  async #requestOnce(
    method: string,
    origin: string,
    path: string,
    bytes: string | undefined,
    signal: AbortSignal | undefined,
    checkDispatch: () => void,
  ): Promise<any> {
    checkDispatch();
    const credentials = await this.#credentialProvider.getCredentials(signal);
    checkDispatch();
    const service = new AgentArtsMemoryService(origin, credentials, signal, checkDispatch);
    try {
      // Use the wire payload to preserve seq, skip_extract and native message parts.
      const result = await service._makeRequest(method, path, { data: bytes });
      return service.response?.status === 204 ? undefined : result;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof MemoryAPIException && error.cause instanceof SessionStoreError)
        throw error.cause;
      if (
        !(error instanceof MemoryAPIException) ||
        (error.statusCode !== 0 && error.statusCode < 300)
      )
        throw error;
      throw requestError(error, service.response?.headers.get('Retry-After') ?? null);
    }
  }
}
