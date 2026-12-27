/**
 * The recall search cache (RFC 0002): one plugin instance, one TTL, entries
 * keyed by the full normalized search options plus the acting identity. Keys
 * preserve case and distinguish a missing query from an empty one; entries
 * never cross user boundaries. Invalidation beyond the TTL belongs to the
 * explicit-write proposal (RFC 0010, P1) and is intentionally absent — a
 * generation counter nothing bumps is dead code, not safety.
 *
 * @module dsh-agentarts-memory/memory/search-cache
 */

import type { SearchBodyOptions } from './search-shape.js';

/** One cached search result. */
interface CacheEntry {
  at: number;
  hits: unknown[];
}

/** Upper bound on distinct cached queries per instance. */
const MAX_ENTRIES = 200;

/** A TTL cache over normalized search options, scoped by identity. */
export class SearchCache {
  private readonly entries = new Map<string, CacheEntry>();

  constructor(private readonly ttlMs: number) {}

  /** The cache key of one identity + options pair (case preserved, absent ≠ empty). */
  static key(
    identity: { actorId: string; assistantId?: string },
    options: SearchBodyOptions,
  ): string {
    return JSON.stringify([
      identity.actorId,
      identity.assistantId ?? '',
      options.query === undefined ? null : options.query,
      options.topK ?? null,
      options.minScore ?? null,
      options.strategyType ?? null,
      options.rerank ?? null,
    ]);
  }

  /**
   * Read a fresh entry. `undefined` when absent or past the TTL; an expired
   * entry is dropped so it cannot be served twice.
   */
  get<T>(key: string): T[] | undefined {
    const cached = this.entries.get(key);
    if (cached === undefined) return undefined;
    if (Date.now() - cached.at >= this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    return cached.hits as T[];
  }

  /** Store one result; the oldest quarter is evicted past the size bound. */
  set(key: string, hits: unknown[]): void {
    if (this.ttlMs <= 0) return;
    this.entries.delete(key);
    if (this.entries.size >= MAX_ENTRIES) {
      const excess = Math.floor(MAX_ENTRIES / 4);
      for (const oldest of [...this.entries.keys()].slice(0, excess)) this.entries.delete(oldest);
    }
    this.entries.set(key, { at: Date.now(), hits });
  }
}
