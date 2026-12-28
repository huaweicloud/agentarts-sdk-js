import { setTimeout as delay } from 'node:timers/promises';
import type { BasicCredentials } from '@huaweicloud/huaweicloud-sdk-core';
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

  constructor(endpoint: string, credentials: Credentials, signal: AbortSignal | undefined) {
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
 * A pinned search whose backend the live settings switched away from before
 * the request was dispatched. Not a transport fault: the memory layer maps it
 * to a non-transient (conflict) failure, so it never parks a cooldown scope
 * or logs as a network error. `name` is what `classifyFailure` reads.
 */
export class MemoryNamespaceSwitchError extends Error {
  constructor() {
    super('The memory backend was switched while this search was starting; it was not sent');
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
   * a reader is consulted for every request (and every retry), so edits to
   * the volatile settings fields (`endpoint`, `spaceId`) reach the next
   * request without a plugin restart. A reader that throws propagates the
   * error to that request only.
   */
  constructor(
    endpoint: URL | (() => URL),
    space: string | (() => string),
    credentialProvider: { getCredentials(signal?: AbortSignal): Promise<Credentials> },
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

  createSession(session: RequestBody): Promise<any> {
    if (session.id !== undefined && session.id !== '') pathSegment(session.id as string);
    return this.#request('POST', '/sessions', session);
  }

  getSession(id: string, signal?: AbortSignal): Promise<any> {
    return this.#request('GET', sessionPath(id), undefined, false, signal);
  }

  listSessions({ limit, offset, signal }: ListSessionsOptions = {}): Promise<ListPage<any>> {
    const query = new URLSearchParams();
    if (limit !== undefined) query.set('limit', String(limit));
    if (offset !== undefined) query.set('offset', String(offset));
    const path = query.size ? '/sessions?' + query : '/sessions';
    return this.#request('GET', path, undefined, false, signal);
  }

  deleteSession(id: string): Promise<void> {
    return this.#request('DELETE', sessionPath(id));
  }

  listMessages(
    id: string,
    { offset, limit, signal, recovery = false }: ListMessagesOptions,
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
    );
  }

  getMessage(id: string, messageId: string): Promise<any> {
    return this.#request('GET', messagesPath(id) + '/' + pathSegment(messageId));
  }

  appendMessages(id: string, body: RequestBody): Promise<any> {
    return this.#request('POST', messagesPath(id), body, true);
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
   *   never a network failure. Pinned to `null` the request reads the backend
   *   live, as before.
   */
  searchMemories(
    body: RequestBody,
    signal?: AbortSignal,
    target?: { endpoint: URL; space: string } | null,
  ): Promise<any> {
    return this.#request('POST', '/memories/search', body, false, signal, 1, target);
  }

  /**
   * The backend (endpoint + space) this instance would send to right now, as
   * the pin callers pass to {@link searchMemories}.
   */
  currentTarget(): { endpoint: URL; space: string } {
    return { endpoint: this.#endpointOf(), space: this.#spaceOf() };
  }

  /** Whether the live settings moved away from the pinned backend. */
  #namespaceSwitched(target: { endpoint: URL; space: string }): boolean {
    const current = this.currentTarget();
    return (
      current.endpoint.origin !== target.endpoint.origin || current.space !== target.space
    );
  }

  /**
   * The cooldown/cache namespace of one backend target, as consumed by the
   * memory features: endpoint origin + the space path.
   */
  static namespaceOf(target: { endpoint: URL; space: string }): string {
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
    target?: { endpoint: URL; space: string } | null,
  ): Promise<any> {
    const bytes = body === undefined ? undefined : JSON.stringify(body);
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
        return await this.#requestOnce(method, path, bytes, signal, target);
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
    path: string,
    bytes: string | undefined,
    signal: AbortSignal | undefined,
    target?: { endpoint: URL; space: string } | null,
  ): Promise<any> {
    // A pinned search holds its captured backend across the credential await:
    // if the live settings moved on before the request is even dispatched, the
    // old namespace must not receive the (possibly re-issued) credentials, and
    // the caller attributed its cooldown/cache entry to it — so the send is
    // refused with a dedicated non-transient error instead of being delivered.
    if (target && this.#namespaceSwitched(target)) throw new MemoryNamespaceSwitchError();
    // Read the live backend after the credentials resolve: an unpinned request
    // (the journal's writes and reads) keeps its historical behavior of writing
    // to whichever backend is current when the send happens, and a rotated
    // credential pair that arrives with a settings change is never split onto
    // a stale endpoint.
    const credentials = await this.#credentialProvider.getCredentials(signal);
    // A pinned search may have spent its whole caller deadline inside that
    // await — a credential provider is free to ignore the signal. Once the
    // budget is spent, the request must not enter the network path with
    // credentials that arrived after expiry; the fetch would refuse to start
    // anyway. Limited to pinned searches so the journal's paths (no target)
    // keep their behavior exactly.
    if (target) signal?.throwIfAborted();
    const endpoint = target ? target.endpoint : this.#endpointOf();
    const spacePath = target ? '/v1/core/spaces/' + pathSegment(target.space) : this.#spacePath;
    if (target && this.#namespaceSwitched(target)) throw new MemoryNamespaceSwitchError();
    const service = new AgentArtsMemoryService(endpoint.origin, credentials, signal);
    try {
      // Use the wire payload to preserve seq, skip_extract and native message parts.
      const result = await service._makeRequest(method, spacePath + path, { data: bytes });
      return service.response?.status === 204 ? undefined : result;
    } catch (error) {
      signal?.throwIfAborted();
      if (
        !(error instanceof MemoryAPIException) ||
        (error.statusCode !== 0 && error.statusCode < 300)
      )
        throw error;
      throw requestError(error, service.response?.headers.get('Retry-After') ?? null);
    }
  }
}
