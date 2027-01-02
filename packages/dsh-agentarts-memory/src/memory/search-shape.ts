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

import type { MemoryIdentity } from '../shared/identity.js';
import { MemoryError } from './failure.js';
import { DEFAULT_RERANK } from './memory-config.js';

/** One normalized memory search hit. */
export interface MemoryHit {
  /** Cloud memory record id, empty when absent. */
  id: string;
  /** Source session ID supplied by the memory record. */
  sessionId?: string;
  /** Canonical UTC record time, when supplied by the service. */
  version?: string;
  /**
   * Record creation time in epoch milliseconds, when the wire carried a valid
   * `created_at`/`createdAt`. Presentation only — the canonical `version`
   * string remains the ordering identity.
   */
  createdAt?: number;
  /**
   * Record update time in epoch milliseconds, when the wire carried a valid
   * `updated_at`/`updatedAt`. Presentation only — the canonical `version`
   * string remains the ordering identity.
   */
  updatedAt?: number;
  /** The memory text. */
  content: string;
  /** Similarity score, 0 when absent. */
  score: number;
  /** Builtin strategy name, empty when absent. */
  strategyType: string;
}

/** AgentArts resource IDs, excluding dot-only segments that URL parsing would normalize. */
export function validSessionId(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(value)) return undefined;
  if (value === '.' || value === '..') return undefined;
  return value;
}

/** Options accepted by {@link buildSearchBody}. */
export interface SearchBodyOptions {
  /**
   * Semantic query, 1–2,000 characters on the wire. Omitted for condition-only
   * searches (the preference read): `undefined` and `''` never reach the body.
   */
  query?: string;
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
 * `only_actived` is fixed to `true` (RFC 0002): every caller — auto recall,
 * the search tool, the preference read — asks for active memories only, so a
 * preference the user has already corrected stops influencing answers. The
 * filter is never dropped to widen a rejected request.
 *
 * @param options - search parameters
 * @returns the request body
 */
export function buildSearchBody(options: SearchBodyOptions): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (options.query !== undefined && options.query !== '') body.query = options.query;
  if (options.strategyType !== undefined && options.strategyType !== '')
    body.strategy_type = options.strategyType;
  if (options.actorId !== undefined && options.actorId !== '') body.actor_id = options.actorId;
  if (options.assistantId !== undefined && options.assistantId !== '')
    body.assistant_id = options.assistantId;
  if (options.topK !== undefined) body.top_k = options.topK;
  if (options.minScore !== undefined) body.min_score = options.minScore;
  body.only_actived = true;
  // Operator-controlled via AGENTARTS_MEMORY_RERANK; the plugin default is off
  // (shared with the config resolver), and the field is always sent explicitly
  // so the backend's own default (on) never silently applies.
  body.rerank = options.rerank === undefined ? DEFAULT_RERANK : options.rerank;
  return body;
}

/** Keep sub-millisecond updates distinct and equivalent offsets comparable. */
function recordTime(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/i.exec(
    value,
  );
  if (!match) return;
  const seconds = Date.parse(match[1] + match[3]);
  if (!Number.isFinite(seconds)) return;
  const fraction = (match[2] ?? '').slice(0, 9).padEnd(9, '0');
  return new Date(seconds).toISOString().slice(0, 19) + '.' + fraction + 'Z';
}

/**
 * One canonical record time as epoch milliseconds, truncated below the
 * millisecond. Derived from the canonical string — never re-parsed from the
 * raw wire value — so the epoch always agrees with the version it accompanies;
 * the canonical string keeps the sub-millisecond digits that order records.
 *
 * @param canonical - output of {@link recordTime}
 */
function recordEpochMs(canonical: string | undefined): number | undefined {
  if (canonical === undefined) return;
  const ms = Math.floor(Date.parse(canonical));
  return Number.isFinite(ms) ? ms : undefined;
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

  // The version prefers the update time and falls back to the creation time,
  // exactly as before; the epoch fields each report only their own wire field.
  const updated = recordTime(record.updated_at ?? record.updatedAt);
  const created = recordTime(record.created_at ?? record.createdAt);
  const version = updated ?? created;
  const updatedAt = recordEpochMs(updated);
  const createdAt = recordEpochMs(created);
  const strategy =
    typeof record.strategy_type === 'string' ? record.strategy_type : record.strategyType;
  const sessionId = validSessionId(record.session_id);
  return {
    id: typeof record.id === 'string' ? record.id.trim() : '',
    ...(sessionId !== undefined && { sessionId }),
    ...(version && { version }),
    ...(updatedAt !== undefined && { updatedAt }),
    ...(createdAt !== undefined && { createdAt }),
    // Interior whitespace — including newlines — is preserved: RFC 0001 dedups
    // multi-line bodies by position, not by line prefix. Only the ends trim.
    content: content.trim(),
    score,
    strategyType: typeof strategy === 'string' ? strategy.replace(/\s+/g, ' ').trim() : '',
  };
}

export { normalizedContent } from '../shared/memory-content.js';

/** Only an actual empty array is a successful search with no hits. */
export function searchEntries(payload: unknown, limit?: number): Record<string, unknown>[] {
  const data = payload as { records?: unknown; results?: unknown } | null;
  const entries = data?.records ?? data?.results;
  if (!Array.isArray(entries)) throw searchProtocolError();
  const selected = limit === undefined ? entries : entries.slice(0, limit);
  for (const entry of selected) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw searchProtocolError();
  }
  return selected;
}

function searchProtocolError(): MemoryError {
  return new MemoryError('request', 'Memory search returned an unexpected response format');
}

export function normalizeSearchResponse(payload: unknown, identity?: MemoryIdentity): MemoryHit[] {
  return searchEntries(payload).map((entry) => {
    // The service may omit attribution, but must never contradict the requested owner.
    const record = (entry.record ?? entry) as Record<string, unknown>;
    if (identity) {
      const actor = record.actor_id ?? record.actorId;
      const assistant = record.assistant_id ?? record.assistantId;
      if ((actor !== undefined && actor !== identity.actorId) ||
          (identity.assistantId && assistant !== undefined && assistant !== identity.assistantId)) {
        throw searchProtocolError();
      }
    }
    const hit = normalizeHit(entry);
    if (!hit.content) throw searchProtocolError();
    return hit;
  });
}
