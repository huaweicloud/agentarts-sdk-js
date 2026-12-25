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
 *
 * Auth is `Authorization: Bearer <api key>`; the data plane does no request
 * signing. Failures become {@link GatewayError} so callers can degrade instead
 * of throwing into the agent loop.
 *
 * @module dsh-agentarts-memory/memory/gateway
 */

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
}
