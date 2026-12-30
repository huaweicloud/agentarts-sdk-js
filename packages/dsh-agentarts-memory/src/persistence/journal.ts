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
import { MemoryNamespaceSwitchError, type PinnedConnection } from '../shared/agentarts-memory-client.js';
import type { DecodedEvent, DshCodec, DshEvent } from './message-codec.js';
import { AppendQueue, MESSAGE_LIMIT, MESSAGE_BATCH_BYTES } from './append-queue.js';
import { pluginSource, type BuildSource } from './session-source.js';

/** `meta.harness.storage` marker of Sessions owned by this store. */
const MESSAGE_STORAGE = 'messages/v1';
// The idle batching window: an append that finds the line idle waits this
// long before the first send, so a trickle of events coalesces into fewer
// requests. An explicit flush, read or close starts immediately.
const APPEND_DEBOUNCE_MS = 10;

export { EXTRACT_EVENT_TYPES };

/** Constructor options of {@link SessionJournal}. */
export interface JournalOptions {
  /** Whether ordinary appends may drop skip_extract: fixed or live (volatile). */
  extractEnabled?: boolean | (() => boolean);
  /** The selected event-type whitelist; unset means all of {@link EXTRACT_EVENT_TYPES}. */
  extractTypes?: readonly string[] | (() => readonly string[] | undefined);
  /** Idle batching window in ms; 0 restores the microtask start. Test knob. */
  appendDebounceMs?: number;
  /** Version and optional commit of the DSH host that creates the session. */
  hostSource?: BuildSource;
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
  }, connection?: PinnedConnection): Promise<{ items: any[] }>;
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

/** The cache key of one session's shared origin look-back read. */
function connectionKey(id: string, connection: PinnedConnection): string {
  return JSON.stringify([id, connection.target.endpoint.origin, connection.target.space, connection.authentication]);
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

/** Additional checks for a model-facing history read in one workspace. */
export interface HistoryReadAccess {
  connection: PinnedConnection;
  identity: MemoryIdentity;
  cwd: string;
}

export class SessionHistoryUnavailableError extends Error {
  constructor() {
    super('The source session is unavailable for history reads');
    this.name = 'SessionHistoryUnavailableError';
  }
}

interface HeadOptions {
  allowMissing?: boolean;
  connection?: PinnedConnection;
  history?: HistoryReadAccess;
  identity?: SessionIdentity;
  listed?: SessionHead;
  verifyAccess?: boolean;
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
  /**
   * DSH 0.4 fork contract: awaited before the fork parent's stored log is read,
   * so an open parent writer in this process stores its accepted events first.
   */
  waitForParent?: (parentId: string) => Promise<void>;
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
  /**
   * Validate the complete assembled child log (parent prefix + seed records)
   * before any child row is stored. Only the continuation input needs this:
   * its events arrive as a suffix, so their contiguity and envelope can be
   * checked only once the prefix is known. Receives the assembled journal
   * records; each record's `payload` is the flat DSH session event.
   */
  validateLog?: (events: DshEvent[]) => void;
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
  #hostSource: BuildSource;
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
      hostSource = { version: null },
    }: JournalOptions = {},
  ) {
    this.storageNamespace = store.storageNamespace;
    this.#store = store;
    this.#codec = codec;
    this.#hostSource = { ...hostSource };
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
    { signal, identity: given, connection: givenConnection, waitForParent }: CreateOptions = {},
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
      // DSH 0.4 fork contract: this process's open parent writer stores its
      // accepted events before the parent's stored log is read.
      if (waitForParent) await waitForParent(seed.parent_session_id);
      signal?.throwIfAborted();
      let source: SessionHead;
      try {
        source = await this.head(seed.parent_session_id, signal, { connection });
      } catch (error) {
        // A missing parent is a not-found pointing at the parent; only a
        // parent that exists with fewer than `endSeq` stored events refuses
        // the fork prefix.
        if ((error as SessionStoreError)?.kind !== 'not_found') throw error;
        const parentMissing = new SessionStoreError(
          'not_found',
          `Parent session "${seed.parent_session_id}" is not stored`,
          { code: 'AgentArts.01020005' },
        );
        (parentMissing as SessionStoreError & { forkParent?: string }).forkParent =
          seed.parent_session_id;
        throw parentMissing;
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
      // No duplicate copy: the parent prefix and the child's own rows are one
      // concatenated seed written once through the append queue.
      records = [...prefix.map(eventInput), ...records];
      // Continuation input: the complete log exists only now, so its
      // validation also runs only now, before any child byte is stored.
      seed.validateLog?.(records);
    }
    const harness = this.storageMetadata({
      format,
      source: { plugin: { ...pluginSource }, host: { ...this.#hostSource } },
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
    const connection = this.captureConnection();
    const identity = await this.#resolveWriterIdentity(id);
    const session = await this.head(id, signal, { identity, connection });
    harnessMetadata(session);
    return new AppendQueue(this, id, session, identity, connection);
  }

  async *listSessions({
    pageSize = MESSAGE_LIMIT,
    signal,
    connection = this.captureConnection(),
  }: { pageSize?: number; signal?: AbortSignal; connection?: PinnedConnection } = {}): AsyncGenerator<SessionHead> {
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > MESSAGE_LIMIT) {
      throw new RangeError('Invalid session directory page size');
    }
    for (let offset = 0; ; offset += pageSize) {
      const { items } = await this.#store.listSessions({ limit: pageSize, offset, signal }, connection);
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

  /** Rebind only authentication. An existing handle always keeps its original target. */
  captureConnection(bound?: PinnedConnection): PinnedConnection | undefined {
    const current = this.#store.captureConnection?.();
    if (bound && (bound.target.space !== current?.target.space ||
        bound.target.endpoint.origin !== current.target.endpoint.origin)) {
      throw new MemoryNamespaceSwitchError();
    }
    return current;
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
  // could have reused the same id while the read was in flight. The read is
  // pinned per connection: two entries accepted under different connections
  // never share a scan, because the same session ID on another backend is a
  // different history. Rows without the writer's actor/assistant never match,
  // so a foreign backend's history cannot decide this writer's verdicts.
  #originReads = new Map<string, Promise<Map<string, PendingToolCall>>>();

  async #readPendingCalls(
    id: string,
    origin: MemoryToolOrigin,
    identity?: SessionIdentity,
    connection?: PinnedConnection,
  ): Promise<Map<string, PendingToolCall>> {
    const pending = new Map<string, PendingToolCall>();
    const signal = AbortSignal.timeout(5000);
    const { total } = await this.listMessages(id, 0, 1, signal, true, connection);
    const start = Math.max(0, total - SessionJournal.ORIGIN_LOOKUP_ROWS);
    for (let offset = start; offset < total; offset += MESSAGE_LIMIT) {
      const count = Math.min(MESSAGE_LIMIT, total - offset);
      const page = await this.listMessages(id, offset, count, signal, true, connection);
      // A gap or undecodable result could hide a completed call. Discard
      // the whole scan rather than assigning an older call to a new result.
      // In provider mode a foreign row is a foreign history even when it
      // decodes: the scan answers this writer's verdicts only.
      const { events } = identity
        ? this.readReceipt({ count, messages: page.items }, offset, count, undefined, identity)
        : this.readReceipt({ count, messages: page.items }, offset, count);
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
    connection?: PinnedConnection,
    identity?: SessionIdentity,
  ): Promise<OriginVerdict[]> {
    const origin = this.toolOrigin;
    if (!origin || !requests.length) return [];
    // Same key the append queue batches on: session + connection. A failed
    // read leaves nothing cached, so the retry answers conservatively.
    const key = connection ? connectionKey(id, connection) : id;
    let read = this.#originReads.get(key);
    if (!read) {
      read = this.#readPendingCalls(id, origin, identity, connection).finally(() =>
        this.#originReads.delete(key),
      );
      this.#originReads.set(key, read);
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
    options?: HeadOptions & { allowMissing?: false },
  ): Promise<SessionHead>;
  async head(
    id: string,
    signal: AbortSignal | undefined,
    options: HeadOptions & { allowMissing: true },
  ): Promise<SessionHead | undefined>;
  async head(
    id: string,
    signal?: AbortSignal,
    {
      allowMissing = false,
      identity,
      listed,
      verifyAccess = false,
      history,
      connection = history?.connection ?? this.captureConnection(),
    }: HeadOptions = {},
  ): Promise<SessionHead | undefined> {
    const complete = !history && listed?.meta?.harness?.header &&
      (this.identities?.mode !== 'provider' || (listed.actor_id && listed.assistant_id));
    let session: SessionHead;
    try {
      session = complete ? listed! : await this.#store.getSession(id, signal, connection);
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
    let probeOffset = 0;
    if (history) {
      const harness = session?.meta?.harness;
      const header = harness?.header as {
        id?: unknown; cwd?: unknown; createdAt?: unknown; isSeeded?: unknown;
      } | undefined;
      const inherited = harness?.inherited_event_count ?? (header?.isSeeded ? undefined : 0);
      if (
        session?.id !== id ||
        session.space_id !== history.connection.target.space ||
        harness?.storage !== MESSAGE_STORAGE ||
        harness.format !== this.#codec.format ||
        header?.id !== id ||
        header.cwd !== history.cwd ||
        typeof header.createdAt !== 'number' ||
        !Number.isSafeInteger(header.createdAt) ||
        header.createdAt < 0 ||
        typeof header.isSeeded !== 'boolean' ||
        typeof inherited !== 'number' ||
        !Number.isSafeInteger(inherited) ||
        inherited < 0 ||
        (inherited !== 0 && !header.isSeeded) ||
        !this.identities
      ) throw new SessionHistoryUnavailableError();
      // Even the count probe avoids reading a fork's inherited prefix.
      probeOffset = inherited;
      this.identities.assertOwnership(session, history.identity, id, true);
      if (!(await this.identities.confirmBinding(id, history.identity)))
        throw new SessionHistoryUnavailableError();
    }
    if (session?.id !== id) throw new Error('AgentArts returned a different session ID');
    if (session.meta?.harness?.storage !== MESSAGE_STORAGE) {
      throw new Error('Session is not an AgentArts runtime message Session');
    }
    if (session.meta.harness.format !== this.#codec.format) {
      throw new Error('Unsupported AgentArts runtime format');
    }
    // Credential rotation requires a positive owner match even in static mode.
    if (!history && this.identities && (verifyAccess || this.identities.mode === 'provider')) {
      const bound = identity ?? (await this.identities.resolveWriter(id));
      this.identities.assertOwnership(session, bound, id, true);
    }
    const { total, items } = await this.listMessages(
      id, probeOffset, 1, signal, verifyAccess, connection,
    );
    if (total < probeOffset) throw new SessionHistoryUnavailableError();
    if (items.length !== Number(total > probeOffset) ||
        (items.length && items[0]?.seq !== probeOffset + 1))
      throw new Error('Invalid AgentArts message count probe');
    if (verifyAccess && items.length && identity) {
      this.identities?.assertOwnership(items[0], identity, id, true);
      this.#codec.decodeMessage(items[0]);
    }
    return { ...session, next_seq: total, revision: String(total) };
  }

  /** Fetch only covering pages, validating ownership and the physical position of every row. */
  async records(
    id: string,
    offset = 0,
    length?: number,
    signal?: AbortSignal,
    snapshot?: SessionHead,
    connection = this.captureConnection(),
    history?: HistoryReadAccess,
  ): Promise<DecodedJournalEvent[]> {
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(offset) || offset < 0 ||
        (length !== undefined && (!Number.isSafeInteger(length) || length < 0)))
      throw new RangeError('Invalid AgentArts message read range');
    if (length === 0) return [];
    const session = snapshot ?? await this.head(id, signal, { connection });
    if (session.id !== id) throw new Error('Session snapshot belongs to a different session');
    harnessMetadata(session);
    const end = length === undefined ? session.next_seq : Math.min(session.next_seq, offset + length);
    const owner = {
      actorId: session.actor_id ?? session.actorId,
      assistantId: session.assistant_id ?? session.assistantId,
    };
    const rows: DecodedJournalEvent[] = [];
    while (offset < end) {
      const limit = Math.min(MESSAGE_LIMIT, end - offset);
      const { items, total } = await this.listMessages(id, offset, limit, signal, false, connection);
      if (total < end || !items.length || items.length > limit)
        throw new Error('Missing AgentArts message page');
      if (history || this.identities?.mode === 'provider') {
        for (const row of items) {
          if (history && (
            !row ||
            (row.space_id !== undefined && row.space_id !== history.connection.target.space) ||
            (row.session_id !== undefined && row.session_id !== id) ||
            harnessMeta(row)?.codec !== this.#codec.format
          )) throw new SessionHistoryUnavailableError();
          if (row.actor_id !== undefined || row.assistant_id !== undefined ||
              (history && (row.actorId !== undefined || row.assistantId !== undefined)))
            this.identities?.assertOwnership(row, history?.identity ?? owner, id, true);
        }
      }
      const receipt = { count: items.length, messages: items };
      rows.push(...this.readReceipt(receipt, offset, items.length).events);
      offset += items.length;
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

  /** The fork reads and copies the source under a single connection and owner. */
  async forkRuntimeSession(id: string, target: string = randomUUID()): Promise<AppendQueue> {
    if (!target || id === target) throw new Error('AgentArts fork requires a distinct target ID');
    const connection = this.#store.captureConnection?.();
    const source = await this.head(id, undefined, { connection });
    const format = harnessMetadata(source);
    const identity = await this.#resolveWriterIdentity(target, id);
    if (identity) this.identities?.assertOwnership(source, identity, id);
    const records = await this.records(id, 0, undefined, undefined, source, connection);
    return this.create(
      target,
      format.format,
      { ...format.header, id: target },
      {
        meta: source.meta,
        inherited_event_count: format.inherited_event_count,
        records: records.map(eventInput),
      },
      { identity, connection },
    );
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
