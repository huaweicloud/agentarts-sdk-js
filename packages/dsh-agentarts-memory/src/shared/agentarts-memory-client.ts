import { addAbortListener } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type { BasicCredentials } from '@huaweicloud/huaweicloud-sdk-core';
import { MemoryHttpService } from '@huaweicloud/agentarts-sdk/sdk/memory';
import {
  BaseHTTPClient,
  MemoryAPIException,
  SignMode,
} from '@huaweicloud/agentarts-sdk/sdk/service';
import { getGlobalDispatcher } from 'undici';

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
    params: Record<string, unknown> | undefined,
  ): Promise<Record<string, string>> {
    const signed = await this._signRequest(method, url, { headers, params });
    return (signed as { headers: Record<string, string> }).headers;
  }
}

/** The AgentArts memory HTTP service with journal cancellation wired in. */
class AgentArtsMemoryService extends MemoryHttpService {
  #abortListener?: { [Symbol.dispose](): void };
  #signer?: MemoryRequestSigner;
  declare response?: Response;
  signal?: AbortSignal;

  constructor(endpoint: string, credentials: Credentials, signal: AbortSignal | undefined) {
    super({ endpoint, endpointType: 'data', apiKey: credentials.apiKey });
    this.signal = signal;
    if (credentials.authType === 'IAM') {
      this.#signer = new MemoryRequestSigner(this.regionName, credentials as IamCredentials);
    }
    // The SDK's `_getDispatcher` is private in TypeScript, so an overriding
    // class member would not compile. Install it as an own property instead:
    // JavaScript method dispatch finds own properties before the prototype
    // chain, so the base `_send` still picks up the wrapped dispatcher.
    Object.defineProperty(this, '_getDispatcher', {
      value: () => this.#dispatcher(),
    });
  }

  // The SDK resolves by region and space. Use the configured data-plane origin.
  override _getBaseUrl(): string {
    return this._endpoint as string;
  }

  override _getHeaders(): Record<string, string> {
    return this.#signer ? { 'Content-Type': 'application/json' } : super._getHeaders();
  }

  // The SDK owns the request. Apply journal cancellation and prevent redirects
  // on its dispatcher so request bodies stay on the configured origin.
  //
  // `getGlobalDispatcher()` may return the host Node's built-in undici 6.x
  // Agent (Node 20/22 install it on the shared symbol before npm undici 7
  // runs). Composing an interceptor there hands it a handler with only the
  // undici 7 methods, which undici 6 rejects ("invalid onError method") —
  // every data-plane request would fail. Instead wrap the request inline with
  // a handler that implements BOTH interfaces and forwards to whichever the
  // caller's handler offers, so the shim works over undici 6 and 7 alike
  // (including a `MockAgent` installed as the global dispatcher in tests).
  #dispatcher(): any {
    const signal = this.signal;
    const wire = (handler: any): any => {
      const arm = (abort: (reason?: unknown) => void) => {
        if (signal?.aborted) {
          abort(signal.reason);
          return;
        }
        if (!signal) return;
        this.disposeAbortListener();
        this.#abortListener = addAbortListener(signal, () => abort(signal.reason));
      };
      return {
        // undici 7 handler interface: controllers carry abort/pause/resume.
        onRequestStart(controller: any, context: any) {
          if (typeof handler.onRequestStart === 'function')
            handler.onRequestStart(controller, context);
          else handler.onConnect?.((reason: unknown) => controller.abort(reason), context);
          arm((reason: unknown) => controller.abort(reason));
        },
        onResponseStart(controller: any, status: number, headers: any, statusMessage: string) {
          if (status >= 300 && status < 400) delete headers.location;
          if (typeof handler.onResponseStart === 'function')
            return handler.onResponseStart(controller, status, headers, statusMessage);
          // Adapt to the undici 6 callbacks: rebuild the raw header array.
          const raw: unknown[] = [];
          for (const [key, value] of Object.entries(headers))
            raw.push(Buffer.from(key, 'latin1'), value);
          const paused =
            handler.onHeaders?.(status, raw, () => controller.resume(), statusMessage) === false;
          if (paused) controller.pause();
          return !paused;
        },
        onResponseData(controller: any, data: unknown) {
          if (typeof handler.onResponseData === 'function')
            return handler.onResponseData(controller, data);
          const paused = handler.onData?.(data) === false;
          if (paused) controller.pause();
          return !paused;
        },
        onResponseEnd(controller: any, trailers: unknown) {
          if (typeof handler.onResponseEnd === 'function')
            return handler.onResponseEnd(controller, trailers);
          handler.onComplete?.(trailers);
        },
        onResponseError(controller: any, error: unknown) {
          if (typeof handler.onResponseError === 'function')
            return handler.onResponseError(controller, error);
          if (typeof handler.onError !== 'function') throw error;
          handler.onError(error);
        },
        // undici 6 handler interface: an abort function plus raw header
        // arrays; the 7 methods above are simply never called on that path.
        onConnect(abort: (reason?: unknown) => void, context: any) {
          if (typeof handler.onConnect === 'function') handler.onConnect(abort, context);
          else
            handler.onRequestStart?.(
              {
                abort,
                pause() {},
                resume() {},
              },
              context,
            );
          arm(abort);
        },
        onHeaders(
          status: number,
          rawHeaders: unknown[],
          resume: () => void,
          statusMessage: string,
        ) {
          if (status >= 300 && status < 400) dropLocation(rawHeaders);
          if (typeof handler.onHeaders === 'function')
            return handler.onHeaders(status, rawHeaders, resume, statusMessage);
          const headers: Record<string, unknown> = {};
          for (let at = 0; at + 1 < rawHeaders.length; at += 2)
            headers[String(rawHeaders[at])] = rawHeaders[at + 1];
          return handler.onResponseStart?.(
            { abort() {}, pause() {}, resume: resume },
            status,
            headers,
            statusMessage,
          );
        },
        onData(data: unknown) {
          if (typeof handler.onData === 'function') return handler.onData(data);
          handler.onResponseData?.({ abort() {}, pause() {}, resume() {} }, data);
          return true;
        },
        onComplete(trailers: unknown) {
          if (typeof handler.onComplete === 'function') return handler.onComplete(trailers);
          handler.onResponseEnd?.({ abort() {}, pause() {}, resume() {} }, trailers);
        },
        onError(error: unknown) {
          if (typeof handler.onError === 'function') return handler.onError(error);
          if (typeof handler.onResponseError !== 'function') throw error;
          handler.onResponseError({ abort() {}, pause() {}, resume() {} }, error);
        },
      };
    };
    const global = getGlobalDispatcher();
    return {
      // `fetch` probes `isMockActive` to decide whether to unwrap the request
      // body for a mocking dispatcher (undici's MockAgent); forward the probe
      // so a mock installed as the global dispatcher keeps seeing raw bodies.
      get isMockActive(): any {
        return (global as { isMockActive?: any }).isMockActive;
      },
      dispatch: (options: any, handler: any) => global.dispatch(options, wire(handler)),
    };
  }

  disposeAbortListener(): void {
    this.#abortListener?.[Symbol.dispose]();
    this.#abortListener = undefined;
  }

  protected override async _send(
    method: string,
    url: string,
    headers: Record<string, string>,
    body: string | null,
    params: Record<string, unknown> | null,
  ): Promise<Response> {
    if (this.#signer) {
      const { 'User-Agent': userAgent, ...requestHeaders } = headers;
      const signed = await this.#signer.sign(method, url, requestHeaders, params ?? undefined);
      headers = userAgent ? { ...signed, 'User-Agent': userAgent } : signed;
    }
    this.response = await super._send(method, url, headers, body, params);
    return this.response;
  }
}

/** Splice every `location` entry out of a raw `[key, value, …]` header array, in place. */
function dropLocation(rawHeaders: unknown[]): void {
  for (let at = 0; at + 1 < rawHeaders.length; at += 2) {
    if (String(rawHeaders[at]).toLowerCase() === 'location') {
      rawHeaders.splice(at, 2);
      at -= 2;
    }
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
  #origin: string;
  #spacePath: string;
  #credentialProvider: { getCredentials(signal?: AbortSignal): Promise<Credentials> };

  constructor(
    endpoint: URL,
    space: string,
    credentialProvider: { getCredentials(signal?: AbortSignal): Promise<Credentials> },
  ) {
    this.#origin = endpoint.origin;
    this.#spacePath = '/v1/core/spaces/' + pathSegment(space);
    this.#credentialProvider = credentialProvider;
  }

  // Consumers can scope durable bootstrap records without reading credentials.
  get storageNamespace(): string {
    return this.#origin + this.#spacePath;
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
   */
  searchMemories(body: RequestBody, signal?: AbortSignal): Promise<any> {
    return this.#request('POST', '/memories/search', body, false, signal, 1);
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
        return await this.#requestOnce(method, path, bytes, signal);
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
  ): Promise<any> {
    const credentials = await this.#credentialProvider.getCredentials(signal);
    const service = new AgentArtsMemoryService(this.#origin, credentials, signal);
    try {
      // Use the wire payload to preserve seq, skip_extract and native message parts.
      const result = await service._makeRequest(method, this.#spacePath + path, { data: bytes });
      return service.response?.status === 204 ? undefined : result;
    } catch (error) {
      signal?.throwIfAborted();
      if (
        !(error instanceof MemoryAPIException) ||
        (error.statusCode !== 0 && error.statusCode < 300)
      )
        throw error;
      throw requestError(error, service.response?.headers.get('Retry-After') ?? null);
    } finally {
      service.disposeAbortListener();
    }
  }
}
