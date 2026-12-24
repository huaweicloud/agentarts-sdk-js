import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { messageId, foreignRow, harnessMeta, type MessageRow, type RowHarnessMeta } from '../shared/message-parts.js';
import { SessionStoreError } from '../shared/session-store-error.js';
import type { DshCodec, DshEvent } from './message-codec.js';

/** Messages per page / per batch, the data-plane maximum. */
const MESSAGE_LIMIT = 100;
/** Byte ceiling of one append batch (2 MiB minus headroom). */
const MESSAGE_BATCH_BYTES = 2 * 1024 * 1024;
/** `meta.harness.storage` marker of Sessions owned by this store. */
const MESSAGE_STORAGE = 'messages/v1';

/** The DSH event body carried inside a record's payload. */
export interface DshEventBody {
  type: string;
  seq: number;
  time: number;
  surfaceOp?: string;
  data: Record<string, unknown>;
  [key: string]: unknown;
}

/** A journal record: one DSH event wrapped for the codec. */
export interface JournalRecord {
  id: string;
  type: string;
  timestamp: string;
  payload: DshEventBody;
}

/** A decoded event read back from the journal. */
export interface DecodedJournalEvent extends JournalRecord {
  seq: number;
}

/** The store surface the journal needs (implemented by `AgentArtsMemoryClient`). */
export interface MemoryStore {
  storageNamespace: string;
  createSession(session: Record<string, unknown>): Promise<any>;
  getSession(id: string, signal?: AbortSignal): Promise<any>;
  listSessions(options?: { limit?: number; offset?: number; signal?: AbortSignal }): Promise<{ items: any[] }>;
  deleteSession(id: string): Promise<void>;
  listMessages(
    id: string,
    options: { offset: number; limit: number; signal?: AbortSignal },
  ): Promise<{ items: any[]; total: number; offset: number }>;
  getMessage(id: string, rowId: string): Promise<any>;
  appendMessages(id: string, body: Record<string, unknown>): Promise<any>;
}

/** The cloud Session head: the Session payload plus journal bookkeeping. */
export interface SessionHead {
  id: string;
  meta?: { harness?: Record<string, unknown>; [key: string]: unknown };
  [key: string]: unknown;
  next_seq: number;
  revision: string;
}

/** Options of {@link SessionJournal.create}. */
export interface CreateOptions {
  signal?: AbortSignal;
}

/** The seed of a new session: inherited history, fork prefix and metadata. */
export interface CreateSeed {
  /** Seed events; a full {@link JournalRecord} works, only `type`/`payload` are read. */
  records?: DshEvent[];
  inherited_event_count?: number;
  initial_event_count?: number;
  parent_session_id?: string;
  parent_end_seq?: number;
  meta?: Record<string, unknown>;
}

/** Options of {@link SessionJournal.iterEvents}. */
export interface IterEventsOptions {
  type?: string;
  start_seq?: number;
  end_seq?: number;
  limit?: number;
  signal?: AbortSignal;
  snapshot?: SessionHead;
}

/** The receipt of one append: the accepted rows in order. */
export interface AppendReceipt {
  count: number;
  messages: Array<{ seq: number; id?: string; [key: string]: unknown }>;
}

function positionConflict(position: number): SessionStoreError {
  return new SessionStoreError(
    'conflict',
    `Committed messages after prev_seq=${position} do not match the pending batch`,
    { code: 'SESSION_MESSAGE_POSITION_CONFLICT' },
  );
}

function missingForkPrefix(): SessionStoreError {
  return new SessionStoreError('missing_fork_prefix', 'Parent fork prefix is not persisted', {
    code: 'SESSION_FORK_PREFIX_NOT_PERSISTED',
  });
}

/** The journal over one AgentArts memory space: sessions as message streams. */
export class SessionJournal {
  #store: MemoryStore;
  #codec: DshCodec;
  storageNamespace: string;

  // The store supplies Session and Messages operations. The codec supplies the
  // harness format and the native record mapping.
  constructor(store: MemoryStore, codec: DshCodec) {
    this.storageNamespace = store.storageNamespace;
    this.#store = store;
    this.#codec = codec;
  }

  async create(
    id: string,
    format: string,
    header: Record<string, unknown>,
    seed: CreateSeed = {},
    { signal }: CreateOptions = {},
  ): Promise<AppendQueue> {
    signal?.throwIfAborted();
    let records: DshEvent[] = seed.records ?? [];
    if (seed.parent_session_id !== undefined) {
      let source: SessionHead;
      try {
        source = await this.head(seed.parent_session_id, signal);
      } catch (error) {
        if ((error as SessionStoreError)?.kind !== 'not_found') throw error;
        throw missingForkPrefix();
      }
      if (seed.parent_end_seq! > source.next_seq) throw missingForkPrefix();
      if (harnessMetadata(source).format !== format) {
        throw new Error('Invalid fork format');
      }
      const prefix = await this.records(seed.parent_session_id, 0, seed.parent_end_seq, signal, source);
      records = [...prefix.map(eventInput), ...records];
    }
    const harness = this.storageMetadata({
      format,
      header,
      inherited_event_count: seed.inherited_event_count ?? 0,
      initial_event_count: Math.max(records.length, seed.initial_event_count ?? 0),
    });
    const meta = { ...seed.meta, harness };
    // Validate every seed record before creating a Session or committing a prefix.
    const batches = [...this.batches(records)];
    signal?.throwIfAborted();
    const session = await this.#store.createSession({ id, meta });
    if (session?.id !== id) throw new Error('AgentArts returned a different session ID');
    const head: SessionHead = { ...session, next_seq: 0, revision: '0' };
    const queue = new AppendQueue(this, id, head);
    try {
      // The pending-seed marker survives ambiguous network failures during creation.
      if (batches.length) await queue.appendAll(batches, queue.next, signal);
      head.next_seq = queue.next;
      head.revision = String(queue.next);
      if (!head.meta?.harness) Object.assign(head, await this.head(id));
    } catch (error) {
      await this.removeSeed(id, error);
      throw error;
    }
    return queue;
  }

  // DELETE is keyed by ID alone. Even a timeout can mean the delete committed
  // and another writer has already rebuilt this ID. Never replay the request.
  async removeSeed(id: string, failure?: unknown): Promise<void> {
    try {
      await this.delete(id);
    } catch (cleanup) {
      if (
        (cleanup as SessionStoreError)?.kind === 'not_found' &&
        (cleanup as SessionStoreError).code === 'AgentArts.01020005'
      ) {
        return;
      }
      throw new AggregateError(
        failure === undefined ? [cleanup] : [failure, cleanup],
        `Session "${id}" seed cleanup unconfirmed (${(cleanup as Error)?.message ?? cleanup}). ` +
          'Verify the current session before removing any incomplete seed or reusing the ID.',
        { cause: failure ?? cleanup },
      );
    }
  }

  async open(id: string, signal?: AbortSignal): Promise<AppendQueue> {
    const session = await this.head(id, signal);
    harnessMetadata(session);
    return new AppendQueue(this, id, session);
  }

  async forkRuntimeSession(id: string, target: string = randomUUID()): Promise<AppendQueue> {
    const session = await this.forkSession(id, { id: target });
    return new AppendQueue(this, target, session);
  }

  async *listSessions({ pageSize = MESSAGE_LIMIT, signal }: { pageSize?: number; signal?: AbortSignal } = {}): AsyncGenerator<SessionHead> {
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > MESSAGE_LIMIT) {
      throw new RangeError('Invalid session directory page size');
    }
    for (let offset = 0; ; offset += pageSize) {
      const { items } = await this.#store.listSessions({ limit: pageSize, offset, signal });
      for (const session of items) {
        const harness = (session as SessionHead)?.meta?.harness as
          | { storage?: string; format?: string }
          | undefined;
        if (harness?.storage === MESSAGE_STORAGE && harness.format === this.#codec.format) {
          yield session as SessionHead;
        }
      }
      if (items.length < pageSize) return;
    }
  }

  delete(id: string): Promise<void> {
    return this.#store.deleteSession(id);
  }

  storageMetadata(harness: { format: string; [key: string]: unknown }): Record<string, unknown> {
    if (harness.format !== this.#codec.format) throw new Error('Unsupported AgentArts runtime format');
    return { ...harness, storage: MESSAGE_STORAGE };
  }

  *batches(records: DshEvent[]): Generator<DshEvent[]> {
    let batch: DshEvent[] = [];
    let bytes = 0;
    for (const record of records) {
      const message = this.#codec.encodeMessage(record, 2147483647);
      const size = Buffer.byteLength(JSON.stringify(message), 'utf8') + 1;
      if (size > MESSAGE_BATCH_BYTES - 512) throw new Error('Runtime record exceeds the message batch byte limit');
      if (batch.length && (batch.length === MESSAGE_LIMIT || bytes + size > MESSAGE_BATCH_BYTES - 512)) {
        yield batch;
        batch = [];
        bytes = 0;
      }
      batch.push(record);
      bytes += size;
    }
    if (batch.length) yield batch;
  }

  messageBatch(records: DshEvent[], start: number, batchId: string): Record<string, unknown> {
    if (!Number.isSafeInteger(start) || start < 0 || !records.length || records.length > MESSAGE_LIMIT) {
      throw new Error('Invalid runtime message batch');
    }
    const body = {
      prev_seq: start,
      idempotency_key: batchId,
      messages: records.map((record, index) => this.#codec.encodeMessage(record, start + index)),
    };
    if (Buffer.byteLength(JSON.stringify(body), 'utf8') > MESSAGE_BATCH_BYTES) {
      throw new Error('Runtime message batch exceeds 2 MiB');
    }
    return body;
  }

  readReceipt(receipt: AppendReceipt, start: number, count: number): { events: DecodedJournalEvent[] } {
    if (receipt.count !== count || !Array.isArray(receipt.messages) || receipt.messages.length !== count) {
      throw new Error('Incomplete runtime message receipt');
    }
    const events = receipt.messages.map((row, index) => {
      const messageRow = row as unknown as MessageRow & { seq: number };
      // A row without this codec's marker was not written here: it belongs to
      // another writer that appends to the same cloud Session. Reporting it as
      // a lost skip_extract flag would send the operator after the wrong bug.
      if (harnessMeta(messageRow)?.codec !== this.#codec.format) throw foreignRow();
      if (messageRow.skip_extract !== true) {
        throw new Error('AgentArts did not preserve skip_extract');
      }
      if (messageRow.seq !== start + index + 1) throw new Error('Invalid runtime message receipt position');
      return this.#codec.decodeMessage(messageRow);
    });
    return { events };
  }

  async listMessages(
    id: string,
    offset: number,
    limit: number,
    signal?: AbortSignal,
  ): Promise<{ items: any[]; total: number; offset: number }> {
    const page = await this.#store.listMessages(id, { offset, limit, signal });
    if (
      !Number.isSafeInteger(page.total) ||
      page.total < 0 ||
      page.offset !== offset ||
      !Array.isArray(page.items)
    ) {
      throw new Error('Invalid AgentArts message page');
    }
    return page;
  }

  async head(id: string, signal?: AbortSignal): Promise<SessionHead>;
  async head(id: string, signal: AbortSignal | undefined, options: { allowMissing: true }): Promise<SessionHead | undefined>;
  async head(
    id: string,
    signal?: AbortSignal,
    { allowMissing = false }: { allowMissing?: boolean } = {},
  ): Promise<SessionHead | undefined> {
    let session: any;
    try {
      session = await this.#store.getSession(id, signal);
    } catch (error) {
      // Only the Session lookup can confirm that the session is absent.
      if (
        allowMissing &&
        (error as SessionStoreError)?.kind === 'not_found' &&
        (error as SessionStoreError).code === 'AgentArts.01020005'
      ) {
        return undefined;
      }
      throw error;
    }
    if (session?.id !== id) throw new Error('AgentArts returned a different session ID');
    if ((session.meta as SessionHead['meta'])?.harness?.storage !== MESSAGE_STORAGE) {
      throw new Error('Session is not an AgentArts runtime message Session');
    }
    if ((session.meta as SessionHead['meta'])!.harness!.format !== this.#codec.format) {
      throw new Error('Unsupported AgentArts runtime format');
    }
    const { total } = await this.listMessages(id, 0, 1, signal);
    return { ...session, next_seq: total, revision: String(total) };
  }

  async *iterEvents(id: string, options: IterEventsOptions = {}): AsyncGenerator<DecodedJournalEvent> {
    const { type, start_seq: start = 0, end_seq, limit = MESSAGE_LIMIT, signal, snapshot } = options;
    const session = snapshot ?? (await this.head(id, signal));
    if (session.id !== id) throw new Error('Session snapshot belongs to a different session');
    harnessMetadata(session);
    const end = end_seq ?? session.next_seq;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end > session.next_seq ||
      !Number.isSafeInteger(limit) ||
      limit <= 0
    ) {
      throw new Error('Invalid AgentArts message read range');
    }
    let offset = start;
    while (offset < end) {
      const size = Math.min(MESSAGE_LIMIT, limit, end - offset);
      const page = await this.listMessages(id, offset, size, signal);
      if (page.total < end || !page.items.length || page.items.length > size) {
        throw new Error('Missing AgentArts message page');
      }
      for (const row of page.items) {
        const event = this.readReceipt({ count: 1, messages: [row] }, offset++, 1).events[0]!;
        if (type === undefined || event.type === type) yield event;
      }
    }
  }

  async records(
    id: string,
    offset = 0,
    length?: number,
    signal?: AbortSignal,
    snapshot?: SessionHead,
  ): Promise<DecodedJournalEvent[]> {
    if (length === 0 || (snapshot && offset >= snapshot.next_seq)) return [];
    const end =
      snapshot === undefined
        ? undefined
        : Math.min(snapshot.next_seq, length === undefined ? snapshot.next_seq : offset + length);
    const rows: DecodedJournalEvent[] = [];
    for await (const event of this.iterEvents(id, {
      start_seq: offset,
      end_seq: end,
      limit: Math.min(1000, length ?? 1000),
      signal,
      snapshot,
    })) {
      rows.push(event);
      if (length !== undefined && rows.length === length) break;
    }
    return rows;
  }

  async recoverReceipt(id: string, records: DshEvent[], start: number): Promise<{ events: DecodedJournalEvent[] }> {
    const messages = await Promise.all(records.map((_, index) => this.#store.getMessage(id, messageId(start + index))));
    return this.verifyReceipt({ count: records.length, messages }, records, start);
  }

  verifyReceipt(receipt: AppendReceipt, records: DshEvent[], start: number): { events: DecodedJournalEvent[] } {
    const result = this.readReceipt(receipt, start, records.length);
    if (
      result.events.some(
        (event, index) => event.type !== records[index]!.type || !isDeepStrictEqual(event.payload, records[index]!.payload),
      )
    ) {
      throw positionConflict(start);
    }
    return result;
  }

  async appendMessages(id: string, records: DshEvent[], start: number, batchId: string): Promise<{ events: DecodedJournalEvent[] }> {
    const body = this.messageBatch(records, start, batchId);
    try {
      const receipt = await this.#store.appendMessages(id, body);
      return this.verifyReceipt(receipt, records, start);
    } catch (error) {
      if (
        error instanceof SessionStoreError &&
        !['conflict', 'duplicate_message', 'unavailable'].includes(error?.kind)
      ) {
        throw error;
      }
      // Reconcile an earlier commit at the original position without retrying at a newer tail.
      try {
        return await this.recoverReceipt(id, records, start);
      } catch (lookup) {
        if ((lookup as SessionStoreError)?.kind === 'conflict') throw lookup;
        throw error;
      }
    }
  }

  async forkSession(id: string, { id: target, meta }: { id?: string; meta?: Record<string, unknown> } = {}): Promise<SessionHead> {
    if (!target || id === target) throw new Error('AgentArts fork requires a distinct target ID');
    const source = await this.head(id);
    const format = harnessMetadata(source);
    const records = await this.records(id, 0, undefined, undefined, source);
    const header =
      (meta?.harness as { header?: Record<string, unknown> } | undefined)?.header ??
      ({ ...format.header, id: target } as Record<string, unknown>);
    const writer = await this.create(target, format.format, header, {
      meta: meta ?? (source.meta as Record<string, unknown> | undefined),
      inherited_event_count: format.inherited_event_count,
      records: records.map(eventInput),
    });
    await writer.close();
    return await this.head(target);
  }
}

/** The serialized append queue of one session: one flight, failure latched. */
export class AppendQueue {
  #journal: SessionJournal;
  #failed = false;
  id: string;
  session: SessionHead;
  tail: Promise<unknown>;
  failure?: unknown;
  closed = false;
  closing?: Promise<void>;
  next: number;

  constructor(journal: SessionJournal, id: string, session: SessionHead) {
    this.#journal = journal;
    this.id = id;
    this.session = session;
    this.tail = Promise.resolve();
    this.next = session.next_seq;
  }

  enqueue<T>(task: () => Promise<T>, signal?: AbortSignal, latchAbort = false): Promise<T> {
    if (this.closed) throw new Error('Append queue closed');
    const result = this.tail.then(async () => {
      if (this.#failed) throw this.failure;
      // A canceled queued append has not started and can be submitted again,
      // so an ordinary append checks the signal without latching a failure —
      // a latched caller (a seed write) defers to its task body, whose abort
      // throw is caught below and stays visible to flush/close.
      if (!latchAbort) signal?.throwIfAborted();
      try {
        return await task();
      } catch (error) {
        this.#failed = true;
        this.failure = error;
        throw error;
      }
    });
    // Retain failure for flush and block further mutations without unhandled rejections.
    this.tail = result.catch(() => {});
    return result;
  }

  append(records: DshEvent[], expected?: number, batchId: string = randomUUID(), signal?: AbortSignal): Promise<{ events: DecodedJournalEvent[] }> {
    const captured = JSON.parse(JSON.stringify(records)) as DshEvent[];
    return this.enqueue(async () => {
      const start = expected ?? this.next ?? (await this.#journal.head(this.id))!.next_seq;
      const receipt = await this.#journal.appendMessages(this.id, captured, start, batchId);
      this.next = Math.max(this.next, receipt.events.at(-1)!.seq + 1);
      return receipt;
    }, signal);
  }

  // One queue entry for a batch-split write: enqueuing the batches one at a time
  // would let flush() wait for a tail that does not contain the later batches yet,
  // so a partially written seed could be reported as durable.
  appendAll(batches: DshEvent[][], start: number, signal?: AbortSignal): Promise<{ events: DecodedJournalEvent[] }> {
    const captured = JSON.parse(JSON.stringify(batches)) as DshEvent[][];
    // `latchAbort: true` lets the task body's own abort check throw inside the
    // queue's catch, so a cancelled seed retires the writer and the
    // cancellation stays visible to concurrent flush/close.
    return this.enqueue(async () => {
      // Unlike an ordinary append, a cancelled seed retires the writer. Make
      // the cancellation visible to concurrent flush/close as a queue failure.
      signal?.throwIfAborted();
      let offset = start;
      let receipt: { events: DecodedJournalEvent[] } | undefined;
      for (const batch of captured) {
        receipt = await this.#journal.appendMessages(this.id, batch, offset, randomUUID());
        offset = receipt.events.at(-1)!.seq + 1;
      }
      this.next = Math.max(this.next, offset);
      return receipt!;
    }, signal, true);
  }

  async flush(): Promise<void> {
    await this.tail;
    if (this.#failed) throw this.failure;
  }

  async close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.closing = this.flush();
    return this.closing;
  }
}

/** A Session whose seed has not landed durably yet. */
export class SessionSeedPendingError extends Error {
  constructor(id: string) {
    super(`Session ${id} seed is not durably initialized`);
    this.name = 'SessionSeedPendingError';
  }
}

/**
 * Read and validate the harness metadata of a cloud Session.
 *
 * @param session - the cloud Session head
 * @param options - `allowPendingSeed` accepts a Session whose seed is still
 *   being written (used by the deferred-seed writer)
 * @returns the harness metadata
 */
export function harnessMetadata(
  session: SessionHead,
  { allowPendingSeed = false }: { allowPendingSeed?: boolean } = {},
): { format: string; header: Record<string, unknown>; inherited_event_count?: number; initial_event_count?: number } {
  const metadata = session?.meta?.harness as
    | { format?: unknown; header?: unknown; initial_event_count?: unknown }
    | undefined;
  if (
    !metadata ||
    typeof metadata.format !== 'string' ||
    !metadata.header ||
    typeof metadata.header !== 'object'
  ) {
    throw new Error('Unsupported harness Session metadata');
  }
  const rawCount = metadata.initial_event_count;
  const initialCount = typeof rawCount === 'number' ? rawCount : 0;
  if (!Number.isSafeInteger(initialCount) || initialCount < 0) {
    throw new Error('Invalid Session seed count');
  }
  if (!allowPendingSeed && session.next_seq < initialCount) {
    throw new SessionSeedPendingError(session.id);
  }
  return metadata as {
    format: string;
    header: Record<string, unknown>;
    inherited_event_count?: number;
    initial_event_count?: number;
  };
}

// Fork copies keep event identity and time; the destination assigns its seq.
function eventInput({ seq: _seq, ...event }: DecodedJournalEvent): JournalRecord {
  return event;
}
