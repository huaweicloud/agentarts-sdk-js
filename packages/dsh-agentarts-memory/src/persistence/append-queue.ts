import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import type { OriginVerdict } from '../memory/tool-origin.js';
import { sameConnection, type PinnedConnection } from '../shared/agentarts-memory-client.js';
import type { MemoryIdentity } from '../shared/identity.js';
import type { MessageRow, SessionIdentity } from '../shared/message-parts.js';
import { SessionStoreError } from '../shared/session-store-error.js';
import type { DecodedJournalEvent, SessionHead, SessionJournal } from './journal.js';
import type { DshEvent } from './message-codec.js';

/** Messages per page / per batch, the data-plane maximum. */
export const MESSAGE_LIMIT = 100;
/** Cap on records waiting in one session's append queue. */
const MAX_PENDING_RECORDS = 2048;
/** Cap on the JSON bytes waiting in one session's append queue. */
const MAX_PENDING_BYTES = 16 * 1024 * 1024;
/** Byte ceiling of one append batch (2 MiB minus headroom). */
export const MESSAGE_BATCH_BYTES = 2 * 1024 * 1024;

export class RotationBusyError extends Error {}

// One serial write line per Session. A single request is in flight at most;
// each batch is cut from whatever is queued when a send starts, so events that
// arrive in one tick or while a request is pending coalesce, and a large array
// is split at the 100-record and 2 MiB request limits.
export class AppendQueue {
  #journal: SessionJournal;
  #entries: QueueEntry[] = [];
  #pendingRecords = 0;
  #pendingBytes = 0;
  #overflow?: SessionStoreError;
  #unit?: BatchUnit;
  #driving = false;
  #scheduled = false;
  #timer?: ReturnType<typeof setTimeout>;
  #paused?: SessionStoreError;
  #waiters: Array<{ target: number; resolve: () => void; reject: (error: unknown) => void }> = [];
  #ordinal = 0;
  #confirmed = 0;
  #line: number;
  #failed = false;

  id: string;
  session: SessionHead;
  // All rows of this writer carry the same identity.
  identity?: SessionIdentity;
  // The target remains bound even when credentials rotate.
  connection?: PinnedConnection;
  failure?: unknown;
  closed = false;
  closing?: Promise<void>;
  next: number;

  constructor(
    journal: SessionJournal,
    id: string,
    session: SessionHead,
    identity?: SessionIdentity,
    connection?: PinnedConnection,
  ) {
    this.#journal = journal;
    this.id = id;
    this.session = session;
    this.identity = identity;
    this.connection = connection;
    this.next = session.next_seq;
    this.#line = session.next_seq;
    // Register the fixed identity for the search paths; close() releases it.
    if (identity?.actorId) journal.identities?.bindWriter(id, identity as MemoryIdentity);
  }

  append(
    records: DshEvent[],
    expected?: number,
    batchId: string = randomUUID(),
    signal?: AbortSignal,
    allowExtraction = true,
    originVerdicts?: readonly OriginVerdict[],
  ): Promise<{ events: DecodedJournalEvent[] }> {
    if (this.closed) throw new Error('Append queue closed');
    if (this.#failed || this.#overflow) return Promise.reject(this.failure ?? this.#overflow);
    // Fail before reserving queue capacity if the handle has changed targets.
    const connection = this.#journal.captureConnection(this.connection);
    if (records.length + this.#pendingRecords > MAX_PENDING_RECORDS) return this.#refuseOverflow();
    const json = JSON.stringify(records);
    const bytes = Buffer.byteLength(json);
    if (bytes + this.#pendingBytes > MAX_PENDING_BYTES) return this.#refuseOverflow();
    const captured = JSON.parse(json) as DshEvent[];
    this.#pendingRecords += captured.length;
    this.#pendingBytes += bytes;
    return this.#enqueue({
      records: captured,
      allowExtraction,
      originVerdicts,
      start: expected ?? this.#line,
      batchId,
      signal,
      total: captured.length,
      bytes,
      connection,
    });
  }

  #refuseOverflow(): Promise<{ events: DecodedJournalEvent[] }> {
    // Keep draining the accepted prefix. Reject all later writes so the
    // refused position cannot silently become a hole in the log.
    this.#overflow = new SessionStoreError(
      'queue_full',
      `Session ${this.id} append queue limit exceeded (${MAX_PENDING_RECORDS} records or ${MAX_PENDING_BYTES} bytes)`,
      { code: 'SESSION_APPEND_QUEUE_FULL' },
    );
    return Promise.reject(this.#overflow);
  }

  // One queue entry for a batch-split write: enqueuing the batches one at a time
  // would let flush() wait for a tail that does not contain the later batches yet,
  // so a partially written seed could be reported as durable. The entry inherits
  // the creation's pinned connection, keeping the whole initialization on one
  // backend including its failure cleanup.
  appendAll(
    batches: DshEvent[][],
    start: number,
    signal?: AbortSignal,
    connection: PinnedConnection | undefined = this.#journal.captureConnection(this.connection),
  ): Promise<{ events: DecodedJournalEvent[] }> {
    const captured = JSON.parse(JSON.stringify(batches)) as DshEvent[][];
    return this.#enqueue({
      records: undefined,
      batches: captured,
      start,
      batchId: undefined,
      signal,
      seed: true,
      total: captured.reduce((sum, batch) => sum + batch.length, 0),
      connection,
    });
  }

  #enqueue(spec: QueueSpec): Promise<{ events: DecodedJournalEvent[] }> {
    if (this.closed) throw new Error('Append queue closed');
    if (this.#failed) return Promise.reject(this.failure);
    const entry = {
      ...spec,
      taken: 0,
      confirmed: 0,
      started: false,
      receipt: undefined,
      ordinal: ++this.#ordinal,
    } as QueueEntry;
    entry.promise = new Promise((resolve, reject) => {
      entry.resolve = resolve;
      entry.reject = reject;
    });
    this.#line = Math.max(this.#line, entry.start + entry.total);
    this.#entries.push(entry);
    // Reserve synchronously so same-tick flush and close cover the async checks.
    // Per-row eligibility may only narrow between acceptance and encoding.
    // The identity binding gates the look-back: reading history the platform
    // may already refuse to attribute to this writer is a data leak, so the
    // origin lookup only starts once the binding is confirmed.
    const identities = this.#journal.identities;
    let extractEligible: boolean[] | undefined;
    try {
      extractEligible = spec.records?.map(
        (record) =>
          (spec.allowExtraction ?? false) && this.#journal.extractFor(record.payload?.type),
      );
      entry.extractEligible = extractEligible;
      if (spec.originVerdicts) entry.verdicts = [...spec.originVerdicts];
      if (identities?.mode === 'provider' && extractEligible?.some((allowed) => allowed)) {
        entry.identityCheck = identities
          .allowExtraction(this.id, this.identity)
          .then((allowed) => {
            entry.identityCheck = undefined;
            if (!allowed) {
              extractEligible!.fill(false);
              return;
            }
            this.#startOriginCheck(entry);
          });
      } else {
        this.#startOriginCheck(entry);
      }
    } catch (error) {
      // A synchronous eligibility failure (a broken live `extractEnabled`)
      // retires the line the same way its send would, instead of leaving a
      // pre-reserved, unreachable promise on the line.
      this.fail(error);
      return entry.promise;
    }
    // A paused line holds the append in order behind its unconfirmed batch and
    // sends nothing until an explicit flush, read or close drives it again.
    if (!this.#paused) this.#schedule();
    return entry.promise;
  }

  // One bounded look-back per entry. Unresolved origins stay ineligible; a
  // failed read answers conservatively (unknown) without failing the write.
  #startOriginCheck(entry: QueueEntry): void {
    if (!entry.verdicts) return;
    const extractEligible = entry.extractEligible;
    const indexes: number[] = [];
    const requests: Array<{ callId: string; turn?: unknown; step?: unknown }> = [];
    for (const [index, verdict] of entry.verdicts.entries()) {
      if (verdict !== 'unknown' || !extractEligible?.[index]) continue;
      const data = entry.records?.[index]?.payload?.data as
        { message?: { toolCallId?: unknown }; turn?: unknown; step?: unknown } | undefined;
      const callId = data?.message?.toolCallId;
      if (typeof callId === 'string' && callId !== '') {
        indexes.push(index);
        requests.push({ callId, turn: data?.turn, step: data?.step });
      }
    }
    if (!requests.length) return;
    // The look-back reads the committed tail this entry's own connection
    // pinned: a settings switch between acceptance and the lookup must
    // not consult a different backend's history of the same session ID.
    entry.originCheck = this.#journal
      .lookupToolCalls(this.id, requests, entry.connection, this.identity)
      .then((answers) => {
        for (const [i, index] of indexes.entries()) {
          entry.verdicts![index] = answers[i] ?? 'unknown';
        }
      })
      .catch(() => {})
      .finally(() => {
        entry.originCheck = undefined;
      });
  }

  // Flush, read and close bypass the idle batching window.
  #schedule(immediate = false): void {
    if (this.#driving || this.#failed) return;
    if (this.#timer !== undefined) {
      if (!immediate) return;
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    if (immediate || this.#journal.appendDebounceMs <= 0) {
      if (this.#scheduled) return;
      this.#scheduled = true;
      queueMicrotask(() => {
        this.#scheduled = false;
        this.#drive();
      });
      return;
    }
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#drive();
    }, this.#journal.appendDebounceMs);
  }

  #drive(): void {
    if (this.#failed || this.#driving || (this.#unit === undefined && !this.#entries.length))
      return;
    this.#paused = undefined;
    this.#driving = true;
    void this.#pump();
  }

  async #pump(): Promise<void> {
    try {
      for (;;) {
        if (this.#failed) return;
        const unit = this.#unit ?? this.#cut();
        if (!unit) {
          const head = this.#entries[0];
          const check = head?.identityCheck ?? head?.originCheck;
          if (!check) return;
          await check;
          continue;
        }
        this.#unit = unit;
        let receipt: { events: DecodedJournalEvent[] };
        try {
          receipt = await this.#journal.appendMessages(
            this.id,
            unit.records,
            unit.start,
            unit.key,
            unit.encoded,
            this.identity,
            unit.connection,
          );
        } catch (error) {
          if (this.#failed) return;
          // A seed is one durable operation: unlike an ordinary append it is
          // never left pending for a later flush.
          if (!unit.seed && error instanceof SessionStoreError &&
              (error.kind === 'unavailable' || error.status === 401 || error.status === 403)) {
            this.#pause(error);
          } else this.fail(error);
          return;
        }
        this.#unit = undefined;
        this.#confirm(unit, receipt);
      }
    } catch (error) {
      this.fail(error);
    } finally {
      // Reset in the same turn the line is found empty: a caller that appends
      // from a continuation must not see a drain that is no longer running.
      this.#driving = false;
    }
  }

  // Cut the next batch from the head of the line. Records join one batch only
  // when their positions are contiguous, so an append that claims another
  // position is still submitted there on its own. An entry whose origin or
  // identity check is still pending blocks the line here — positions must not
  // overtake it — until the check latches its per-row verdicts.
  #cut(): BatchUnit | undefined {
    let head = this.#entries[0];
    while (head && !head.seed && !head.started && head.signal?.aborted) {
      this.#entries.shift();
      head.reject(head.signal.reason);
      this.#complete(head);
      head = this.#entries[0];
      if (!head) this.#line = this.next;
    }
    if (!head || head.identityCheck || head.originCheck) return undefined;
    const start = head.start + head.taken;
    const connection = head.connection;
    if (head.seed) {
      if (!head.started) {
        head.signal?.throwIfAborted();
        head.started = true;
      }
      const records = head.batches!.shift()!;
      head.taken += records.length;
      if (!head.batches!.length) this.#entries.shift();
      return {
        records,
        start,
        key: randomUUID(),
        members: [{ entry: head, count: records.length }],
        seed: true,
        connection,
      };
    }
    const key = head.batchId ?? randomUUID();
    let bytes = this.#journal.batchFrame(start, key);
    const members: Array<{ entry: QueueEntry; count: number }> = [];
    const records: DshEvent[] = [];
    const encoded: MessageRow[] = [];
    // Cut contiguous rows on one connection. Retain their exact encoding for retries.
    for (const entry of this.#entries) {
      if (
        entry.seed ||
        entry.identityCheck ||
        entry.originCheck ||
        !sameConnection(entry.connection, connection) ||
        entry.start + entry.taken !== start + records.length
      )
        break;
      if (!entry.started && entry.signal?.aborted) break;
      let count = 0;
      while (entry.taken + count < entry.total && records.length < MESSAGE_LIMIT) {
        const at = entry.taken + count;
        const record = entry.records![at]!;
        const verdict = entry.verdicts?.[at];
        const { message, bytes: size } = this.#journal.encodeRecord(
          record,
          start + records.length,
          (entry.extractEligible?.[at] ?? false) &&
            this.#journal.extractFor(record.payload?.type) &&
            (verdict === undefined || verdict === 'foreign'),
          this.identity,
        );
        if (bytes + size > MESSAGE_BATCH_BYTES) break;
        bytes += size;
        encoded.push(message);
        records.push(record);
        count++;
      }
      if (count) members.push({ entry, count });
      if (entry.taken + count < entry.total || records.length === MESSAGE_LIMIT) break;
    }
    if (!records.length) throw new Error('Runtime record exceeds the message batch byte limit');
    head.batchId = undefined;
    for (const { entry, count } of members) {
      entry.started = true;
      entry.taken += count;
      if (entry.taken === entry.total) this.#entries.shift();
    }
    return { records, start, key, members, encoded, connection };
  }

  #complete(entry: QueueEntry): void {
    // Split appends hold their original snapshot until the final batch.
    if (!entry.seed) {
      this.#pendingRecords -= entry.total;
      this.#pendingBytes -= entry.bytes ?? 0;
    }
    this.#confirmed = entry.ordinal;
    this.#waiters = this.#waiters.filter((waiter) => {
      if (waiter.target > this.#confirmed) return true;
      waiter.resolve();
      return false;
    });
  }

  #confirm(unit: BatchUnit, receipt: { events: DecodedJournalEvent[] }): void {
    this.next = Math.max(this.next, receipt.events.at(-1)!.seq + 1);
    for (const { entry, count } of unit.members) {
      entry.confirmed += count;
      entry.receipt = receipt;
      if (entry.confirmed === entry.total) {
        entry.resolve(entry.receipt);
        this.#complete(entry);
      }
    }
  }

  // Retire the line for good: nothing is sent past the failed position and
  // every later append, flush and close reports the failure.
  fail(error: unknown): void {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    if (!this.#failed) {
      this.#failed = true;
      this.failure = error;
    }
    this.#rejectAll(this.failure);
    this.#entries = [];
    this.#unit = undefined;
  }

  // Hold the exact failed batch and all successors until a flush or validated rotation.
  #pause(error: SessionStoreError): void {
    this.#paused = error;
    for (const { entry } of this.#unit!.members) entry.reject(error);
    for (const waiter of this.#waiters.splice(0)) waiter.reject(error);
  }

  #rejectAll(error: unknown): void {
    for (const { entry } of this.#unit?.members ?? []) entry.reject(error);
    for (const entry of this.#entries) entry.reject(error);
    for (const waiter of this.#waiters.splice(0)) waiter.reject(error);
  }

  /** Finish healthy writes. A paused batch may have landed despite a lost response. */
  async prepareRotation(candidate: SessionJournal, signal: AbortSignal) {
    if (!this.#paused) {
      try {
        await this.flush();
      } catch (error) {
        if (!this.#paused) throw error;
      }
    }
    const unit = this.#unit;
    const ordinal = this.#ordinal;
    const pause = this.#paused;
    const stable = () => !this.closed && !this.#failed && !this.#overflow &&
      !this.#driving && !this.#scheduled && this.#ordinal === ordinal &&
      this.#unit === unit && this.#paused === pause &&
      this.#entries.every(entry => !entry.originCheck && !entry.identityCheck);
    if (!stable() || (unit && unit.start !== this.next) || (pause?.retryAt ?? 0) > Date.now())
      throw new RotationBusyError();
    const head = await candidate.head(this.id, signal, { identity: this.identity, verifyAccess: true });
    let receipt: { events: DecodedJournalEvent[] } | undefined;
    if (unit && head.next_seq === unit.start + unit.records.length) {
      const page = await candidate.listMessages(this.id, unit.start, unit.records.length, signal, true);
      if (page.total !== head.next_seq || !unit.encoded ||
          unit.encoded.some((row, index) => {
            const stored = page.items[index];
            return stored?.actor_id !== row.actor_id || stored?.assistant_id !== row.assistant_id ||
              !isDeepStrictEqual(stored?.parts, row.parts);
          })) throw new RotationBusyError();
      receipt = this.#journal.verifyReceipt(
        { count: unit.records.length, messages: page.items }, unit.records, unit.start,
        unit.encoded?.map(row => row.skip_extract), this.identity,
      );
    } else if (head.next_seq !== (unit?.start ?? this.next)) {
      throw new RotationBusyError();
    }
    return {
      head, stable,
      resume: () => {
        if (!unit) return;
        const connection = this.#journal.captureConnection(this.connection);
        if (receipt) {
          this.#unit = undefined;
          this.#confirm(unit, receipt);
        } else unit.connection = connection;
        for (const entry of this.#entries) entry.connection = connection;
        this.#paused = undefined;
        this.#schedule(true);
      },
    };
  }

  /** Resolves once every event queued at the call is confirmed. */
  flush(): Promise<void> {
    if (this.#failed) return Promise.reject(this.failure);
    if (this.#paused?.retryAt !== undefined && this.#paused.retryAt > Date.now()) {
      return Promise.reject(this.#paused);
    }
    const overflow = this.#overflow;
    if (this.#ordinal <= this.#confirmed)
      return overflow ? Promise.reject(overflow) : Promise.resolve();
    return new Promise((resolve, reject) => {
      this.#waiters.push({
        target: this.#ordinal,
        resolve: overflow ? () => reject(overflow) : resolve,
        reject,
      });
      this.#schedule(true);
    });
  }

  async close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    // Nothing drives a closed line again, so a failed close is the final
    // answer for the appends still waiting behind the unconfirmed batch.
    this.closing = this.flush()
      .catch((error) => {
        this.fail(error);
        throw error;
      })
      .finally(() => {
        if (this.identity?.actorId) {
          this.#journal.identities?.unbindWriter(this.id, this.identity as MemoryIdentity);
        }
        // RFC 0004: the session's call-association table dies with its writer.
        this.#journal.toolOrigin?.releaseSession(this.id);
      });
    return this.closing;
  }
}

/** One queued write as `#enqueue` captured it. */
interface QueueSpec {
  allowExtraction?: boolean;
  /** Enqueue-time origin verdicts (RFC 0004), one per record. */
  originVerdicts?: readonly OriginVerdict[];
  records?: DshEvent[];
  batches?: DshEvent[][];
  start: number;
  batchId?: string;
  signal?: AbortSignal;
  seed?: boolean;
  total: number;
  bytes?: number;
  connection?: PinnedConnection;
}

interface QueueEntry extends QueueSpec {
  extractEligible?: boolean[];
  /** Latched per-record verdicts; `unknown` rows never drop skip_extract. */
  verdicts?: OriginVerdict[];
  /** In-flight shared origin lookup; the line waits for it at `#cut`. */
  originCheck?: Promise<void>;
  identityCheck?: Promise<void>;
  taken: number;
  confirmed: number;
  started: boolean;
  receipt?: { events: DecodedJournalEvent[] };
  ordinal: number;
  promise: Promise<{ events: DecodedJournalEvent[] }>;
  resolve: (value: { events: DecodedJournalEvent[] }) => void;
  reject: (error: unknown) => void;
}

/** One in-flight batch cut from the head of the line. */
interface BatchUnit {
  records: DshEvent[];
  start: number;
  key: string;
  members: Array<{ entry: QueueEntry; count: number }>;
  seed?: boolean;
  encoded?: MessageRow[];
  /** The connection every member was accepted under; pins the POST. */
  connection?: PinnedConnection;
}
