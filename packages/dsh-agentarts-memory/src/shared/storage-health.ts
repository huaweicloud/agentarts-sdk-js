import { MemoryNamespaceSwitchError, type PinnedConnection } from './agentarts-memory-client.js';
import { SessionStoreError } from './session-store-error.js';

/**
 * Which storage operation a fault belongs to. Health is kept per kind, so a
 * successful listing never masks failed writes, and a failed listing does not
 * stop the user from creating sessions.
 */
export type StorageFaultKind = 'list' | 'create';

/** Fixed sanitized fault codes — the only values ever exposed to the client. */
export type StorageFaultCode = 'auth' | 'unavailable' | 'rate-limit';

/** Sanitized fault view of one storage scope, as the status route serves it. */
export interface StorageFaultReport {
  list?: StorageFaultCode;
  create?: StorageFaultCode;
}

/**
 * Classify one failure of a storage operation into a fixed sanitized code.
 *
 * Only definite upstream answers count: a `SessionStoreError` produced by an
 * HTTP response of the data plane. Local refusals — mid-operation connection
 * switches, validation errors, id conflicts, missing parents — and every
 * non-store error (cancellation, harness validation) classify to `undefined`
 * and never latch a fault. The raw upstream message is never inspected: the
 * codes carry their own safe user copy.
 *
 * The one kind-dependent rule: a `not_found` on the directory listing means
 * the configured Space or route does not exist (GET /sessions itself answered
 * 404), which the user sees as an empty library — it classifies as
 * `unavailable`. A `not_found` of one session, a fork parent, or anything on
 * the create side keeps its local-refusal meaning.
 *
 * @param error - the failure observed at the operation boundary
 * @param kind - the operation the failure belongs to
 * @returns the sanitized code, or `undefined` when the failure is not a
 *   definite upstream storage fault
 */
export function classifyStorageFault(
  error: unknown,
  kind: StorageFaultKind = 'create',
): StorageFaultCode | undefined {
  if (!(error instanceof SessionStoreError)) return undefined;
  if (error instanceof MemoryNamespaceSwitchError) return undefined;
  // The dispatch-time guard of a pinned request whose connection moved. The
  // real class is checked above; stores and tests raise the plain code twin.
  if (error.code === 'MEMORY_CONNECTION_CHANGED') return undefined;
  switch (error.kind) {
    // Local or non-actionable contract failures: not storage health.
    case 'conflict':
    case 'already_exists':
    case 'duplicate_message':
    case 'missing_fork_prefix':
    case 'queue_full':
      return undefined;
    // On the listing, the directory itself answered 404: the Space or route
    // does not exist — unavailable, not an empty library.
    case 'not_found':
      return kind === 'list' ? 'unavailable' : undefined;
  }
  if (error.status === 401 || error.status === 403) return 'auth';
  if (error.status === 429) return 'rate-limit';
  // 'unavailable' covers the transient HTTP statuses and severed requests;
  // 'request_failed' is any other upstream rejection (including generic
  // account/backend answers) — safe generic copy, no inference from the raw
  // message.
  if (error.kind === 'unavailable' || error.kind === 'request_failed') return 'unavailable';
  return undefined;
}

/**
 * The authentication generation of one pinned connection, for fault expiry.
 *
 * The pinned connection carries the credentials it was captured under; the
 * live client serializes its rotation generation as the first entry of
 * `authentication` (see agentarts-memory-client's `pin()`). This is the one
 * place that reads that encoding — if the connection type ever grows an
 * explicit generation field, replace this reader alone.
 * Test doubles without a numeric first entry count as generation 0.
 */
function generationOf(connection: PinnedConnection | undefined): number {
  const first = connection?.authentication?.[0];
  const value = typeof first === 'string' ? Number(first) : Number.NaN;
  return Number.isFinite(value) ? value : 0;
}

interface FaultEntry {
  code: StorageFaultCode;
  generation: number;
}

/**
 * Host-owned sanitized storage health, observed from actual operations.
 *
 * One fault slot per {@link StorageFaultKind}. Every operation takes a begin
 * token ({@link StorageHealth.begin}) before it starts and reports its
 * outcome with it; outcomes carrying a token older than the latest applied
 * outcome of that kind are discarded, so same-generation out-of-order
 * operations (a late failure landing after a newer success, or an older
 * success after a newer failure) cannot clobber a fresher state. A fault
 * latches only from a classified upstream failure and clears on a successful
 * equivalent operation. `report` additionally drops faults recorded under a
 * generation that is no longer live, so an effective authentication change
 * clears both kinds without any subscription.
 *
 * The instance stores nothing but the two fixed codes and their bookkeeping:
 * no session data, no raw error text, no credential details.
 */
export class StorageHealth {
  #faults: Partial<Record<StorageFaultKind, FaultEntry>> = {};
  #sequence: Record<StorageFaultKind, number> = { list: 0, create: 0 };
  #latest: Record<StorageFaultKind, number> = { list: 0, create: 0 };

  /**
   * Take the begin token of one operation. Call before the operation's first
   * await; the token orders outcomes of the same kind.
   */
  begin(kind: StorageFaultKind): number {
    return ++this.#sequence[kind];
  }

  /** Record an operation failure. An outcome older than the latest applied
   * outcome of the kind, or (for a latched fault) older than the fault's own
   * operation, is ignored. */
  observe(
    kind: StorageFaultKind,
    error: unknown,
    connection: PinnedConnection | undefined,
    token: number,
  ): void {
    const code = classifyStorageFault(error, kind);
    if (code === undefined) return;
    if (token < this.#latest[kind]) return;
    this.#faults[kind] = { code, generation: generationOf(connection) };
    this.#latest[kind] = token;
  }

  /** Clear one kind's fault on a successful equivalent operation, unless the
   * recorded fault belongs to a newer operation or a newer generation. */
  resolve(kind: StorageFaultKind, connection: PinnedConnection | undefined, token: number): void {
    if (token < this.#latest[kind]) return;
    const existing = this.#faults[kind];
    if (existing !== undefined && existing.generation > generationOf(connection)) return;
    delete this.#faults[kind];
    this.#latest[kind] = token;
  }

  /**
   * The sanitized report for the status route: one fixed code per kind, faults
   * of a superseded authentication generation omitted.
   *
   * @param generation - the live client's current authentication generation
   */
  report(generation: number): StorageFaultReport {
    const result: StorageFaultReport = {};
    for (const kind of ['list', 'create'] as const) {
      const fault = this.#faults[kind];
      if (fault !== undefined && fault.generation === generation) result[kind] = fault.code;
    }
    return result;
  }
}
