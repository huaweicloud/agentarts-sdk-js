import { randomUUID } from 'node:crypto';
import {
  SessionPersistence,
  SessionPersistenceRevision,
  assertContiguous,
  assertStoredId,
  assertVersion,
  materializeAppendBatch,
  materializeCreateHeader,
  validateStoredEvents,
  SessionAlreadyExistsError,
  SessionAlreadyOwnedError,
  SessionPersistenceNotFoundError,
  SessionReadOnlyError,
  SessionHandleClosedError,
  type SessionAccess,
  type SessionHandle,
  type SessionHandleReadResult,
  type SessionPersistenceCreateOptions,
  type SessionPersistenceSnapshot,
} from '@deepseek-ai/dsh-session-persistence';
import {
  SessionId,
  SessionLogOffset,
  type SessionEvent,
  type SessionHeader,
} from '@deepseek-ai/dsh-session';
import * as dshSessionExports from '@deepseek-ai/dsh-session';
import { HarnessError } from '@deepseek-ai/dsh-llm';

import {
  harnessMetadata,
  SessionSeedPendingError,
  type DshEventBody,
  type JournalRecord,
  type SessionJournal,
} from './journal.js';
import { SessionIdentityError } from '../shared/identity.js';
import type { PinnedConnection } from '../shared/agentarts-memory-client.js';

function persistenceError(id: string, error: unknown): unknown {
  if ((error as { kind?: string })?.kind === 'missing_fork_prefix') {
    return new HarnessError(
      (error as Error).message,
      (error as { code?: string }).code ?? 'SESSION_FORK_PREFIX_NOT_PERSISTED',
    );
  }
  if ((error as { kind?: string })?.kind === 'already_exists')
    return new SessionAlreadyExistsError(SessionId(id));
  if ((error as { kind?: string })?.kind === 'not_found')
    return new SessionPersistenceNotFoundError(SessionId(id));
  return error;
}

function records(events: readonly SessionEvent[]): JournalRecord[] {
  return events.map((event) => ({
    id: 'dsh:' + event.seq,
    type: event.type,
    timestamp: new Date(event.time).toISOString(),
    payload: event as unknown as DshEventBody,
  }));
}

/** The AgentArts-backed implementation of the DSH session persistence interface. */
export class DshSessionPersistence extends SessionPersistence {
  journal: SessionJournal;
  storageNamespace: string;
  handles = new Set<DshSessionHandle>();
  writers = new Map<string, DshSessionHandle | null>();
  disposing = false;

  constructor(ctx: any, journal: SessionJournal) {
    super(ctx);
    this.journal = journal;
    this.storageNamespace = journal.storageNamespace;
    ctx.on('session/event', (session: { id: string }, event: SessionEvent) => {
      const handle = this.writers.get(session.id);
      if (handle && !handle.closed) {
        handle
          .appendLive(event)
          .catch((error: unknown) =>
            ctx.logger.error(`Session persistence failed for ${session.id}: ${error}`),
          );
      }
    });
    ctx.on('session/flush', (session: { id: string }) =>
      this.writers.get(session.id)?.waitForDurability(),
    );
    ctx.on('session/disposed', (session: { id: string }) => {
      const handle = this.writers.get(session.id);
      if (handle) {
        handle
          .close()
          .catch((error: unknown) =>
            ctx.logger.error(`Session close failed for ${session.id}: ${error}`),
          );
      }
    });
    ctx.effect(() => async () => {
      this.disposing = true;
      const results = await Promise.allSettled([...this.handles].map((h) => h.close()));
      const errors = results
        .filter((r) => r.status === 'rejected')
        .map((r) => (r as PromiseRejectedResult).reason);
      if (errors.length) throw new AggregateError(errors, 'Session persistence disposal failed');
    });
  }

  async create(
    header: SessionHeader,
    options: SessionPersistenceCreateOptions = {},
  ): Promise<DshSessionHandle> {
    options.signal?.throwIfAborted();
    const meta = materializeCreateHeader(header);
    assertVersion(meta);
    const inherited = SessionLogOffset(options.inheritedEventCount ?? 0);
    const parent = options.parentSource;
    const deferredSeed = meta.isSeeded && !parent;
    const events = parent ? materializeAppendBatch(parent.events) : [];
    if (!deferredSeed) {
      // DSH 0.2.3 moved session construction out of dsh-session and exports log validation there.
      // checkSessionLog is resolved at runtime: a static named import would make this module
      // fail to load on DSH 0.2.2, which does not export it yet.
      const SessionCtor = (
        dshSessionExports as { Session?: { create(...args: unknown[]): unknown } }
      ).Session;
      const checkLog = (
        dshSessionExports as unknown as {
          checkSessionLog?: (
            id: unknown,
            header: unknown,
            events: readonly unknown[],
            inherited: unknown,
            mode: string,
          ) => void;
        }
      ).checkSessionLog;
      if (SessionCtor) SessionCtor.create(meta.id, events, meta, inherited);
      else if (checkLog) checkLog(meta.id, meta, events, inherited, 'snapshot');
      else throw new Error('No session log validator available in @deepseek-ai/dsh-session');
    }
    const seed: Record<string, unknown> = { inherited_event_count: inherited };
    if (deferredSeed) seed.initial_event_count = inherited + 1;
    if (parent) {
      if (
        !Number.isSafeInteger(parent.endSeq) ||
        parent.endSeq < 0 ||
        parent.endSeq > events.length
      ) {
        throw new RangeError('Invalid fork prefix');
      }
      Object.assign(seed, {
        parent_session_id: parent.sessionId,
        parent_end_seq: parent.endSeq,
        records: records(events.slice(parent.endSeq)),
      });
    }
    return this.openWriter(
      meta.id,
      () =>
        this.journal.create(meta.id, 'dsh/v1', meta as unknown as Record<string, unknown>, seed, {
          signal: options.signal,
        }),
      deferredSeed,
    );
  }

  async open(
    id: SessionId,
    access: SessionAccess,
    options: { signal?: AbortSignal } = {},
  ): Promise<DshSessionHandle> {
    options.signal?.throwIfAborted();
    if (access === 'write') return this.openWriter(id, () => this.journal.open(id, options.signal));
    const head = await this.journal.head(id, options.signal, { allowMissing: true });
    if (head === undefined) throw new SessionPersistenceNotFoundError(id);
    return this.track(id, head);
  }

  async openWriter(
    id: SessionId,
    acquire: () => Promise<{ id: string; session: any; close(): Promise<void> }>,
    deferredSeed = false,
  ): Promise<DshSessionHandle> {
    if (this.disposing) throw new Error('DSH session persistence is closing');
    if (this.writers.has(id)) throw new SessionAlreadyOwnedError(id);
    // Reserve before the first await and retain ownership until close has drained.
    this.writers.set(id, null);
    let writer: { id: string; session: any; close(): Promise<void> } | undefined;
    try {
      writer = await acquire();
      return this.track(id, writer.session, writer, deferredSeed);
    } catch (error) {
      await writer?.close();
      throw persistenceError(id, error);
    } finally {
      if (this.writers.get(id) === null) this.writers.delete(id);
    }
  }

  track(id: SessionId, head: any, writer?: any, deferredSeed = false): DshSessionHandle {
    if (this.disposing) throw new Error('DSH session persistence is closing');
    const runtime = harnessMetadata(head, { allowPendingSeed: deferredSeed });
    if (runtime.format !== 'dsh/v1') throw new Error('Unsupported DSH session format');
    assertStoredId(id, runtime.header as unknown as SessionHeader);
    assertVersion(runtime.header as unknown as SessionHeader);
    const handle = new DshSessionHandle(
      this.journal,
      id,
      head,
      runtime,
      writer,
      deferredSeed,
      (closed) => {
        this.handles.delete(closed);
        if (this.writers.get(id) === closed) this.writers.delete(id);
      },
    );
    this.handles.add(handle);
    if (writer) this.writers.set(id, handle);
    return handle;
  }

  async stat(
    id: SessionId,
    options: { signal?: AbortSignal } = {},
  ): Promise<SessionPersistenceSnapshot | undefined> {
    options.signal?.throwIfAborted();
    try {
      const head = await this.journal.head(id, options.signal, { allowMissing: true });
      if (head === undefined) return undefined;
      return {
        header: harnessMetadata(head).header as unknown as SessionHeader,
        revision: SessionPersistenceRevision(head.revision),
        eventCount: head.next_seq,
      };
    } catch (error) {
      if (error instanceof SessionSeedPendingError || error instanceof SessionIdentityError)
        return undefined;
      throw error;
    }
  }

  async forkSession(id: SessionId, target: string = randomUUID()): Promise<DshSessionHandle> {
    return this.openWriter(SessionId(target), () => this.journal.forkRuntimeSession(id, target));
  }

  async list(
    options: { signal?: AbortSignal } = {},
  ): Promise<readonly SessionPersistenceSnapshot[]> {
    const entries: SessionPersistenceSnapshot[] = [];
    try {
      for await (const item of this.journal.listSessions({ signal: options.signal })) {
        const snapshot = await this.stat(SessionId(item.id), options);
        if (snapshot) entries.push(snapshot);
      }
    } catch (error) {
      if (options.signal?.aborted) throw error;
      // The host's workspace activates against this listing and propagates
      // any failure, which would leave the whole session stack — every
      // "new session" included — dead over a remote credential or
      // connectivity fault. Degrade to the rows read so far and report the
      // fault loudly instead: creation, stat and append stay honest, so the
      // same fault still surfaces on the next real operation. A later
      // unknown-session lookup re-lists on demand and recovers the index.
      // `this.ctx` (not a private field): cordis re-prototypes service
      // instances, and private brands do not survive that.
      this.ctx.logger.error(
        `AgentArts session listing failed; the stored-session index is incomplete ` +
          `until the next successful listing: ${error instanceof Error ? error.message : String(error)}`,
      );
      return entries;
    }
    return entries;
  }

  async flush(): Promise<void> {
    const writers = [...this.writers.values()].filter(
      (handle) => handle !== null,
    ) as DshSessionHandle[];
    const results = await Promise.allSettled(writers.map((handle) => handle.waitForDurability()));
    const errors = results
      .filter((r) => r.status === 'rejected')
      .map((r) => (r as PromiseRejectedResult).reason);
    if (errors.length) throw new AggregateError(errors, 'DSH session flush failed');
  }
}

// Runtime feature detection of `dsh-session.Session`, which newer builds export
// only as a runtime value (the type declaration exports it as a type).

class DshSessionHandle implements SessionHandle {
  journal: SessionJournal;
  release: (closed: DshSessionHandle) => void;
  id: SessionId;
  header: SessionHeader;
  inheritedEventCount: SessionLogOffset;
  access: SessionAccess;
  writer?: any;
  deferredSeed: boolean;
  /**
   * The connection the Session was created under, carried out of the creation
   * itself (the writer queue's `connection`), NOT re-read here: the handle is
   * constructed after the create response returns, and the live connection
   * may already have moved to another Space. A deferred seed and its failure
   * cleanup belong to the creation backend: both are pinned to it, so a
   * settings switch cannot write the seed to — or delete the same ID from —
   * a different Space or endpoint. TypeScript-private only: the runtime
   * property must survive host-side prototype surgery on handles.
   */
  private seedConnection: PinnedConnection | undefined;
  closed = false;
  retiring?: Promise<void>;
  lastCount: number;

  constructor(
    journal: SessionJournal,
    id: SessionId,
    head: any,
    runtime: any,
    writer: any,
    deferredSeed: boolean,
    release: (closed: DshSessionHandle) => void,
  ) {
    this.journal = journal;
    this.release = release;
    this.id = id;
    this.header = runtime.header;
    this.inheritedEventCount = SessionLogOffset(runtime.inherited_event_count ?? 0);
    this.access = writer ? 'write' : 'read';
    this.writer = writer;
    this.deferredSeed = deferredSeed;
    this.seedConnection = deferredSeed ? (writer?.connection as PinnedConnection | undefined) : undefined;
    this.lastCount = head.next_seq;
  }

  check(operation: string, write = false): void {
    if (this.closed) throw new SessionHandleClosedError(this.id, operation);
    if (write && this.access !== 'write') throw new SessionReadOnlyError(this.id, operation);
  }

  async read(
    offset = 0,
    length?: number,
    options: { signal?: AbortSignal } = {},
  ): Promise<SessionHandleReadResult> {
    this.check('read');
    options.signal?.throwIfAborted();
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      (length !== undefined && (!Number.isSafeInteger(length) || length < 0))
    ) {
      throw new RangeError('Invalid read range');
    }
    // Cancelling a read must not cancel writes already accepted by the queue.
    // Origin verdicts resolve inside the queue, so a plain flush already
    // covers them.
    await this.#drain();
    options.signal?.throwIfAborted();
    // Pin the whole read — the head lookup and every history page — to the
    // connection live when the read started: a settings switch mid-pagination
    // would otherwise serve page 1 from one Space and page 2 from another,
    // splicing two backends into one history under one contiguity check.
    const connection = this.journal.captureConnection();
    const head = await this.journal.head(this.id, options.signal, { connection });
    harnessMetadata(head);
    if (head.next_seq < this.lastCount) throw new Error('Session log regressed');
    this.lastCount = head.next_seq;
    const raw = await this.journal.records(this.id, offset, length, options.signal, head, connection);
    const events = validateStoredEvents(
      this.header,
      raw.map((r) => r.payload as unknown as SessionEvent),
    );
    assertContiguous(this.id, events, offset);
    options.signal?.throwIfAborted();
    return {
      eventState: 'shared-frozen',
      events,
    } as SessionHandleReadResult;
  }

  async append(
    events: readonly SessionEvent[],
    options: { signal?: AbortSignal } = {},
  ): Promise<void> {
    return this.#append(events, options, false);
  }

  /** One live event from the `session/event` listener; a synchronous failure latches the queue. */
  async appendLive(event: SessionEvent, allowExtraction = true): Promise<void> {
    return this.#append([event], {}, true, allowExtraction);
  }

  /**
   * Classify one batch's records for extraction (RFC 0004). Memory-tool calls
   * and results — identified by exact registered name, plugin marker or call
   * association — are never extractable; an unverifiable origin keeps the row
   * but skips extraction. The classification itself is synchronous; unknown
   * origins resolve through one bounded committed-range lookup that the queue
   * drives and waits for like any pending write.
   */
  #classify(batch: SessionEvent[]): string[] {
    const origin = this.journal.toolOrigin;
    if (!origin) return batch.map(() => 'foreign');
    return batch.map((event) =>
      origin.classify(this.id, {
        type: event.type,
        payload: event as unknown as { type: string; data?: Record<string, unknown> },
      }),
    );
  }

  async #append(
    events: readonly SessionEvent[],
    options: { signal?: AbortSignal },
    live: boolean,
    allowExtraction = true,
  ): Promise<void> {
    this.check('append', true);
    options.signal?.throwIfAborted();
    let batch: SessionEvent[];
    try {
      batch = validateStoredEvents(this.header, [...materializeAppendBatch(events)]);
      if (!batch.length) return;
      assertContiguous(this.id, batch, batch[0].seq);
    } catch (error) {
      // Record synchronous listener failures before a same-turn flush can run.
      if (live) this.writer.fail(error);
      throw persistenceError(this.id, error);
    }
    if (this.deferredSeed) return this.#appendSeed(batch, options);
    let pending: Promise<{ events: unknown[] }>;
    try {
      // Everything before the enqueue is synchronous, so the batch reserves
      // the queue's capacity and snapshots the identity at event reception —
      // an origin lookup can no longer delay either (and its wait cannot
      // bypass the 2048-record / 16 MiB backlog limits). Rows the whitelist
      // never selects need no remote verdict at all.
      const classified = this.#classify(batch);
      const verdicts = this.journal.extractFor('tool/result')
        ? classified
        : classified.map((verdict) => (verdict === 'unknown' ? 'foreign' : verdict));
      pending = this.writer.append(
        records(batch),
        batch[0].seq,
        undefined,
        options.signal,
        allowExtraction,
        verdicts,
      );
    } catch (error) {
      if (live) this.writer.fail(error);
      throw persistenceError(this.id, error);
    }
    try {
      await pending;
    } catch (error) {
      throw persistenceError(this.id, error);
    }
  }

  async #appendSeed(batch: SessionEvent[], options: { signal?: AbortSignal }): Promise<void> {
    const marker = batch[this.inheritedEventCount];
    if (
      batch[0].seq !== 0 ||
      marker?.type !== 'session/end-seed' ||
      (marker as unknown as { data?: { inherited?: boolean } })?.data?.inherited !== true
    ) {
      throw new Error('Missing initial inherited Session history');
    }
    try {
      // The whole inherited history is one durable operation, so a flush taken
      // mid-seed waits for every batch instead of the first one that landed.
      // It stays on the backend the Session was created under.
      await this.writer.appendAll(
        [...this.journal.batches(records(batch), this.writer.identity)],
        batch[0].seq,
        options.signal,
        this.seedConnection,
      );
    } catch (error) {
      await this.retire(error);
      throw persistenceError(this.id, error);
    }
    this.deferredSeed = false;
  }

  async flush(options: { signal?: AbortSignal } = {}): Promise<void> {
    this.check('flush', true);
    options.signal?.throwIfAborted();
    try {
      await this.#drain();
    } catch (error) {
      throw persistenceError(this.id, error);
    }
  }

  /** Drain the queue: origin verdicts and identity checks resolve inside it. */
  async #drain(): Promise<void> {
    await this.writer?.flush();
  }
  waitForDurability(): Promise<void> {
    return this.retiring ?? this.flush();
  }

  // Retain exclusive ownership through cleanup, including when close races
  // with a failed append. Both callers observe the same terminal result.
  retire(failure?: unknown): Promise<void> {
    if (!this.retiring) {
      this.closed = true;
      this.retiring = this.finalize(failure);
      // Retirement is also reached from fire-and-forget listeners; never leave
      // its rejection unobserved.
      this.retiring.catch(() => {});
    }
    return this.retiring;
  }

  async finalize(failure?: unknown): Promise<void> {
    try {
      try {
        // Origin verdicts and identity checks resolve inside the queue, so the
        // close flush already waits for events this handle accepted.
        await this.writer?.close();
      } catch (error) {
        failure ??= error;
      }
      // Check after draining: a seed that committed must never be removed.
      // The cleanup stays pinned to the backend the Session was created under.
      if (this.deferredSeed)
        await this.journal.removeSeed(this.id, failure, this.seedConnection);
      if (failure !== undefined) throw persistenceError(this.id, failure);
    } finally {
      this.release(this);
    }
  }

  async close(): Promise<void> {
    return this.retire();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}
