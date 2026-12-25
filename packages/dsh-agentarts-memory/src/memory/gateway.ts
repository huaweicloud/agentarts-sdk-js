/**
 * The memory-feature semantics layer over the shared AgentArts data-plane
 * client.
 *
 * One transport for both layers: every call goes through the same
 * `AgentArtsMemoryClient` the session journal uses (shared endpoint, space,
 * credentials and IAM signing). This module keeps only what is specific to
 * the memory features — the search request shape, the hit normalization, and
 * the failure contract: recall runs in front of the model with its own short
 * deadline and its failures become {@link GatewayError} so callers degrade
 * instead of throwing into the agent loop.
 *
 * @module dsh-agentarts-memory/memory/gateway
 */

import type { AgentArtsMemoryClient } from '../shared/agentarts-memory-client.js';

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

/**
 * The memory gateway. One instance per plugin activation.
 *
 * Thin by design: transport, authentication and IAM signing live in the
 * shared {@link AgentArtsMemoryClient}; this class contributes the recall
 * deadline, the single-attempt policy and the GatewayError failure contract.
 */
export class MemoryGateway {
  #client: AgentArtsMemoryClient;
  #config: GatewayConfig;

  /**
   * @param client - the shared data-plane client both layers use
   * @param config - resolved configuration (see `resolveConfig`)
   */
  constructor(client: AgentArtsMemoryClient, config: GatewayConfig) {
    this.#client = client;
    this.#config = config;
  }

  /**
   * Classify one transport failure into the GatewayError taxonomy. Recall
   * must degrade, never throw raw transport errors into the agent loop.
   */
  #failure(error: unknown, label: string): GatewayError {
    if (error instanceof GatewayError) return error;
    const name = (error as Error)?.name ?? '';
    if (name === 'TimeoutError') {
      return new GatewayError('timeout', `${label} exceeded its deadline`);
    }
    if (name === 'AbortError') {
      return new GatewayError('aborted', `${label} aborted`);
    }
    const message = error instanceof Error ? error.message : String(error);
    const status = (error as { status?: unknown })?.status;
    const code = (error as { code?: unknown })?.code;
    if (typeof status === 'number' && status === 0) {
      // The SDK reports a severed connection as statusCode 0 with no response.
      return new GatewayError('network', `${label} failed: ${message}`);
    }
    if (typeof status === 'number' && status >= 300) {
      const suffix = typeof code === 'string' && code !== '' ? `[${code}] ${message}` : message;
      return new GatewayError('http', `${label} failed: ${suffix}`);
    }
    return new GatewayError('network', `${label} failed: ${message}`);
  }

  /** Run one call with the caller's deadline attached to the signal. */
  async #call(label: string, timeoutMs: number, run: (signal: AbortSignal) => Promise<unknown>) {
    const timeout = AbortSignal.timeout(timeoutMs);
    try {
      return await run(timeout);
    } catch (error) {
      throw this.#failure(error, label);
    }
  }

  /**
   * Semantic search over the space.
   *
   * @param query - natural language query
   * @param options - search parameters
   */
  async search(query: string, options: SearchOptions = {}): Promise<MemoryHit[]> {
    if (String(this.#config.spaceId ?? '').trim() === '') {
      throw new GatewayError('unconfigured', 'space id is not set (AGENTARTS_MEMORY_SPACE_ID)');
    }
    const body = buildSearchBody({
      query,
      topK: options.topK ?? this.#config.recall.topK,
      minScore: options.minScore ?? this.#config.recall.minScore,
      strategyType: options.strategyType,
      actorId: options.actorId ?? this.#config.actorId,
      assistantId: this.#config.assistantId,
      rerank: this.#config.rerank,
    });
    // Recall must not hold a turn hostage; explicit tool searches keep the
    // operator timeout.
    const timeoutMs = options.timeoutMs ?? this.#config.recall.timeoutMs;
    const payload = await this.#call('memory search', timeoutMs, (signal) =>
      this.#client.searchMemories(body, options.signal !== undefined ? AbortSignal.any([options.signal, signal]) : signal),
    );
    return normalizeSearchResponse(payload);
  }

  /**
   * Delete one memory record.
   *
   * @param id - cloud memory record id
   */
  async remove(id: string): Promise<void> {
    if (String(this.#config.spaceId ?? '').trim() === '') {
      throw new GatewayError('unconfigured', 'space id is not set (AGENTARTS_MEMORY_SPACE_ID)');
    }
    try {
      await this.#client.deleteMemory(id);
    } catch (error) {
      throw this.#failure(error, 'memory delete');
    }
  }
}
