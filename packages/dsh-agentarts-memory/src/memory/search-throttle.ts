/**
 * The search cooldown (RFC: backend failure containment). A per-scope
 * (endpoint + space + actor/assistant) in-process cooldown window that the
 * automatic recall lanes and the explicit `huawei_memory_search` tool share.
 *
 * Goals:
 * - A 429 with a valid future `Retry-After` parks the scope until that
 *   deadline, however long the backend asks for; invalid, missing or past
 *   values fall back to a short default.
 * - A backend 5xx, a severed transport or a real transport timeout parks the
 *   scope for ~2s.
 * - Request errors (400/422), credential failures (401/403) and
 *   cancellations never park: once the operator fixes the configuration, the
 *   very next request may go out.
 * - While parked, callers skip the request immediately — no waiting, no
 *   queueing, no background timer retrying anything.
 * - Recovery: once a window expires, exactly one probe per scope is admitted;
 *   concurrent attempts in that scope skip until it settles. A successful
 *   probe frees the scope, a transient failure re-parks it, and a
 *   cancellation or request-level error frees it for the next attempt. In the
 *   never-parked state callers keep full concurrency (both recall lanes).
 * - A skip never extends an existing window, an older concurrent failure
 *   never shortens a longer `Retry-After` already on record, and the late
 *   completion of a superseded attempt never releases a newer probe or
 *   clears a longer concurrent window.
 * - The map of scopes is bounded: pruning prefers expired scopes without an
 *   in-flight probe; under extreme pressure the oldest half is dropped, which
 *   may release a still-valid window early (a later failure re-parks it).
 *
 * @module dsh-agentarts-memory/memory/search-throttle
 */

import type { MemoryErrorCode } from './failure.js';

/** Default cooldown for a 429 without a usable future `Retry-After`. */
const RATE_LIMIT_DEFAULT_MS = 5000;
/** Cooldown for backend 5xx / severed transport / transport timeout. */
const TRANSIENT_MS = 2000;
/** Upper bound on distinct parked scopes. */
const MAX_SCOPES = 500;

/** Failure categories that park a scope. */
function isTransient(code: MemoryErrorCode): boolean {
  return code === 'rate_limited' || code === 'server' || code === 'network' || code === 'timeout';
}

/** One scope's cooldown record. Park always replaces the record wholesale. */
interface ScopeRecord {
  /** Epoch-ms deadline until which the scope is parked. */
  until: number;
  /** The category that parked the scope, reused for skip reporting. */
  code: MemoryErrorCode;
  /** Arrival time, for size-bound eviction ordering. */
  parkedAt: number;
  /** The in-flight recovery probe, once the window has expired. */
  probe?: Probe;
}

/** Bookkeeping of one admitted search attempt. */
interface Probe {
  key: string;
  /** The record the attempt was admitted under; absent in the normal state. */
  record?: ScopeRecord;
  reported: boolean;
}

/** Outcome of one admitted search attempt, reported exactly once. */
export type SearchOutcome =
  | { kind: 'success' }
  | { kind: 'cancelled' }
  | { kind: 'failure'; code: MemoryErrorCode; retryAt?: number };

/** Result of trying to start one request in a scope. */
export type SearchAdmission =
  { ok: true; report(outcome: SearchOutcome): void } | { ok: false; code: MemoryErrorCode };

/** Collision-free scope key: namespace + identity as one JSON tuple. */
function scopeKey(namespace: string, identity: { actorId: string; assistantId?: string }): string {
  return JSON.stringify([namespace, identity.actorId, identity.assistantId ?? '']);
}

/**
 * The search cooldown shared by the auto-recall lanes and the explicit search
 * tool. One instance per plugin scope (wired alongside the recall cache); all
 * callers of the shared data-plane search go through the same object.
 */
export class SearchCooldown {
  #scopes = new Map<string, ScopeRecord>();
  #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /**
   * Try to start one request in this scope.
   *
   * - parked, or a recovery probe already in flight: not admitted, carrying
   *   the category that parked the scope for the skip message;
   * - window expired, no probe: admitted as the recovery probe;
   * - never parked: admitted with no bookkeeping at all.
   *
   * The caller must report the attempt's outcome through `report` when it
   * settles; a report of an attempt superseded by a newer park is ignored.
   *
   * @param namespace - backend namespace (endpoint + space) the search goes to
   * @param identity - acting actor/assistant the search runs as
   */
  acquire(namespace: string, identity: { actorId: string; assistantId?: string }): SearchAdmission {
    const key = scopeKey(namespace, identity);
    const now = this.#now();
    const record = this.#scopes.get(key);
    if (record !== undefined) {
      if (record.until > now) return { ok: false, code: record.code };
      if (record.probe !== undefined) return { ok: false, code: record.code };
      const probe: Probe = { key, record, reported: false };
      record.probe = probe;
      return { ok: true, report: (outcome) => this.#report(probe, outcome) };
    }
    const probe: Probe = { key, reported: false };
    return { ok: true, report: (outcome) => this.#report(probe, outcome) };
  }

  /** Apply one attempt's outcome; idempotent and supersede-safe. */
  #report(probe: Probe, outcome: SearchOutcome): void {
    if (probe.reported) return;
    probe.reported = true;
    const now = this.#now();
    if (outcome.kind === 'failure' && isTransient(outcome.code)) {
      this.#park(probe.key, outcome, now);
      return;
    }
    // Success, cancellation and request-level failures free a recovery
    // probe's scope — but only while its record is still current: a newer
    // park (a longer concurrent 429) replaced it and must survive. A
    // never-parked attempt owns no record and frees nothing.
    if (probe.record !== undefined && this.#scopes.get(probe.key) === probe.record) {
      this.#scopes.delete(probe.key);
    }
  }

  /** Park a scope after one transient failure; only a strictly later deadline replaces a standing window. */
  #park(key: string, failure: { code: MemoryErrorCode; retryAt?: number }, now: number): void {
    let until: number;
    if (failure.code === 'rate_limited') {
      until =
        failure.retryAt !== undefined && failure.retryAt > now
          ? failure.retryAt
          : now + RATE_LIMIT_DEFAULT_MS;
    } else {
      until = now + TRANSIENT_MS;
    }
    const existing = this.#scopes.get(key);
    if (existing !== undefined && existing.until >= until) return;
    this.#prune(now);
    this.#scopes.set(key, { until, code: failure.code, parkedAt: now });
  }

  /** Keep the map finite: expired probe-free scopes first, then the oldest half. */
  #prune(now: number): void {
    if (this.#scopes.size < MAX_SCOPES) return;
    for (const [key, record] of this.#scopes) {
      if (record.until <= now) this.#scopes.delete(key);
    }
    if (this.#scopes.size < MAX_SCOPES) return;
    const sorted = [...this.#scopes.entries()].sort((a, b) => a[1].parkedAt - b[1].parkedAt);
    for (const [key] of sorted.slice(0, sorted.length - Math.floor(MAX_SCOPES / 2))) {
      this.#scopes.delete(key);
    }
  }
}
