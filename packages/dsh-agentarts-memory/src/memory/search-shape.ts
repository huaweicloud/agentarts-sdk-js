/**
 * The memory-search wire shapes: request construction and response
 * normalization, as pure functions. No transport, no state — the calls live
 * with their callers (the search tool and the recall listener), who each own
 * their deadline policy explicitly.
 *
 * The wire format is transcribed from the SDK's `MemorySearchFilter`, not
 * guessed; the response normalization tolerates both envelope shapes the
 * backend has been seen to use.
 *
 * @module dsh-agentarts-memory/memory/search-shape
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
