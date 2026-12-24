/**
 * The AgentArts Memory data-plane client for the memory features.
 *
 * This is a self-contained fetch client, restricted to the calls the memory
 * features make. It is deliberately kept separate from the session persistence
 * client (`shared/agentarts-memory-client.ts`, which wraps the AgentArts SDK):
 * recall runs in front of the model with its own short deadline and its own
 * error taxonomy, and its failure paths degrade instead of retrying. The wire
 * format is transcribed from the SDK sources, not guessed:
 *
 * | call | request |
 * | --- | --- |
 * | search | `POST /v1/core/spaces/{space_id}/memories/search` |
 * | remove | `DELETE /v1/core/spaces/{space_id}/memories/{memory_id}` |
 * | session | `POST /v1/core/spaces/{space_id}/sessions` |
 * | session read | `GET /v1/core/spaces/{space_id}/sessions/{session_id}` |
 * | messages | `POST /v1/core/spaces/{space_id}/sessions/{session_id}/messages` |
 *
 * Auth is `Authorization: Bearer <api key>`; the data plane does no request
 * signing. Failures become {@link GatewayError} so callers can degrade instead
 * of throwing into the agent loop.
 *
 * @module dsh-agentarts-memory/memory/gateway
 */

import { createHash } from 'node:crypto';

import { cloudSessionId, CLOUD_SESSION_ID_MAX_LENGTH } from './memory-config.js';

/** One normalized memory search hit. */
export interface MemoryHit {
  /** Cloud memory record id, empty when absent. */
  id: string;
  /** The memory text. */
  content: string;
  /** Similarity score, 0 when absent. */
  score: number;
  /** Builtin strategy name, empty when absent. */
  strategyType: string;
}

/** Stable error codes of {@link GatewayError}. */
export type GatewayErrorCode =
  'unconfigured' | 'timeout' | 'aborted' | 'http' | 'network' | 'conflict';

/** Options of a single gateway request. */
interface RequestOptions {
  body?: unknown;
  signal?: AbortSignal;
  label: string;
  timeoutMs?: number;
}

/** Options of {@link MemoryGateway.search}. */
export interface SearchOptions {
  topK?: number;
  minScore?: number;
  strategyType?: string;
  actorId?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Options of {@link MemoryGateway.pushMessages}. */
export interface PushMessagesOptions {
  idempotencyKey?: string;
  actorId?: string;
}

/** A plain dialogue turn pushed for platform-side extraction. */
export interface PushMessage {
  role: string;
  content: string;
}

/**
 * Add a request-scoped actor namespace on top of the memory features' cloud
 * Session namespace. Writes without an override keep the standard prefixed id.
 *
 * @param spaceId - memory space id
 * @param sessionId - plugin-namespaced cloud session id
 * @param actorId - request-scoped actor id
 * @returns stable 64-character cloud session id
 */
export function actorSessionId(spaceId: string, sessionId: string, actorId: string): string {
  return createHash('sha256')
    .update(JSON.stringify([spaceId, sessionId, actorId]))
    .digest('hex');
}

/** Failure of one gateway call. `code` is stable and safe to branch on. */
export class GatewayError extends Error {
  /** Stable error code: `unconfigured` | `timeout` | `aborted` | `http` | `network` | `conflict`. */
  code: GatewayErrorCode;

  constructor(code: GatewayErrorCode, message: string) {
    super(message);
    this.name = 'GatewayError';
    this.code = code;
  }
}

/**
 * `meta` key the AgentArts runtime session store stamps on the Sessions it
 * owns. A Session carrying it belongs to the session persistence layer, not to
 * the memory features.
 */
const RUNTIME_SESSION_META = 'harness';

/** `meta` key the memory features stamp on the Sessions they own. */
const MEMORY_SESSION_META = 'dsh_memory';

/** Codec identifier of the message rows the memory features write. */
const MEMORY_CODEC = 'dsh-memory/v1';

/**
 * Read the `meta` object of a cloud Session, whether the backend returns it as
 * an object or as a JSON string.
 *
 * @param session - cloud Session payload
 */
function sessionMeta(session: unknown): Record<string, unknown> | undefined {
  const meta =
    session !== null && typeof session === 'object'
      ? (session as { meta?: unknown }).meta
      : undefined;
  if (typeof meta === 'string') {
    try {
      const parsed = JSON.parse(meta);
      return parsed !== null && typeof parsed === 'object'
        ? (parsed as Record<string, unknown>)
        : undefined;
    } catch {
      return undefined;
    }
  }
  return meta !== null && typeof meta === 'object' ? (meta as Record<string, unknown>) : undefined;
}

/**
 * Resolve the data-plane base URL. An explicit `endpoint` wins over the
 * environment, which wins over the region default.
 *
 * @param config - resolved configuration
 * @param env - environment source
 * @returns base URL without a trailing slash
 */
export function resolveBaseUrl(
  config: { endpoint?: string; region: string },
  env: Record<string, string | undefined>,
): string {
  const raw =
    (typeof config.endpoint === 'string' ? config.endpoint.trim() : '') ||
    (typeof env.AGENTARTS_MEMORY_DATA_ENDPOINT === 'string'
      ? env.AGENTARTS_MEMORY_DATA_ENDPOINT.trim()
      : '') ||
    `memory.${config.region}.huaweicloud-agentarts.com`;

  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  return withScheme.replace(/\/+$/, '');
}

/** Options accepted by {@link buildSearchBody}. */
export interface SearchBodyOptions {
  query: string;
  topK?: number;
  minScore?: number;
  strategyType?: string;
  actorId?: string;
  assistantId?: string;
  rerank?: boolean;
}

/**
 * Build the search request body. Field names and the always-present
 * `only_actived` / `rerank` pair mirror the SDK's `MemorySearchFilter`.
 *
 * @param options - search parameters
 * @returns the request body
 */
export function buildSearchBody(options: SearchBodyOptions): Record<string, unknown> {
  const body: Record<string, unknown> = { query: options.query };
  if (options.strategyType !== undefined && options.strategyType !== '')
    body.strategy_type = options.strategyType;
  if (options.actorId !== undefined && options.actorId !== '') body.actor_id = options.actorId;
  if (options.assistantId !== undefined && options.assistantId !== '')
    body.assistant_id = options.assistantId;
  if (options.topK !== undefined) body.top_k = options.topK;
  if (options.minScore !== undefined) body.min_score = options.minScore;
  body.only_actived = false;
  // Operator-controlled via AGENTARTS_MEMORY_RERANK; the backend default is on.
  body.rerank = options.rerank === undefined ? true : options.rerank;
  return body;
}

/**
 * Pull our fields out of one search result, tolerating both wire shapes the
 * backend has been seen to use (`{record, score}` and a flat record).
 *
 * @param raw - one entry of the search response
 */
export function normalizeHit(raw: unknown): MemoryHit {
  const holder = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const record =
    holder.record !== null && typeof holder.record === 'object'
      ? (holder.record as Record<string, unknown>)
      : holder;
  const score =
    typeof holder.score === 'number' && Number.isFinite(holder.score) ? holder.score : 0;

  const recordText = (record as { content?: unknown; text?: unknown }).content;
  const holderText = (holder as { content?: unknown }).content;
  const content =
    typeof recordText === 'string'
      ? recordText
      : typeof (record as { text?: unknown }).text === 'string'
        ? ((record as { text?: string }).text as string)
        : typeof holderText === 'string'
          ? holderText
          : '';

  const recordId = (record as { id?: unknown }).id;
  const recordStrategy = (record as { strategy_type?: unknown; strategyType?: unknown })
    .strategy_type;
  const recordStrategyCamel = (record as { strategy_type?: unknown; strategyType?: unknown })
    .strategyType;
  return {
    id: typeof recordId === 'string' ? recordId : '',
    content: content.replace(/\s+/g, ' ').trim(),
    score,
    strategyType:
      typeof recordStrategy === 'string'
        ? recordStrategy
        : typeof recordStrategyCamel === 'string'
          ? recordStrategyCamel
          : '',
  };
}

/**
 * Normalise a search response envelope (`{records:[{record,score}]}` or
 * `{results:[…]}`) into hits, dropping entries with no text.
 *
 * @param payload - parsed response body
 */
export function normalizeSearchResponse(payload: unknown): MemoryHit[] {
  const data =
    payload !== null && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  let entries: unknown[] = [];
  if (Array.isArray(data.records)) {
    entries = data.records.map((record) =>
      record !== null && typeof record === 'object'
        ? {
            record: (record as Record<string, unknown>).record,
            score: (record as Record<string, unknown>).score,
          }
        : record,
    );
  } else if (Array.isArray(data.results)) {
    entries = data.results;
  }
  return entries.map(normalizeHit).filter((hit) => hit.content !== '');
}

/** Gateway configuration surface consumed by {@link MemoryGateway}. */
export interface GatewayConfig {
  spaceId: string;
  apiKeyEnv: string;
  region: string;
  endpoint: string;
  actorId: string;
  assistantId: string;
  sessionIdPrefix: string;
  timeoutMs: number;
  rerank: boolean;
  recall: { timeoutMs: number; topK: number; minScore: number };
}

/** The memory gateway. One instance per plugin activation. */
export class MemoryGateway {
  #config: GatewayConfig;
  #env: Record<string, string | undefined>;

  /**
   * @param config - resolved configuration (see `resolveConfig`)
   * @param env - environment source
   */
  constructor(config: GatewayConfig, env: Record<string, string | undefined>) {
    this.#config = config;
    this.#env = env;
  }

  /** The API key, read late so a shell change is picked up without a restart. */
  get apiKey(): string {
    return this.#env[this.#config.apiKeyEnv] ?? '';
  }

  /** Data-plane base URL for this gateway. */
  get baseUrl(): string {
    return resolveBaseUrl(this.#config, this.#env);
  }

  /**
   * One HTTP call, with the deadline and the caller's cancellation both wired
   * into `fetch` so an abandoned request is really aborted.
   *
   * @param method - HTTP method
   * @param path - path beginning with `/`
   * @param options - body, signal, label and timeout override
   * @returns parsed JSON body, `{}` for 204, or `{response}` for non-JSON
   */
  async request(method: string, path: string, options: RequestOptions): Promise<any> {
    if (this.apiKey === '') {
      throw new GatewayError(
        'unconfigured',
        `environment variable ${this.#config.apiKeyEnv} is empty`,
      );
    }

    const url = `${this.baseUrl}${path}`;
    const timeoutMs = options.timeoutMs ?? this.#config.timeoutMs;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal =
      options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
        },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal,
      });
    } catch (error) {
      if ((error as Error)?.name === 'TimeoutError') {
        throw new GatewayError('timeout', `${options.label} exceeded ${timeoutMs}ms`);
      }
      if ((error as Error)?.name === 'AbortError') {
        throw new GatewayError('aborted', `${options.label} aborted`);
      }
      throw new GatewayError(
        'network',
        `${options.label} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (response.status === 204) return {};

    if (!response.ok) {
      let code = 'UNKNOWN_ERROR';
      let message = `HTTP ${response.status}`;
      try {
        const payload = (await response.json()) as Record<string, unknown>;
        if (typeof payload?.error_code === 'string') code = payload.error_code;
        if (typeof payload?.error_msg === 'string') message = payload.error_msg;
      } catch {
        // A non-JSON error body keeps the HTTP status message.
      }
      throw new GatewayError('http', `${options.label} failed: [${code}] ${message}`);
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.startsWith('application/json')) {
      try {
        return await response.json();
      } catch (error) {
        throw new GatewayError(
          'network',
          `${options.label} returned unparseable JSON: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return { response: await response.text() };
  }

  /** The space path prefix every call uses. */
  #spacePath(): string {
    const spaceId = String(this.#config.spaceId ?? '').trim();
    if (spaceId === '')
      throw new GatewayError('unconfigured', 'space id is not set (AGENTARTS_MEMORY_SPACE_ID)');
    return `/v1/core/spaces/${encodeURIComponent(spaceId)}`;
  }

  /**
   * Semantic search over the space.
   *
   * @param query - natural language query
   * @param options - search parameters
   */
  async search(query: string, options: SearchOptions = {}): Promise<MemoryHit[]> {
    const body = buildSearchBody({
      query,
      topK: options.topK ?? this.#config.recall.topK,
      minScore: options.minScore ?? this.#config.recall.minScore,
      strategyType: options.strategyType,
      actorId: options.actorId ?? this.#config.actorId,
      assistantId: this.#config.assistantId,
      rerank: this.#config.rerank,
    });
    const payload = await this.request('POST', `${this.#spacePath()}/memories/search`, {
      body,
      signal: options.signal,
      label: 'memory search',
      // Recall must not hold a turn hostage; writes keep the longer default.
      timeoutMs: options.timeoutMs ?? this.#config.recall.timeoutMs,
    });
    return normalizeSearchResponse(payload);
  }

  /**
   * Delete one memory record.
   *
   * @param id - cloud memory record id
   */
  async remove(id: string): Promise<void> {
    await this.request(
      'DELETE',
      `${this.#spacePath()}/memories/${encodeURIComponent(String(id))}`,
      {
        label: 'memory delete',
      },
    );
  }

  /**
   * Push conversation messages so the platform extracts long-term memories.
   *
   * The cloud Session id starts with the memory features' namespace
   * (`<sessionIdPrefix><dsh session id>`), keeping it separate from the runtime
   * session store. A request-scoped actor adds a stable hash namespace on top,
   * so reused local ids can never append another actor's messages after a
   * conflict.
   *
   * @param sessionId - DSH session id; the cloud id is derived from it
   * @param messages - plain text turns
   * @param options - per-batch key and session actor
   * @returns number of messages accepted
   */
  async pushMessages(
    sessionId: string,
    messages: PushMessage[],
    options: PushMessagesOptions = {},
  ): Promise<number> {
    const dshId = String(sessionId ?? '').trim();
    if (dshId === '') throw new GatewayError('http', 'session id must not be empty');
    if (!Array.isArray(messages) || messages.length === 0) return 0;

    const space = this.#spacePath();
    const baseId = `${this.#config.sessionIdPrefix}${dshId}`;
    const actorId = options.actorId ?? this.#config.actorId;
    let cloudId: string;
    if (options.actorId === undefined && baseId.length <= CLOUD_SESSION_ID_MAX_LENGTH) {
      // Preserve the main branch's readable IDs whenever they fit. This path
      // also keeps the existing character validation for the complete id.
      cloudId = cloudSessionId(this.#config.sessionIdPrefix, dshId);
    } else {
      // Validate the operator-controlled prefix, then hash the unbounded local
      // id. The final 64-char id is valid regardless of the DSH id's length.
      cloudSessionId(this.#config.sessionIdPrefix, '');
      cloudId = actorSessionId(String(this.#config.spaceId ?? '').trim(), baseId, actorId);
    }

    await this.#ensureSession(space, cloudId, actorId);

    const batch = await this.request(
      'POST',
      `${space}/sessions/${encodeURIComponent(cloudId)}/messages`,
      {
        body: {
          // `parts`, not `content`: the SDK's TextMessage.toDict shape.
          messages: messages.map((message) => ({
            role: message.role === 'assistant' ? 'assistant' : 'user',
            parts: [{ type: 'text', text: message.content }],
            ...(actorId === '' ? {} : { actor_id: actorId }),
            ...(this.#config.assistantId === '' ? {} : { assistant_id: this.#config.assistantId }),
          })),
          is_force_extract: true,
          idempotency_key: options.idempotencyKey ?? cloudId,
        },
        label: 'memory message push',
      },
    );

    return Array.isArray((batch as { messages?: unknown })?.messages)
      ? (batch as { messages: unknown[] }).messages.length
      : messages.length;
  }

  /**
   * Make sure the cloud Session exists and belongs to the memory features.
   *
   * A Session that already exists is the normal case after the first write, so
   * the conflict is tolerated — but only after its owner was checked. The
   * runtime session store stamps `meta.harness` on the Sessions it owns;
   * appending to such a Session would interleave two message encodings in one
   * stream, so the write is refused with an explicit error instead of quietly
   * corrupting the other layer's log.
   *
   * @param space - the space path prefix
   * @param id - cloud Session id
   * @param actorId - actor override for a request-scoped Session
   * @returns the cloud Session payload
   */
  async #ensureSession(
    space: string,
    id: string,
    actorId: string = this.#config.actorId,
  ): Promise<unknown> {
    const body: Record<string, unknown> = {
      id,
      meta: { [MEMORY_SESSION_META]: { codec: MEMORY_CODEC } },
    };
    if (actorId !== '') body.actor_id = actorId;
    if (this.#config.assistantId !== '') body.assistant_id = this.#config.assistantId;

    try {
      const created = await this.request('POST', `${space}/sessions`, {
        body,
        label: 'memory session create',
      });
      this.#assertOwner(created, id);
      return created;
    } catch (error) {
      // A session that already exists is the normal case after the first
      // capture; only a genuine failure is worth reporting.
      const message = error instanceof Error ? error.message : String(error);
      if (
        (error as { code?: string })?.code !== 'http' ||
        !/exist|conflict|duplicate|409/i.test(message)
      )
        throw error;
    }

    // The Session already exists: read it back to find out who owns it.
    const session = await this.request('GET', `${space}/sessions/${encodeURIComponent(id)}`, {
      label: 'memory session read',
    });
    this.#assertOwner(session, id);
    return session;
  }

  /**
   * Refuse to write into a Session the runtime session store owns.
   *
   * @param session - cloud Session payload
   * @param id - cloud Session id
   */
  #assertOwner(session: unknown, id: string): void {
    const meta = sessionMeta(session);
    if (meta === undefined || meta[RUNTIME_SESSION_META] === undefined) return;
    throw new GatewayError(
      'conflict',
      `cloud session "${id}" belongs to the AgentArts runtime session store ` +
        '(session persistence); the memory features write to their own session namespace — ' +
        'set a different sessionIdPrefix',
    );
  }
}
