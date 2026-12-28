import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import {
  EXTRACT_EVENT_TYPES,
  messageId,
  foreignRow,
  harnessMeta,
  type MessageRow,
  type RowHarnessMeta,
  type SessionIdentity,
} from '../shared/message-parts.js';
import {
  SessionIdentities,
  SessionIdentityError,
  type MemoryIdentity,
} from '../shared/identity.js';
import { MemoryToolOrigin, type OriginVerdict } from '../memory/tool-origin.js';
import { SessionStoreError } from '../shared/session-store-error.js';
import type { PinnedConnection } from '../shared/agentarts-memory-client.js';
import type { DecodedEvent, DshCodec, DshEvent } from './message-codec.js';

/** Messages per page / per batch, the data-plane maximum. */
const MESSAGE_LIMIT = 100;
/** Cap on records waiting in one session's append queue. */
const MAX_PENDING_RECORDS = 2048;
/** Cap on the JSON bytes waiting in one session's append queue. */
const MAX_PENDING_BYTES = 16 * 1024 * 1024;
/** Byte ceiling of one append batch (2 MiB minus headroom). */
const MESSAGE_BATCH_BYTES = 2 * 1024 * 1024;
/** `meta.harness.storage` marker of Sessions owned by this store. */
const MESSAGE_STORAGE = 'messages/v1';
// The idle batching window: an append that finds the line idle waits this
// long before the first send, so a trickle of events coalesces into fewer
// requests. An explicit flush, read or close starts immediately.
const APPEND_DEBOUNCE_MS = 10;

export { EXTRACT_EVENT_TYPES };

/** Constructor options of {@link SessionJournal}. */
export interface JournalOptions {
  /** This instance's memory-extraction master switch. */
  /** Whether ordinary appends may drop skip_extract: fixed or live (volatile). */
  extractEnabled?: boolean | (() => boolean);
  /** The selected event-type whitelist; unset means all of {@link EXTRACT_EVENT_TYPES}. */
  extractTypes?: readonly string[] | (() => readonly string[] | undefined);
  /** Idle batching window in ms; 0 restores the microtask start. Test knob. */
  appendDebounceMs?: number;
  /**
   * The per-session platform-identity policy. Absent (direct construction)
   * keeps the codec's constant identity and verifies nothing — the
   * standalone-DSH behavior.
   */
  identity?: SessionIdentities;
  /**
   * Origin index of the plugin's memory tools (RFC 0004). Present only when
   * the instance actually registered them; the append path then classifies
   * tool events at enqueue time and forces `skip_extract=true` on their rows.
   */
  toolOrigin?: MemoryToolOrigin;
}

export type DshEventBody = DshEvent['payload'];
export type JournalRecord = Omit<DecodedEvent, 'seq'>;
export type DecodedJournalEvent = DecodedEvent;

/** The store surface the journal needs (implemented by `AgentArtsMemoryClient`). */
export interface MemoryStore {
  storageNamespace: string;
  /** Snapshot of the live connection; absent pins nothing (test doubles). */
  captureConnection?(): PinnedConnection | undefined;
  createSession(session: Record<string, unknown>, connection?: PinnedConnection): Promise<any>;
  getSession(id: string, signal?: AbortSignal, connection?: PinnedConnection): Promise<any>;
  listSessions(options?: {
    limit?: number;
    offset?: number;
    signal?: AbortSignal;
  }): Promise<{ items: any[] }>;
  deleteSession(id: string, connection?: PinnedConnection): Promise<void>;
  listMessages(
    id: string,
    options: { offset: number; limit: number; signal?: AbortSignal; recovery?: boolean },
    connection?: PinnedConnection,
  ): Promise<{ items: any[]; total: number; offset: number }>;
  getMessage(id: string, rowId: string, connection?: PinnedConnection): Promise<any>;
  appendMessages(
    id: string,
    body: Record<string, unknown>,
    checkIdentity?: () => void,
    connection?: PinnedConnection,
  ): Promise<any>;
}

/**
 * Whether two captured connections describe the same backend and credential
 * selection. Append batches merge only across one connection; `undefined`
 * (a store without capture) batches with its own kind only.
 */
function sameConnection(
  a: PinnedConnection | undefined,
  b: PinnedConnection | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.target.endpoint.origin === b.target.endpoint.origin &&
    a.target.space === b.target.space &&
    a.authentication.length === b.authentication.length &&
    a.authentication.every((value, index) => value === b.authentication[index])
  );
}

/** The cloud Session head: the Session payload plus journal bookkeeping. */
export interface SessionHead {
  actor_id?: string;
  assistant_id?: string;
  actorId?: string;
  assistantId?: string;
  id: string;
  meta?: { harness?: Record<string, unknown>; [key: string]: unknown };
  [key: string]: unknown;
  next_seq: number;
  revision: string;
}

/** Options of {@link SessionJournal.create}. */
export interface CreateOptions {
  signal?: AbortSignal;
  /** Pre-resolved writer identity (fork path); otherwise resolved per policy. */
  identity?: SessionIdentity;
  /**
   * The connection captured where the logical operation began (the fork entry
   * points). Absent captures a fresh snapshot before this method's first await.
   */
  connection?: PinnedConnection;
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

interface PendingToolCall {
  origin: OriginVerdict;
  turn?: unknown;
  step?: unknown;
}

/** The journal over one AgentArts memory space: sessions as message streams. */
export class SessionJournal {
  #store: MemoryStore;
  #codec: DshCodec;
  #extractEnabled: boolean | (() => boolean);
  #extractTypes: () => readonly string[];
  #recoveryTail: Promise<void> = Promise.resolve();
  storageNamespace: string;
  /** The idle batching window of this instance's append queues. */
  appendDebounceMs: number;
  /**
   * The per-session identity policy. Writers resolve their fixed identity
   * through it and register here for the search paths; `undefined` keeps the
   * codec's constant identity (static / direct construction).
   */
  identities?: SessionIdentities;
  /**
   * Origin index (RFC 0004). Once tools register, keep unfinished call
   * associations through policy changes so their results still skip extraction.
   */
  toolOrigin?: MemoryToolOrigin;

  // The store supplies Session and Messages operations. The codec supplies the
  // harness format and the native record mapping. `extractEnabled` is this
  // instance's memory-extraction switch, narrowed by `extractTypes` to the
  // selected event types: ordinary appends may then write skip_extract=false,
  // while seeds and fork copies always stay skipped.
  constructor(
    store: MemoryStore,
    codec: DshCodec,
    {
      extractEnabled = false,
      extractTypes,
      appendDebounceMs = APPEND_DEBOUNCE_MS,
      identity,
      toolOrigin,
    }: JournalOptions = {},
  ) {
    this.storageNamespace = store.storageNamespace;
    this.#store = store;
    this.#codec = codec;
    // A live reader keeps the volatile `extract.enabled` setting effective
    // per row without a plugin restart; a fixed boolean stays as-is.
    this.#extractEnabled =
      typeof extractEnabled === 'function' ? extractEnabled : extractEnabled === true;
    this.#extractTypes =
      typeof extractTypes === 'function'
        ? () => extractTypes() ?? EXTRACT_EVENT_TYPES
        : () => extractTypes ?? EXTRACT_EVENT_TYPES;
    this.appendDebounceMs =
      typeof appendDebounceMs === 'number' && appendDebounceMs >= 0
        ? appendDebounceMs
        : APPEND_DEBOUNCE_MS;
    this.identities = identity;
    this.toolOrigin = toolOrigin;
  }

  /** Whether this instance lets ordinary appends drop skip_extract. */
  get extractEnabled(): boolean {
    return typeof this.#extractEnabled === 'function'
      ? this.#extractEnabled()
      : this.#extractEnabled;
  }

  /** The resolved whitelist, for introspection and tests. */
  extractTypes(): string[] {
    return [...new Set(this.#extractTypes())];
  }

  /** Whether ordinary appends of this event type may drop skip_extract. */
  extractFor(type: string | undefined): boolean {
    return this.extractEnabled && type !== undefined && this.#extractTypes().includes(type);
  }

  /**
   * The fixed identity of the writer being created or opened. Provider mode
   * resolves the session's binding (falling back to the parent's for a
   * derived session) and refuses when unbound; absent policy keeps the
   * codec's constant identity.
   */
  async #resolveWriterIdentity(
    sessionId: string,
    parentSessionId?: string,
  ): Promise<SessionIdentity | undefined> {
    if (this.identities === undefined) return this.#codec.identity;
    return this.identities.resolveWriter(
      sessionId,
      parentSessionId !== undefined ? { sessionId: parentSessionId } : undefined,
    );
  }

  async create(
    id: string,
    format: string,
    header: Record<string, unknown>,
    seed: CreateSeed = {},
    { signal, identity: given, connection: givenConnection }: CreateOptions = {},
  ): Promise<AppendQueue> {
    signal?.throwIfAborted();
    // Pin before the first await — the parent head, the history pages, the
    // Session create, the seed writes and the cleanup all belong to the
    // connection that was live when the caller started the operation. A
    // mid-flight settings switch then refuses every remaining step instead of
    // reading the parent from one backend and writing the child to another.
    const connection = givenConnection ?? this.#store.captureConnection?.();
    const parentId =
      seed.parent_session_id ??
      (header.origin === 'subagent' && typeof header.parentSession === 'string'
        ? header.parentSession
        : undefined);
    const identity = given ?? (await this.#resolveWriterIdentity(id, parentId));
    if (this.identities?.mode === 'provider' && identity && parentId && !seed.parent_session_id) {
      // A subagent without a seed still belongs to the parent's owner.
      const parent = await this.identities.resolveWriter(parentId);
      this.identities.assertOwnership(parent, identity, parentId);
    }
    let records: DshEvent[] = seed.records ?? [];
    if (seed.parent_session_id !== undefined) {
      let source: SessionHead;
      try {
        source = await this.head(seed.parent_session_id, signal, { connection });
      } catch (error) {
        if ((error as SessionStoreError)?.kind !== 'not_found') throw error;
        throw missingForkPrefix();
      }
      if (seed.parent_end_seq! > source.next_seq) throw missingForkPrefix();
      if (harnessMetadata(source).format !== format) {
        throw new Error('Invalid fork format');
      }
      // A derived session may only copy a parent owned by the same actor.
      if (identity) this.identities?.assertOwnership(source, identity, seed.parent_session_id);
      const prefix = await this.records(
        seed.parent_session_id,
        0,
        seed.parent_end_seq,
        signal,
        source,
        connection,
      );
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
    const batches = [...this.batches(records, identity)];
    signal?.throwIfAborted();
    // The whole creation — the Session create, the seed writes, the
    // verification reads and any failure cleanup — runs on the connection
    // pinned above: a settings switch mid-create must refuse the remainder,
    // never send the cleanup DELETE of this ID to a different backend.
    const session = await this.#store.createSession(
      {
        id,
        meta,
        ...(identity?.actorId ? { actor_id: identity.actorId } : {}),
        ...(identity?.assistantId ? { assistant_id: identity.assistantId } : {}),
      },
      connection,
    );
    if (session?.id !== id) throw new Error('AgentArts returned a different session ID');
    const head: SessionHead = { ...session, next_seq: 0, revision: '0' };
    if (this.identities?.mode === 'provider' && identity) {
      // Some create responses only return the id. Verify a complete head
      // before writing any seed, and never delete an unverified Session.
      if (head.actor_id === undefined || head.assistant_id === undefined || !head.meta?.harness) {
        Object.assign(head, await this.head(id, signal, { identity, connection }));
      }
      this.identities.assertOwnership(head, identity, id);
    }
    const queue = new AppendQueue(this, id, head, identity, connection);
    try {
      // The pending-seed marker survives ambiguous network failures during creation.
      if (batches.length) await queue.appendAll(batches, queue.next, signal, connection);
      head.next_seq = queue.next;
      head.revision = String(queue.next);
    } catch (error) {
      // The initialization write did not land durably: the seed is incomplete,
      // so the Session must be cleaned up for the id to stay retryable.
      await queue.close().catch(() => {});
      await this.removeSeed(id, error, connection);
      throw error;
    }
    // The whole seed is committed (or none was needed). A failure of the
    // supplementary head read must never delete committed history: the
    // SessionPersistence.create contract only removes an unfinished
    // initialization. Release the write handle and report the read error.
    if (!head.meta?.harness) {
      try {
        Object.assign(head, await this.head(id, signal, { connection }));
      } catch (error) {
        await queue.close().catch(() => {});
        throw error;
      }
    }
    return queue;
  }

  // DELETE is keyed by ID alone. Even a timeout can mean the delete committed
  // and another writer has already rebuilt this ID. Never replay the request.
  // `connection` is the connection the Session was created under: the cleanup
  // belongs to that backend, and when the live connection has moved elsewhere
  // the pinned DELETE is refused before the wire so it cannot remove an
  // unrelated same-ID Session of the new backend.
  async removeSeed(id: string, failure?: unknown, connection?: PinnedConnection): Promise<void> {
    try {
      await this.delete(id, connection);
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
    const identity = await this.#resolveWriterIdentity(id);
    const session = await this.head(id, signal, { identity });
    harnessMetadata(session);
    return new AppendQueue(this, id, session, identity);
  }

  async forkRuntimeSession(id: string, target: string = randomUUID()): Promise<AppendQueue> {
    const { session, identity } = await this.#fork(id, target);
    return new AppendQueue(this, target, session, identity);
  }

  async *listSessions({
    pageSize = MESSAGE_LIMIT,
    signal,
  }: { pageSize?: number; signal?: AbortSignal } = {}): AsyncGenerator<SessionHead> {
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > MESSAGE_LIMIT) {
      throw new RangeError('Invalid session directory page size');
    }
    for (let offset = 0; ; offset += pageSize) {
      const { items } = await this.#store.listSessions({ limit: pageSize, offset, signal });
      for (const session of items) {
        const harness = (session as SessionHead)?.meta?.harness as
          { storage?: string; format?: string } | undefined;
        if (harness?.storage === MESSAGE_STORAGE && harness.format === this.#codec.format) {
          yield session as SessionHead;
        }
      }
      if (items.length < pageSize) return;
    }
  }

  delete(id: string, connection?: PinnedConnection): Promise<void> {
    return this.#store.deleteSession(id, connection);
  }

  /** The store's live-connection snapshot, for callers pinning an operation. */
  captureConnection(): PinnedConnection | undefined {
    return this.#store.captureConnection?.();
  }

  storageMetadata(harness: { format: string; [key: string]: unknown }): Record<string, unknown> {
    if (harness.format !== this.#codec.format)
      throw new Error('Unsupported AgentArts runtime format');
    return { ...harness, storage: MESSAGE_STORAGE };
  }

  *batches(records: DshEvent[], identity?: SessionIdentity): Generator<DshEvent[]> {
    let batch: DshEvent[] = [];
    let bytes = 0;
    for (const record of records) {
      const message = this.#codec.encodeMessage(record, 2147483647, false, identity);
      const size = Buffer.byteLength(JSON.stringify(message), 'utf8') + 1;
      if (size > MESSAGE_BATCH_BYTES - 512)
        throw new Error('Runtime record exceeds the message batch byte limit');
      if (
        batch.length &&
        (batch.length === MESSAGE_LIMIT || bytes + size > MESSAGE_BATCH_BYTES - 512)
      ) {
        yield batch;
        batch = [];
        bytes = 0;
      }
      batch.push(record);
      bytes += size;
    }
    if (batch.length) yield batch;
  }

  messageBatch(
    records: DshEvent[],
    start: number,
    batchId: string,
    encoded?: MessageRow[],
    identity?: SessionIdentity,
  ): Record<string, unknown> {
    if (
      !Number.isSafeInteger(start) ||
      start < 0 ||
      !records.length ||
      records.length > MESSAGE_LIMIT
    ) {
      throw new Error('Invalid runtime message batch');
    }
    const body = {
      prev_seq: start,
      idempotency_key: batchId,
      messages:
        encoded ??
        records.map((record, index) =>
          this.#codec.encodeMessage(record, start + index, false, identity),
        ),
    };
    if (Buffer.byteLength(JSON.stringify(body), 'utf8') > MESSAGE_BATCH_BYTES) {
      throw new Error('Runtime message batch exceeds 2 MiB');
    }
    return body;
  }

  /** Exact wire size of the frame {@link messageBatch} builds, so a queue can fill a batch up to the byte limit. */
  batchFrame(start: number, batchId: string): number {
    return (
      Buffer.byteLength(
        JSON.stringify({ prev_seq: start, idempotency_key: batchId, messages: [] }),
        'utf8',
      ) - 1
    );
  }

  /** Encode one record at its position, reporting its wire size. */
  encodeRecord(
    record: DshEvent,
    offset: number,
    extractAllowed = false,
    identity?: SessionIdentity,
  ): { message: MessageRow; bytes: number } {
    const message = this.#codec.encodeMessage(record, offset, extractAllowed, identity);
    return { message, bytes: Buffer.byteLength(JSON.stringify(message), 'utf8') + 1 };
  }

  /**
   * Validate one append receipt. `expected` holds the original request's
   * per-row booleans; the receipt is then confirmed only when every row
   * matches exactly. Without `expected` (historical reads) any boolean is
   * accepted, and a false row must still qualify as extractable.
   */
  readReceipt(
    receipt: AppendReceipt,
    start: number,
    count: number,
    expected?: boolean[],
    identity?: SessionIdentity,
  ): { events: DecodedJournalEvent[] } {
    if (
      receipt.count !== count ||
      !Array.isArray(receipt.messages) ||
      receipt.messages.length !== count
    ) {
      throw new Error('Incomplete runtime message receipt');
    }
    const events = receipt.messages.map((row, index) => {
      const messageRow = row as unknown as MessageRow & { seq: number };
      // A row without this codec's marker was not written here: it belongs to
      // another writer that appends to the same cloud Session. Reporting it as
      // a lost skip_extract flag would send the operator after the wrong bug.
      if (harnessMeta(messageRow)?.codec !== this.#codec.format) throw foreignRow();
      if (
        (messageRow.skip_extract !== true && messageRow.skip_extract !== false) ||
        (expected !== undefined && messageRow.skip_extract !== expected[index])
      ) {
        throw new Error('AgentArts did not preserve skip_extract');
      }
      if (
        identity &&
        this.identities?.mode === 'provider' &&
        (messageRow.actor_id !== identity.actorId ||
          messageRow.assistant_id !== identity.assistantId)
      ) {
        throw positionConflict(start + index);
      }
      if (messageRow.seq !== start + index + 1)
        throw new Error('Invalid runtime message receipt position');
      return this.#codec.decodeMessage(messageRow);
    });
    return { events };
  }

  /** Bounded look-back window of the tool-call origin lookup (RFC 0004). */
  static readonly ORIGIN_LOOKUP_ROWS = 200;

  // Share one committed-tail read across concurrent live events and bulk
  // appends. Never populate the live index from a snapshot: a newer call
  // could have reused the same id while the read was in flight.
  #originReads = new Map<string, Promise<Map<string, PendingToolCall>>>();

  async #readPendingCalls(
    id: string,
    origin: MemoryToolOrigin,
  ): Promise<Map<string, PendingToolCall>> {
    const pending = new Map<string, PendingToolCall>();
    const signal = AbortSignal.timeout(5000);
    const { total } = await this.listMessages(id, 0, 1, signal, true);
    const start = Math.max(0, total - SessionJournal.ORIGIN_LOOKUP_ROWS);
    for (let offset = start; offset < total; offset += MESSAGE_LIMIT) {
      const count = Math.min(MESSAGE_LIMIT, total - offset);
      const page = await this.listMessages(id, offset, count, signal, true);
      // A gap or undecodable result could hide a completed call. Discard
      // the whole scan rather than assigning an older call to a new result.
      const { events } = this.readReceipt({ count, messages: page.items }, offset, count);
      for (const event of events) {
        if (event.type !== 'tool/call' && event.type !== 'tool/result') continue;
        const data = event.payload.data as Record<string, unknown>;
        if (event.type === 'tool/result') {
          const callId = (data.message as { toolCallId?: unknown } | undefined)?.toolCallId;
          if (typeof callId === 'string') pending.delete(callId);
          continue;
        }
        const { callId, name, turn, step } = data;
        if (typeof callId !== 'string') continue;
        const verdict =
          typeof name !== 'string' || pending.has(callId)
            ? 'unknown'
            : origin.names.has(name)
              ? 'memory'
              : 'foreign';
        pending.set(callId, { origin: verdict, turn, step });
      }
    }
    return pending;
  }

  /** Resolve each unfinished call at most once, including across concurrent appends. */
  async lookupToolCalls(
    id: string,
    requests: ReadonlyArray<{ callId: string; turn?: unknown; step?: unknown }>,
  ): Promise<OriginVerdict[]> {
    const origin = this.toolOrigin;
    if (!origin || !requests.length) return [];
    let read = this.#originReads.get(id);
    if (!read) {
      read = this.#readPendingCalls(id, origin).finally(() => this.#originReads.delete(id));
      this.#originReads.set(id, read);
    }
    const pending = await read;
    return requests.map(({ callId, turn, step }) => {
      const call = pending.get(callId);
      if (
        !call ||
        (turn !== undefined && call.turn !== undefined && turn !== call.turn) ||
        (step !== undefined && call.step !== undefined && step !== call.step)
      )
        return 'unknown';
      pending.delete(callId);
      return call.origin;
    });
  }

  async listMessages(
    id: string,
    offset: number,
    limit: number,
    signal?: AbortSignal,
    recovery = false,
    connection?: PinnedConnection,
  ): Promise<{ items: any[]; total: number; offset: number }> {
    signal?.throwIfAborted();
    const page = await this.#store.listMessages(id, { offset, limit, signal, recovery }, connection);
    signal?.throwIfAborted();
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

  async head(
    id: string,
    signal?: AbortSignal,
    options?: { identity?: SessionIdentity; connection?: PinnedConnection },
  ): Promise<SessionHead>;
  async head(
    id: string,
    signal: AbortSignal | undefined,
    options: { allowMissing: true; connection?: PinnedConnection },
  ): Promise<SessionHead | undefined>;
  async head(
    id: string,
    signal?: AbortSignal,
    {
      allowMissing = false,
      identity,
      connection,
    }: { allowMissing?: boolean; identity?: SessionIdentity; connection?: PinnedConnection } = {},
  ): Promise<SessionHead | undefined> {
    let session: any;
    try {
      session = await this.#store.getSession(id, signal, connection);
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
    signal?.throwIfAborted();
    if (session?.id !== id) throw new Error('AgentArts returned a different session ID');
    if ((session.meta as SessionHead['meta'])?.harness?.storage !== MESSAGE_STORAGE) {
      throw new Error('Session is not an AgentArts runtime message Session');
    }
    if ((session.meta as SessionHead['meta'])!.harness!.format !== this.#codec.format) {
      throw new Error('Unsupported AgentArts runtime format');
    }
    // Even the count probe fetches the first message. Check ownership first.
    if (this.identities?.mode === 'provider') {
      const bound = identity ?? (await this.identities.resolveWriter(id));
      this.identities.assertOwnership(session, bound, id);
    }
    const { total } = await this.listMessages(id, 0, 1, signal, false, connection);
    return { ...session, next_seq: total, revision: String(total) };
  }

  async *iterEvents(
    id: string,
    options: IterEventsOptions = {},
    connection?: PinnedConnection,
  ): AsyncGenerator<DecodedJournalEvent> {
    const {
      type,
      start_seq: start = 0,
      end_seq,
      limit = MESSAGE_LIMIT,
      signal,
      snapshot,
    } = options;
    const session = snapshot ?? (await this.head(id, signal, { connection }));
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
      const page = await this.listMessages(id, offset, size, signal, false, connection);
      if (page.total < end || !page.items.length || page.items.length > size) {
        throw new Error('Missing AgentArts message page');
      }
      for (const row of page.items) {
        if (
          this.identities?.mode === 'provider' &&
          (row.actor_id !== undefined || row.assistant_id !== undefined)
        ) {
          this.identities.assertOwnership(
            row,
            {
              actorId: session.actor_id ?? session.actorId,
              assistantId: session.assistant_id ?? session.assistantId,
            },
            id,
          );
        }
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
    connection?: PinnedConnection,
  ): Promise<DecodedJournalEvent[]> {
    if (length === 0 || (snapshot && offset >= snapshot.next_seq)) return [];
    const end =
      snapshot === undefined
        ? undefined
        : Math.min(snapshot.next_seq, length === undefined ? snapshot.next_seq : offset + length);
    const rows: DecodedJournalEvent[] = [];
    for await (const event of this.iterEvents(
      id,
      {
        start_seq: offset,
        end_seq: end,
        limit: Math.min(1000, length ?? 1000),
        signal,
        snapshot,
      },
      connection,
    )) {
      rows.push(event);
      if (length !== undefined && rows.length === length) break;
    }
    return rows;
  }

  async recoverReceipt(
    id: string,
    records: DshEvent[],
    start: number,
    expected?: boolean[],
    identity?: SessionIdentity,
    connection?: PinnedConnection,
  ): Promise<{ events: DecodedJournalEvent[] }> {
    // The batch fits in one ordered page. Serialize recovery across sessions
    // and give the probe a single HTTP attempt, independent of the POST budget.
    const previous = this.#recoveryTail;
    let release!: () => void;
    this.#recoveryTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    let page: { items: any[]; total: number; offset: number };
    try {
      page = await this.listMessages(id, start, records.length, undefined, true, connection);
    } finally {
      release();
    }
    const messages = page.items;
    if (page.total < start + records.length || messages.length !== records.length) {
      throw new Error('Incomplete AgentArts recovery page');
    }
    return this.verifyReceipt(
      { count: records.length, messages },
      records,
      start,
      expected,
      identity,
    );
  }

  verifyReceipt(
    receipt: AppendReceipt,
    records: DshEvent[],
    start: number,
    expected?: boolean[],
    identity?: SessionIdentity,
  ): { events: DecodedJournalEvent[] } {
    const result = this.readReceipt(receipt, start, records.length, expected, identity);
    if (
      result.events.some(
        (event, index) =>
          event.type !== records[index]!.type ||
          !isDeepStrictEqual(event.payload, records[index]!.payload),
      )
    ) {
      throw positionConflict(start);
    }
    return result;
  }

  async appendMessages(
    id: string,
    records: DshEvent[],
    start: number,
    batchId: string,
    encoded?: MessageRow[],
    identity?: SessionIdentity,
    connection?: PinnedConnection,
  ): Promise<{ events: DecodedJournalEvent[] }> {
    const checkIdentity = () => this.identities?.assertStaticBinding(id, identity);
    checkIdentity();
    const body = this.messageBatch(records, start, batchId, encoded, identity);
    // The request's own rows are the per-row booleans every receipt and range
    // lookup must reproduce exactly, including across retries of this batch.
    const expected = (body.messages as MessageRow[]).map((message) => message.skip_extract);
    try {
      const receipt = await this.#store.appendMessages(id, body, checkIdentity, connection);
      return this.verifyReceipt(receipt, records, start, expected, identity);
    } catch (error) {
      if (
        error instanceof SessionIdentityError ||
        (error instanceof SessionStoreError &&
          !['conflict', 'duplicate_message', 'unavailable'].includes(error.kind))
      )
        throw error;
      if (
        (error as SessionStoreError).retryAt !== undefined &&
        (error as SessionStoreError).retryAt! > Date.now()
      )
        throw error;
      // Reconcile an earlier commit at the original position without retrying at a newer tail.
      try {
        return await this.recoverReceipt(id, records, start, expected, identity, connection);
      } catch (lookup) {
        if (
          (lookup as SessionStoreError)?.kind === 'conflict' ||
          ((lookup as SessionStoreError)?.kind === 'unavailable' &&
            ['conflict', 'duplicate_message'].includes((error as SessionStoreError)?.kind ?? ''))
        ) {
          throw lookup;
        }
        throw error;
      }
    }
  }

  async forkSession(
    id: string,
    { id: target, meta }: { id?: string; meta?: Record<string, unknown> } = {},
  ): Promise<SessionHead> {
    if (!target) throw new Error('AgentArts fork requires a distinct target ID');
    return (await this.#fork(id, target, meta)).session;
  }

  /**
   * Copy one stored Session under a new id. Provider mode resolves the
   * destination's own binding — an unbound SDK-generated target inherits the
   * source's — and refuses unless the source is owned by that same actor, so
   * a fork never crosses platform users.
   */
  async #fork(
    id: string,
    target: string,
    meta?: Record<string, unknown>,
  ): Promise<{ session: SessionHead; identity?: SessionIdentity }> {
    if (!target || id === target) throw new Error('AgentArts fork requires a distinct target ID');
    // Pin before the first parent read: the source head, the history pages,
    // the child create and the final verification must all observe one
    // backend. Capturing after the reads would let a switch mid-pagination
    // write the parent's history (read from A) into a child on B.
    const connection = this.#store.captureConnection?.();
    const source = await this.head(id, undefined, { connection });
    const format = harnessMetadata(source);
    const identity = await this.#resolveWriterIdentity(target, id);
    if (identity) this.identities?.assertOwnership(source, identity, id);
    const records = await this.records(id, 0, undefined, undefined, source, connection);
    const header =
      (meta?.harness as { header?: Record<string, unknown> } | undefined)?.header ??
      ({ ...format.header, id: target } as Record<string, unknown>);
    const writer = await this.create(
      target,
      format.format,
      header,
      {
        meta: meta ?? (source.meta as Record<string, unknown> | undefined),
        inherited_event_count: format.inherited_event_count,
        records: records.map(eventInput),
      },
      { identity, connection },
    );
    await writer.close();
    return { session: await this.head(target, undefined, { identity, connection }), identity };
  }
}

// One serial write line per Session. A single request is in flight at most;
// each batch is cut from whatever is queued when a send starts, so events that
// arrive in one tick or while a request is pending coalesce, and a large array
// is split at the 100-record and 2 MiB request limits.
class AppendQueue {
  #journal: SessionJournal;
  #entries: QueueEntry[] = [];
  #pendingRecords = 0;
  #pendingBytes = 0;
  #overflow?: SessionStoreError;
  #unit?: BatchUnit;
  #driving = false;
  #scheduled = false;
  #timer?: ReturnType<typeof setTimeout>;
  #paused?: SessionStoreError & { retryAt?: number };
  #waiters: Array<{ target: number; resolve: () => void; reject: (error: unknown) => void }> = [];
  #ordinal = 0;
  #confirmed = 0;
  #line: number;
  #failed = false;

  id: string;
  session: SessionHead;
  /**
   * The fixed platform identity of this writer, resolved once at create/open
   * and stamped on every row this queue sends. Undefined keeps the codec's
   * own (static or identity-free) stamping.
   */
  identity?: SessionIdentity;
  /**
   * The connection the Session was created under, captured before the first
   * request of the creation and carried out to the handle: a deferred seed
   * and its failure cleanup belong to that backend, not to whatever
   * connection is live when the handle is constructed. Opened (not created)
   * writers leave this undefined and pin per operation.
   */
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
    // Snapshot the connection with the event itself — before any batching
    // window, credential await or retry, and BEFORE reserving queue capacity —
    // so the records can only ever be delivered to the backend that was live
    // when the caller accepted them, and a failed capture (an invalid live
    // endpoint) leaves the pending-record and pending-byte budgets untouched:
    // the same handle must stay usable after the address is corrected.
    const connection = this.#journal.captureConnection();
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
    connection: PinnedConnection | undefined = this.#journal.captureConnection(),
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
    // Reserve queue capacity and capture the event synchronously. A pending
    // provider lookup must be covered by read/flush/close and the same limits
    // as an ordinary append, even if the session is disposed in this tick.
    const identities = this.#journal.identities;
    if (
      identities?.mode === 'provider' &&
      entry.allowExtraction &&
      entry.records?.some((record) => this.#journal.extractFor(record.payload.type))
    ) {
      entry.identityCheck = identities.allowExtraction(this.id, this.identity).then((allowed) => {
        entry.allowExtraction = allowed;
        entry.identityCheck = undefined;
      });
    }
    // Unresolved tool-result origins (RFC 0004) resolve inside the queue: the
    // verdicts latch on the entry before any batch is cut, so batch splits,
    // receipts and retries all share one answer, and flush/read/close wait
    // for it like any other pending write. One shared bounded lookup covers
    // every unknown callId of this batch; failures keep the conservative
    // 'unknown' (persist, skip extraction).
    if (spec.originVerdicts) {
      entry.verdicts = [...spec.originVerdicts];
      const indexes: number[] = [];
      const requests: Array<{ callId: string; turn?: unknown; step?: unknown }> = [];
      for (const [index, verdict] of entry.verdicts.entries()) {
        if (verdict !== 'unknown') continue;
        const data = entry.records?.[index]?.payload?.data as
          { message?: { toolCallId?: unknown }; turn?: unknown; step?: unknown } | undefined;
        const callId = data?.message?.toolCallId;
        if (typeof callId === 'string' && callId !== '') {
          indexes.push(index);
          requests.push({ callId, turn: data?.turn, step: data?.step });
        }
      }
      if (requests.length) {
        entry.originCheck = this.#journal
          .lookupToolCalls(this.id, requests)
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
    }
    // A paused line holds the append in order behind its unconfirmed batch and
    // sends nothing until an explicit flush, read or close drives it again.
    if (!this.#paused) this.#schedule();
    return entry.promise;
  }

  // An explicit flush, read or close starts the line within one microtask and
  // cancels a pending window. An ordinary append that finds the line idle arms
  // the batching window instead (a window of 0 keeps the microtask start):
  // everything arriving before the window expires joins one request, so a
  // trickle of events cannot become one request per event. Callers arriving
  // while a window or start is already armed share it.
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
          if (unit.seed || (error as SessionStoreError)?.kind !== 'unavailable') this.fail(error);
          else this.#pause(error as SessionStoreError);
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
    // Ordinary appends may drop skip_extract per this instance's toggle and
    // extract.types whitelist, and per row only with a settled 'foreign'
    // origin verdict (memory-tool and unknown-origin rows stay skipped); seed
    // batches take the seed branch above and always stay skipped.
    // Keep all promises reachable until the entire batch has been encoded.
    // Records accepted under another connection never join this batch: one
    // POST must stay deliverable to a single backend.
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
          entry.allowExtraction &&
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

  // An exhausted unavailable result leaves the batch unconfirmed with its
  // position, key and content. The appends it carries and the flushes waiting
  // on it learn of the failure at once. The appends queued behind them, before
  // or after the pause, stay pending in order: the automatic path stays paused
  // until an explicit flush, read or close.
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
  /**
   * The connection live when the event was accepted. Every batch carrying
   * these records is pinned to it, so a settings switch between acceptance
   * and the batching window refuses the write instead of delivering it to
   * the new backend. `undefined` only merges with other unpinned entries.
   */
  connection?: PinnedConnection;
}

interface QueueEntry extends QueueSpec {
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
): {
  format: string;
  header: Record<string, unknown>;
  inherited_event_count?: number;
  initial_event_count?: number;
} {
  const metadata = session?.meta?.harness as
    { format?: unknown; header?: unknown; initial_event_count?: unknown } | undefined;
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

// Re-export for the session persistence layer and tests; messageId rounds out
// the codec surface the journal validates rows against.
export { messageId };
export type { RowHarnessMeta };
