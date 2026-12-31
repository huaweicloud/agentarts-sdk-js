import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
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

type CredentialSource = { getCredentials(signal?: AbortSignal): Promise<Credentials> };

interface RequestOptions {
  body?: RequestBody;
  signal?: AbortSignal;
  singleAttempt?: boolean;
  retryAppend?: boolean;
  pin?: PinnedConnection | { target: MemoryTarget };
  checkIdentity?: () => void;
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

export function sameConnection(
  a: PinnedConnection | undefined,
  b: PinnedConnection | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.target.endpoint.origin === b.target.endpoint.origin &&
    a.target.space === b.target.space &&
    a.authentication.length === b.authentication.length &&
    a.authentication.every((value, index) => value === b.authentication[index])
  );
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

function requestError(
  error: MemoryAPIException,
  retryAfter: string | null,
  sessionCollectionPost: boolean,
): SessionStoreError {
  const { statusCode: status, errorCode: code, errorMsg } = error;
  let kind: SessionStoreError['kind'] = 'request_failed';
  if (code === 'AgentArts.01020101') kind = 'already_exists';
  // A create-route 404 describes a failed request to the collection.
  else if (status === 404 && !sessionCollectionPost) kind = 'not_found';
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
    if (Number.isFinite(until)) failure.retryAt = until;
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
  #generation = 0;
  // Credential references and IAM credentials can rotate without replacing
  // the provider. Keep the actual credentials off the connection object.
  #readCredentials = new WeakMap<PinnedConnection, Credentials>();

  get authenticationGeneration(): number {
    return this.#generation;
  }

  replaceCredentials(provider: CredentialSource): void {
    this.#credentialProvider = provider;
    this.#generation++;
  }

  #endpointOf: () => URL;
  #spaceOf: () => string;
  #credentialProvider: CredentialSource;

  /**
   * The endpoint and Space are accepted as fixed values or as live readers:
   * each request holds one target across credential resolution and retries.
   * The authentication reader snapshots the selected credential source so an
   * edit cannot mix a pending request with credentials from another setup.
   */
  constructor(
    endpoint: URL | (() => URL),
    space: string | (() => string),
    credentialProvider: CredentialSource,
    private readonly currentSelection?: () => readonly string[],
  ) {
    this.#endpointOf = typeof endpoint === 'function' ? endpoint : () => endpoint;
    this.#spaceOf = typeof space === 'function' ? space : () => space;
    this.#credentialProvider = credentialProvider;
  }

  get storageNamespace(): string {
    return AgentArtsMemoryClient.namespaceOf(this.currentTarget());
  }

  createSession(
    session: RequestBody,
    connection?: PinnedConnection,
    signal?: AbortSignal,
  ): Promise<any> {
    if (session.id !== undefined && session.id !== '') pathSegment(session.id as string);
    return this.#request('POST', '/sessions', { body: session, signal, pin: connection });
  }

  getSession(id: string, signal?: AbortSignal, connection?: PinnedConnection): Promise<any> {
    return this.#request('GET', sessionPath(id), { signal, pin: connection });
  }

  listSessions(
    { limit, offset, signal, singleAttempt }: ListSessionsOptions = {},
    connection?: PinnedConnection,
  ): Promise<ListPage<any>> {
    const query = new URLSearchParams();
    if (limit !== undefined) query.set('limit', String(limit));
    if (offset !== undefined) query.set('offset', String(offset));
    const path = query.size ? '/sessions?' + query : '/sessions';
    return this.#request('GET', path, { signal, singleAttempt, pin: connection });
  }

  deleteSession(id: string, connection?: PinnedConnection, signal?: AbortSignal): Promise<void> {
    return this.#request('DELETE', sessionPath(id), { signal, pin: connection });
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
    return this.#request('GET', messagesPath(id) + '?' + query, {
      signal,
      singleAttempt: recovery,
      pin: connection,
    });
  }

  getMessage(id: string, messageId: string, connection?: PinnedConnection): Promise<any> {
    return this.#request('GET', messagesPath(id) + '/' + pathSegment(messageId), {
      pin: connection,
    });
  }

  appendMessages(
    id: string,
    body: RequestBody,
    checkIdentity?: () => void,
    connection?: PinnedConnection,
    signal?: AbortSignal,
  ): Promise<any> {
    return this.#request('POST', messagesPath(id), {
      body,
      signal,
      retryAppend: true,
      pin: connection,
      checkIdentity,
    });
  }

  /** Recall and tool callers own the deadline. Search never retries. */
  searchMemories(
    body: RequestBody,
    signal?: AbortSignal,
    target?: MemoryTarget | PinnedConnection | null,
  ): Promise<any> {
    return this.#request('POST', '/memories/search', {
      body,
      signal,
      pin: target ? ('target' in target ? target : { target }) : undefined,
    });
  }

  /**
   * The backend (endpoint + space) this instance would send to right now, as
   * the pin callers pass to {@link searchMemories}.
   */
  currentTarget(): MemoryTarget {
    return { endpoint: this.#endpointOf(), space: this.#spaceOf() };
  }

  private authenticationSelection(): readonly string[] {
    return [String(this.#generation), ...(this.currentSelection?.() ?? [])];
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

  async captureReadConnection(signal: AbortSignal): Promise<PinnedConnection> {
    const connection = this.captureConnection();
    const credentials = await this.#credentialProvider.getCredentials(signal);
    signal.throwIfAborted();
    this.#assertConnection(connection);
    this.#readCredentials.set(connection, { ...credentials });
    return connection;
  }

  async confirmReadConnection(connection: PinnedConnection, signal: AbortSignal): Promise<void> {
    this.#assertConnection(connection);
    const credentials = await this.#credentialProvider.getCredentials(signal);
    signal.throwIfAborted();
    this.#assertConnection(connection);
    if (!isDeepStrictEqual(this.#readCredentials.get(connection), credentials))
      throw new MemoryNamespaceSwitchError();
  }

  #assertConnection(connection: PinnedConnection): void {
    let current: PinnedConnection;
    try {
      current = this.captureConnection();
    } catch {
      throw new MemoryNamespaceSwitchError();
    }
    if (!sameConnection(connection, current)) throw new MemoryNamespaceSwitchError();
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
    { body, signal, singleAttempt, retryAppend, pin, checkIdentity }: RequestOptions = {},
  ): Promise<any> {
    const connection = pin && 'authentication' in pin ? pin : undefined;
    const readCredentials = connection && this.#readCredentials.get(connection);
    const maxAttempts = singleAttempt || readCredentials ? 1 : MAX_ATTEMPTS;
    const bytes = body === undefined ? undefined : JSON.stringify(body);
    const pinnedTarget = pin?.target ?? this.currentTarget();
    const origin = pinnedTarget.endpoint.origin;
    const namespace = AgentArtsMemoryClient.namespaceOf(pinnedTarget);
    const requestPath = namespace.slice(origin.length) + path;
    const sessionCollectionPost = method === 'POST' && path === '/sessions';
    const authentication = connection?.authentication ?? this.authenticationSelection();
    const expected = { target: pinnedTarget, authentication };
    const checkDispatch = () => {
      signal?.throwIfAborted();
      this.#assertConnection(expected);
      checkIdentity?.();
    };
    // Retry only what repeating cannot corrupt: idempotent reads, and message
    // posts that carry an idempotency key. Creation and deletes are never
    // replayed — an ambiguous outcome there must stay ambiguous.
    const safe =
      method === 'GET' ||
      (retryAppend &&
        typeof body?.idempotency_key === 'string' &&
        (body.idempotency_key as string).trim().length > 0);
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      try {
        return await this.#requestOnce(
          method, origin, requestPath, bytes, signal, checkDispatch, readCredentials, sessionCollectionPost,
        );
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
        const retryAt = error.retryAt;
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
    readCredentials: Credentials | undefined,
    sessionCollectionPost: boolean,
  ): Promise<any> {
    checkDispatch();
    const credentials = await this.#credentialProvider.getCredentials(signal);
    checkDispatch();
    if (readCredentials && !isDeepStrictEqual(readCredentials, credentials))
      throw new MemoryNamespaceSwitchError();
    const service = new AgentArtsMemoryService(origin, credentials, signal, checkDispatch);
    try {
      // Use the wire payload to preserve seq, skip_extract and native message parts.
      const result = await service._makeRequest(method, path, { data: bytes });
      if (method === 'GET') checkDispatch();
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
      throw requestError(
        error,
        service.response?.headers.get('Retry-After') ?? null,
        sessionCollectionPost,
      );
    }
  }
}
