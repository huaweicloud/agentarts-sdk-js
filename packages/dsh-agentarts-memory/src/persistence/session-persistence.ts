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
    for await (const item of this.journal.listSessions({ signal: options.signal })) {
      const snapshot = await this.stat(SessionId(item.id), options);
      if (snapshot) entries.push(snapshot);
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
  closed = false;
  retiring?: Promise<void>;
  lastCount: number;
  /**
   * The classify-and-enqueue chain of in-flight appends that needed an origin
   * lookup (RFC 0004): `undefined` when idle — the common path classifies
   * synchronously and never touches it. Durability and reads wait for the
   * chain before flushing the queue.
   */
  serializing?: Promise<void>;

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
    // Cancelling a read must not cancel writes already accepted by the queue,
    // and must first let any in-flight classification finish enqueueing.
    await this.#drain();
    options.signal?.throwIfAborted();
    const head = await this.journal.head(this.id, options.signal);
    harnessMetadata(head);
    if (head.next_seq < this.lastCount) throw new Error('Session log regressed');
    this.lastCount = head.next_seq;
    const raw = await this.journal.records(this.id, offset, length, options.signal, head);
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
   * Classify one batch's records for extraction (RFC 0004) and group them
   * into contiguous runs of equal eligibility. Memory-tool calls and results —
   * identified by exact registered name, plugin marker or call association —
   * are never extractable; an unverifiable origin keeps the row but skips
   * extraction. The classification itself is synchronous; only unknown
   * origins await the journal's bounded committed-range lookup.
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

  /** Group verdicts into contiguous runs of equal extraction eligibility. */
  #runsOf(
    batch: SessionEvent[],
    verdicts: string[],
  ): Array<{ start: number; count: number; extractable: boolean }> {
    const runs: Array<{ start: number; count: number; extractable: boolean }> = [];
    for (let start = 0; start < verdicts.length;) {
      let end = start;
      while (end < verdicts.length && verdicts[end] === verdicts[start]) end++;
      runs.push({ start, count: end - start, extractable: verdicts[start] === 'foreign' });
      start = end;
    }
    return runs;
  }

  /** Queue the runs at their own positions; the queue re-merges contiguous ones. */
  #enqueueRuns(
    batch: SessionEvent[],
    runs: Array<{ start: number; count: number; extractable: boolean }>,
    options: { signal?: AbortSignal },
    allowExtraction: boolean,
  ): Promise<void> {
    const pendings: Promise<void>[] = [];
    for (const run of runs) {
      const runEvents = batch.slice(run.start, run.start + run.count);
      pendings.push(
        this.writer.append(
          records(runEvents),
          runEvents[0]!.seq,
          undefined,
          options.signal,
          allowExtraction && run.extractable,
        ),
      );
    }
    return pendings.length === 1 ? pendings[0]! : Promise.all(pendings).then(() => {});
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
    let pending: Promise<void>;
    // Fast path: a fully synchronous classification keeps the enqueue inside
    // the caller's tick, so same-tick events still coalesce into one request.
    // Only an unknown origin (or a busy chain) takes the serialized slow path,
    // where a bounded lookup may await before the enqueue.
    const verdicts = this.#classify(batch);
    if (this.serializing === undefined && !verdicts.includes('unknown')) {
      try {
        pending = this.#enqueueRuns(batch, this.#runsOf(batch, verdicts), options, allowExtraction);
      } catch (error) {
        if (live) this.writer.fail(error);
        throw persistenceError(this.id, error);
      }
    } else {
      const previous = this.serializing;
      let release!: () => void;
      this.serializing = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      try {
        for (const [index, verdict] of verdicts.entries()) {
          if (verdict !== 'unknown') continue;
          const callId = (batch[index]!.data as { message?: { toolCallId?: unknown } })?.message
            ?.toolCallId;
          if (typeof callId === 'string') {
            verdicts[index] = await this.journal.lookupToolCall(this.id, callId);
          }
        }
        pending = this.#enqueueRuns(batch, this.#runsOf(batch, verdicts), options, allowExtraction);
      } catch (error) {
        if (live) this.writer.fail(error);
        throw persistenceError(this.id, error);
      } finally {
        release();
      }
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
      await this.writer.appendAll(
        [...this.journal.batches(records(batch), this.writer.identity)],
        batch[0].seq,
        options.signal,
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

  /** Drain the classify-and-enqueue chain, then the queue itself. */
  async #drain(): Promise<void> {
    await this.serializing;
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
        // Let an in-flight classification finish enqueueing before the close
        // flush: its events were accepted by this handle.
        await this.serializing;
        await this.writer?.close();
      } catch (error) {
        failure ??= error;
      }
      // Check after draining: a seed that committed must never be removed.
      if (this.deferredSeed) await this.journal.removeSeed(this.id, failure);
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
