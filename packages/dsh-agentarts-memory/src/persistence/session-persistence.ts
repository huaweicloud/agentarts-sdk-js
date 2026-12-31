import { isDeepStrictEqual } from 'node:util';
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
  SessionHistoryUnavailableError,
  SessionSeedPendingError,
  type CreateSeed,
  type DshEventBody,
  type HistoryReadAccess,
  type SessionHead,
  type JournalRecord,
  type SessionJournal,
} from './journal.js';
import type { DshEvent } from './message-codec.js';
import { RotationBusyError, type AppendQueue } from './append-queue.js';
import { SessionStoreError } from '../shared/session-store-error.js';
import { StorageHealth } from '../shared/storage-health.js';
import { identityKey, SessionIdentityError, type MemoryIdentity } from '../shared/identity.js';
import { MemoryNamespaceSwitchError, sameConnection, type PinnedConnection } from '../shared/agentarts-memory-client.js';
import type { OriginVerdict } from '../memory/tool-origin.js';

function persistenceError(id: string, error: unknown): unknown {
  if ((error as { kind?: string })?.kind === 'missing_fork_prefix') {
    return new HarnessError(
      (error as Error).message,
      (error as { code?: string }).code ?? 'SESSION_FORK_PREFIX_NOT_PERSISTED',
    );
  }
  if ((error as { kind?: string })?.kind === 'already_exists')
    return new SessionAlreadyExistsError(SessionId(id));
  if ((error as { kind?: string; forkParent?: string })?.kind === 'not_found') {
    // A fork parent that does not exist is a not-found pointing at the parent
    // id; a plain not-found of the child keeps the child id.
    return new SessionPersistenceNotFoundError(
      SessionId((error as { forkParent?: string }).forkParent ?? id),
    );
  }
  return error;
}

function failureCategory(error: unknown): string {
  if (error instanceof SessionStoreError)
    return error.status ? `${error.kind} (HTTP ${error.status})` : error.kind;
  return 'session error';
}

// The create rejection the host toasts is `failed to create session:
// ${String(error)}` (rejectCreation, api/session-controller commands.ts:622) —
// raw upstream text verbatim. `persistenceError` (openWriter) and
// `health.observe` run before this exit, so the typed contract mappings and
// the sidebar classification are already applied. Every carrier left here is
// replaced with one fixed message (or, for the unconfirmed seed cleanup, its
// own fixed warning), so only safe copy can be stringified by the host.
// Kept as-is: the official typed errors (their constructors carry only the
// controlled SessionId), this plugin's typed identity refusals (fixed state
// copy, the session id), the real connection-switch class, an abort the
// operation observed after the pre-flight checks, and the pending-seed
// marker (retried by the open handle, never toasted).
const SESSION_CREATE_UNAVAILABLE = 'SESSION_CREATE_UNAVAILABLE';
const SESSION_CREATE_SEED_UNCLEAN = 'SESSION_CREATE_SEED_UNCLEAN';
const SESSION_CREATE_CONNECTION_CHANGED = 'MEMORY_CONNECTION_CHANGED';

function sanitizedCreateError(id: string, error: unknown): unknown {
  const message = 'Could not create the AgentArts session. Check the plugin connection and try again.';
  if (
    error instanceof MemoryNamespaceSwitchError ||
    error instanceof SessionAlreadyExistsError ||
    error instanceof SessionAlreadyOwnedError ||
    error instanceof SessionPersistenceNotFoundError ||
    error instanceof SessionIdentityError ||
    error instanceof SessionSeedPendingError
  ) {
    return error;
  }
  // An abort observed mid-flight (the pre-flight throwIfAborted calls already
  // ran): the host's cancel semantics stay intact, never a fixed refusal.
  if (error instanceof Error && error.name === 'AbortError') return error;
  // A HarnessError this plugin already produced with its own fixed copy and
  // code (the fork-contract refusals `persistenceError` and
  // normalizeForkSource map): already safe, already routable.
  if (error instanceof HarnessError) return error;
  // The plain code twin raised by stores and tests: a foreign error merely
  // carrying the code must not be passed through raw, so it is mapped to a
  // fixed message under the same routable code.
  if ((error as { code?: string })?.code === SESSION_CREATE_CONNECTION_CHANGED) {
    return new HarnessError(message, SESSION_CREATE_CONNECTION_CHANGED);
  }
  // An unconfirmed seed cleanup (removeSeed's AggregateError): its message
  // embeds the cleanup's upstream text and its `cause` is serializable, so
  // only the fixed warning and the id survive.
  if (error instanceof AggregateError) {
    return new HarnessError(
      `Could not create the AgentArts session: its cleanup could not be confirmed. Verify the session "${id}" in the AgentArts memory before reusing the ID.`,
      SESSION_CREATE_SEED_UNCLEAN,
    );
  }
  // Everything else — store errors, unknown credential-resolver diagnostics,
  // SDK network failures, foreign Errors — would leak its raw text through
  // the host toast.
  return new HarnessError(message, SESSION_CREATE_UNAVAILABLE);
}

function records(events: readonly SessionEvent[]): JournalRecord[] {
  return events.map((event) => ({
    id: 'dsh:' + event.seq,
    type: event.type,
    timestamp: new Date(event.time).toISOString(),
    payload: event as unknown as DshEventBody,
  }));
}

/**
 * Normalize and validate the two `parentSource` generations DSH hosts send.
 *
 * DSH ≤ 0.3.x passes `events`: the complete child log from seq 0 (built by
 * `buildForkSeed`, marker and in-memory turn closers included), where `endSeq`
 * only bounds the persisted prefix the backend shares with the parent, so it
 * may be smaller than the inherited cut. DSH 0.4 passes `continuation`: only
 * the child's own events from seq `endSeq`; the parent prefix is read from
 * the parent's stored log, and the inherited cut must equal `endSeq`. Both
 * arrays are snapshotted so the caller cannot mutate them mid-create.
 *
 * @throws {HarnessError} with `SESSION_FORK_INHERITED_COUNT_MISMATCH` (before
 *   the parent is read) when the 0.4 continuation shape breaks the
 *   seeded-cut/unseeded-zero contract, or the continuation is not contiguous
 *   from `endSeq`.
 * @throws {RangeError} for an invalid `endSeq` or a shape with neither field.
 */
function normalizeForkSource(
  id: string,
  header: SessionHeader,
  inherited: number,
  parent: NonNullable<SessionPersistenceCreateOptions['parentSource']>,
): {
  sessionId: SessionId;
  endSeq: SessionLogOffset;
  /** Legacy input: the complete child log from seq 0, detached; continuation input: undefined. */
  complete: readonly SessionEvent[] | undefined;
  /** The child's own rows, already detached from the caller. */
  own: readonly SessionEvent[];
  /** Validate the assembled complete log after the parent prefix is read (continuation input). */
  validateAssembled: boolean;
} {
  const legacy = parent as {
    events?: readonly SessionEvent[];
    continuation?: readonly SessionEvent[];
  };
  const validSeq = Number.isSafeInteger(parent.endSeq) && parent.endSeq >= 0;
  if (legacy.events !== undefined) {
    // Complete history: the persisted prefix bound and the inherited cut may
    // legitimately differ (DSH 0.3's min(at+1, persistedEventCount)); the
    // whole log is validated below, so only the bound itself is checked here.
    if (!validSeq || parent.endSeq! > legacy.events.length) {
      throw new RangeError('Invalid fork prefix');
    }
    const events = materializeAppendBatch(legacy.events);
    return {
      sessionId: parent.sessionId,
      endSeq: SessionLogOffset(parent.endSeq!),
      complete: events,
      own: events.slice(parent.endSeq!),
      validateAssembled: false,
    };
  }
  if (legacy.continuation !== undefined) {
    if (!validSeq) throw new RangeError('Invalid fork prefix');
    const continuation = materializeAppendBatch(legacy.continuation);
    // The 0.4 storage contract, checked before the parent is read: a seeded
    // child's inherited cut equals endSeq; an unseeded child inherits nothing;
    // the child's own events continue contiguously from endSeq.
    if (header.isSeeded && inherited !== parent.endSeq) {
      throw new HarnessError(
        `session "${id}": fork inherits ${String(inherited)} events but shares ${String(parent.endSeq)} with its parent`,
        SESSION_FORK_INHERITED_COUNT_MISMATCH,
      );
    }
    if (!header.isSeeded && inherited !== 0) {
      throw new HarnessError(
        `session "${id}": unseeded fork inherits ${String(inherited)} events`,
        SESSION_FORK_INHERITED_COUNT_MISMATCH,
      );
    }
    assertContiguous(SessionId(id), continuation, parent.endSeq!);
    return {
      sessionId: parent.sessionId,
      endSeq: SessionLogOffset(parent.endSeq!),
      complete: undefined,
      own: continuation,
      validateAssembled: true,
    };
  }
  throw new RangeError('Invalid fork source: neither events nor continuation');
}

/** SESSION_FORK_INHERITED_COUNT_MISMATCH, mirroring the DSH 0.4 storage contract. */
const SESSION_FORK_INHERITED_COUNT_MISMATCH = 'SESSION_FORK_INHERITED_COUNT_MISMATCH';

/**
 * Validate a complete session log through the host. DSH 0.2.3 moved session
 * construction out of dsh-session and exports log validation there;
 * checkSessionLog is resolved at runtime: a static named import would make
 * this module fail to load on DSH 0.2.2, which does not export it yet.
 * File-level, not a private method: Cordis proxies the service, and a `#`
 * private method fails with a TypeError through the proxy.
 */
function checkSessionLogThroughHost(
  meta: SessionHeader,
  events: readonly SessionEvent[],
  inherited: number,
): void {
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

/** Workspace registry/entity surface needed to restore a resumed session's group. */
interface WorkspaceLike {
  id?: string;
  attachSession(sessionId: string): Promise<void>;
}

interface WorkspaceRegistryLike {
  resolveBySession?(sessionId: string): unknown;
  findByMainDirectory?(path: string): Promise<readonly WorkspaceLike[]>;
}

/** Payload of the host's `agent/created` event. */
interface AgentCreatedPayload {
  agent?: {
    id?: string;
    session?: {
      id?: string;
      header?: { id?: string; cwd?: string };
    };
  };
  source?: string;
}

/**
 * Put a resumed session back under the workspace whose main directory matches
 * its header cwd.
 *
 * Workspace membership is local DSH state and is not part of the session
 * record stored in AgentArts. A session restored from the cloud therefore
 * appears in "Ungrouped" even when its original workspace still exists. On
 * resume (opening or replying to the session), attach it when exactly one
 * registered workspace starts in the session's directory. Failure is logged
 * and never blocks the resume.
 */
async function reattachResumedSession(
  ctx: any,
  agent: AgentCreatedPayload['agent'],
): Promise<void> {
  const session = agent?.session;
  const sessionId =
    typeof session?.id === 'string'
      ? session.id
      : typeof session?.header?.id === 'string'
        ? session.header.id
        : '';
  const cwd = session?.header?.cwd;
  if (!sessionId || typeof cwd !== 'string' || !cwd) return;
  try {
    const registry: WorkspaceRegistryLike | undefined =
      ctx.get?.('workspaceRegistry') ?? ctx.reflect?.get?.('workspaceRegistry');
    if (!registry || typeof registry.findByMainDirectory !== 'function') return;
    if (registry.resolveBySession?.(sessionId) !== undefined) return;
    const matches = await registry.findByMainDirectory(cwd);
    if (matches.length !== 1) {
      if (matches.length > 1) {
        ctx.logger?.warn?.(
          `Session ${sessionId} matches ${matches.length} workspaces for '${cwd}'; leaving it ungrouped.`,
        );
      }
      return;
    }
    await matches[0]!.attachSession(sessionId);
  } catch (error) {
    ctx.logger?.warn?.(
      `Could not restore workspace grouping for resumed session ${sessionId}: ${String(error)}`,
    );
  }
}

/** The AgentArts-backed implementation of the DSH session persistence interface. */
export class DshSessionPersistence extends SessionPersistence {
  journal: SessionJournal;
  storageNamespace: string;
  handles = new Set<DshSessionHandle>();
  writers = new Map<string, DshSessionHandle | null>();
  disposing = false;
  openingReaders = 0;
  /**
   * Sanitized storage health observed from actual operations (host-owned; the
   * status route serves its fixed codes). Public within the plugin: the route
   * registration in check-connection.ts reads `report` off the live service.
   */
  health = new StorageHealth();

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
            ctx.logger.error(`Session persistence failed for ${session.id}: ${failureCategory(error)}`),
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
            ctx.logger.error(`Session close failed for ${session.id}: ${failureCategory(error)}`),
          );
      }
    });
    ctx.on('agent/created', async (payload: AgentCreatedPayload) => {
      if (payload?.source !== 'resume') return;
      await reattachResumedSession(ctx, payload.agent);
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
    const source = parent
      ? normalizeForkSource(meta.id, meta, inherited, parent)
      : undefined;
    const deferredSeed = meta.isSeeded && !parent;
    // Legacy input already carries the complete child log, so it is validated
    // here; continuation input is validated on the assembled log inside
    // journal.create, after the parent prefix is read. A plain create keeps
    // the empty-log check.
    if (!deferredSeed && !source?.validateAssembled) {
      checkSessionLogThroughHost(meta, source?.complete ?? [], inherited);
    }
    const seed: CreateSeed = { inherited_event_count: inherited };
    if (deferredSeed) seed.initial_event_count = inherited + 1;
    if (source) {
      // Only the child's own rows travel in the seed: journal.create copies
      // the parent prefix itself — no event is written twice.
      seed.parent_session_id = source.sessionId;
      seed.parent_end_seq = source.endSeq;
      seed.records = records(source.own);
      if (source.validateAssembled) {
        // journal.create hands the assembled journal records; each record's
        // `payload` is the flat DSH session event the host validator wants.
        seed.validateLog = (events: DshEvent[]) =>
          checkSessionLogThroughHost(
            meta,
            events.map((event) => event.payload as unknown as SessionEvent),
            inherited,
          );
      }
    }
    // Sanitized create health, observed at the journal.create boundary: the
    // token is taken before the operation starts and the pin is captured
    // before the first await inside the closure, so a late failure of this
    // operation can never be tagged with a live (newer) generation, and a
    // late outcome of an older operation cannot clobber a newer one.
    const createToken = this.health.begin('create');
    // Capture the pin (and any capture failure) directly: a connection that
    // cannot even be read — an invalid live endpoint — rejects here with its
    // original error instead of resurfacing as an unrelated failure inside
    // the journal's own re-capture. The pin itself is still taken at the same
    // point: before the first await.
    const createPin = this.journal.captureConnection();
    return this.openWriter(
      meta.id,
      () =>
        this.journal.create(meta.id, 'dsh/v1', meta as unknown as Record<string, unknown>, seed, {
          signal: options.signal,
          connection: createPin,
          // DSH 0.4 fork contract: this process's open parent writer stores
          // its accepted events before the parent's stored log is read. A
          // writer closed but still retiring is also waited for: close itself
          // drains the queue.
          waitForParent: source
            ? async (parentId: string) => {
                const writer = this.writers.get(parentId);
                if (writer) await writer.waitForDurability();
              }
            : undefined,
        }),
      deferredSeed,
    ).then(
      (handle) => {
        // A writer created through journal.create with a passed pin carries
        // that pin; one without (the fork path captures its own inside the
        // journal) still belongs to the connection captured above.
        this.health.resolve('create', handle.writer?.connection ?? createPin, createToken);
        return handle;
      },
      (error: unknown) => {
        // The sidebar classifies the ORIGINAL error first: the sanitized
        // wrapper below intentionally carries none of the upstream detail the
        // classification would need (status, kind), so observing after the
        // wrap would blank the create fault for exactly the upstream answers
        // the sidebar exists to report.
        this.health.observe('create', error, createPin, createToken);
        // openWriter already mapped this rejection through persistenceError:
        // its typed shapes (already_exists / not_found / missing_fork_prefix)
        // are gone by now. What remains is either something the host needs
        // semantically (connection-switch refusal, pending-seed marker) or a
        // carrier whose raw text the host would toast verbatim — the
        // wrapper replaces exactly the latter with the fixed message.
        throw sanitizedCreateError(meta.id, error);
      },
    );
  }

  async open(
    id: SessionId,
    access: SessionAccess,
    options: { signal?: AbortSignal; history?: HistoryReadAccess } = {},
  ): Promise<DshSessionHandle> {
    options.signal?.throwIfAborted();
    if (access === 'write') return this.openWriter(id, () => this.journal.open(id, options.signal));
    this.openingReaders++;
    try {
      const { history } = options;
      const connection = history?.connection ?? this.journal.captureConnection();
      const head = await this.journal.head(id, options.signal, {
        allowMissing: true, connection, history,
      });
      if (head === undefined) throw new SessionPersistenceNotFoundError(id);
      return this.track(id, head, undefined, false, connection, history);
    } finally {
      this.openingReaders--;
    }
  }

  async openWriter(
    id: SessionId,
    acquire: () => Promise<AppendQueue>,
    deferredSeed = false,
  ): Promise<DshSessionHandle> {
    if (this.disposing) throw new Error('DSH session persistence is closing');
    if (this.writers.has(id)) throw new SessionAlreadyOwnedError(id);
    // Reserve before the first await and retain ownership until close has drained.
    this.writers.set(id, null);
    let writer: AppendQueue | undefined;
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

  track(id: SessionId, head: SessionHead, writer?: AppendQueue, deferredSeed = false,
        connection = writer?.connection, history?: HistoryReadAccess): DshSessionHandle {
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
      connection,
      (closed) => {
        this.handles.delete(closed);
        if (this.writers.get(id) === closed) this.writers.delete(id);
      },
      history,
    );
    this.handles.add(handle);
    if (writer) this.writers.set(id, handle);
    return handle;
  }

  /** A validation is usable only for these handles and these exact write positions. */
  async prepareAccess(candidate: SessionJournal, signal: AbortSignal) {
    const handles = [...this.handles];
    const available = () => !this.disposing && !this.openingReaders &&
      ![...this.writers.values()].includes(null) && handles.length === this.handles.size &&
      handles.every(handle => this.handles.has(handle) && !handle.closed && !handle.deferredSeed);
    if (!available()) throw new RotationBusyError();
    const snapshots = new Map<DshSessionHandle, number>();
    const queues: Awaited<ReturnType<AppendQueue['prepareRotation']>>[] = [];
    const bindings = new Map<string, MemoryIdentity>();
    const policy = this.journal.identities!;
    for (const handle of handles) {
      signal.throwIfAborted();
      const identity = await policy.resolveWriter(handle.id);
      const queue = await handle.writer?.prepareRotation(candidate, signal);
      const head = queue?.head ?? await candidate.head(handle.id, signal, { identity, verifyAccess: true });
      const meta = harnessMetadata(head);
      if (head.next_seq < handle.lastCount || !isDeepStrictEqual(meta.header, handle.header)) {
        throw new Error('Session ownership or history changed');
      }
      if (queue) queues.push(queue);
      snapshots.set(handle, handle.lastCount);
      bindings.set(handle.id, identity);
    }
    return {
      identities: new Map([...bindings.values()].map(owner => [identityKey(owner), owner])),
      async confirm() {
        for (const [id, owner] of bindings) {
          signal.throwIfAborted();
          if (!await policy.confirmBinding(id, owner)) throw new Error('Session binding changed');
        }
      },
      stable: () => available() && queues.every(queue => queue.stable()) &&
        handles.every(handle => handle.lastCount === snapshots.get(handle)),
      resume: () => {
        for (const queue of queues) queue.resume();
      },
    };
  }

  async stat(
    id: SessionId,
    options: { signal?: AbortSignal; history?: HistoryReadAccess } = {},
  ): Promise<SessionPersistenceSnapshot | undefined> {
    const { signal, history } = options;
    const connection = history?.connection ?? this.journal.captureConnection();
    return this.snapshot(id, signal, connection, undefined, history);
  }

  private async snapshot(
    id: SessionId,
    signal: AbortSignal | undefined,
    connection: PinnedConnection | undefined,
    listed?: SessionHead,
    history?: HistoryReadAccess,
  ): Promise<SessionPersistenceSnapshot | undefined> {
    signal?.throwIfAborted();
    try {
      const head = await this.journal.head(id, signal, {
        allowMissing: true, listed, connection, history,
      });
      if (head === undefined) return undefined;
      const header = harnessMetadata(head).header as unknown as SessionHeader;
      if (history) {
        try {
          assertVersion(header);
        } catch {
          throw new SessionHistoryUnavailableError();
        }
      }
      return {
        header,
        revision: SessionPersistenceRevision(head.revision),
        eventCount: head.next_seq,
      };
    } catch (error) {
      if (error instanceof SessionSeedPendingError || error instanceof SessionIdentityError ||
          error instanceof SessionHistoryUnavailableError)
        return undefined;
      throw error;
    }
  }

  async forkSession(id: SessionId, target: string = randomUUID()): Promise<DshSessionHandle> {
    // A fork is a journal-level operation: unlike create() above it does not
    // pass through DshSessionPersistence's create health observation, so it
    // neither latches nor resolves the create fault. The user's create fault
    // is refreshed by their next New Session (create) or cleared through the
    // equivalent-success/generation-change rules.
    return this.openWriter(SessionId(target), () => this.journal.forkRuntimeSession(id, target));
  }

  async list(
    options: { signal?: AbortSignal } = {},
  ): Promise<readonly SessionPersistenceSnapshot[]> {
    const entries: SessionPersistenceSnapshot[] = [];
    const { signal } = options;
    // The token and the pin are both taken before the first await: outcomes
    // of an older listing (same generation or not) cannot clobber a newer
    // one, and a late failure cannot be tagged with a live newer generation.
    const token = this.health.begin('list');
    const connection = this.journal.captureConnection();
    const fault = (error: unknown): void => {
      this.health.observe('list', error, connection, token);
    };
    // List responses already carry the header on most backends. Only the
    // message counts still need a per-session request. Bound the fan-out.
    const batch: SessionHead[] = [];
    const collect = async () => {
      const results = await Promise.allSettled(batch.splice(0).map(item =>
        this.snapshot(SessionId(item.id), signal, connection, item),
      ));
      signal?.throwIfAborted();
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
        if (result.value) entries.push(result.value);
      }
    };
    try {
      for await (const item of this.journal.listSessions({ signal, connection })) {
        batch.push(item);
        if (batch.length === 4) await collect();
      }
      if (batch.length) await collect();
      this.health.resolve('list', connection, token);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof MemoryNamespaceSwitchError) return [];
      fault(error);
      // Directory refresh must not stop the workspace from creating sessions.
      this.ctx.logger.error('AgentArts session listing failed. The stored-session index is incomplete.');
    }
    return sameConnection(connection, this.journal.captureConnection()) ? entries : [];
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

  /** This backend never removes a stored session; the workspace's delete flow needs the declaration. */
  capabilities(): { delete: false } {
    return { delete: false };
  }

  reserveDeletion(id: SessionId): Promise<never> {
    // No remote DELETE exists for an AgentArts memory Session, so refuse
    // explicitly instead of letting a DSH 0.4 workspace hit a TypeError.
    return Promise.reject(
      new HarnessError(
        `Session "${id}" cannot be deleted: AgentArts memory Sessions are not deletable through this backend`,
        'SESSION_DELETE_UNSUPPORTED',
      ),
    );
  }
}

class DshSessionHandle implements SessionHandle {
  journal: SessionJournal;
  release: (closed: DshSessionHandle) => void;
  id: SessionId;
  header: SessionHeader;
  inheritedEventCount: SessionLogOffset;
  access: SessionAccess;
  writer?: AppendQueue;
  deferredSeed: boolean;
  closed = false;
  retiring?: Promise<void>;
  lastCount: number;

  constructor(
    journal: SessionJournal,
    id: SessionId,
    head: SessionHead,
    runtime: ReturnType<typeof harnessMetadata>,
    writer: AppendQueue | undefined,
    deferredSeed: boolean,
    private connection: PinnedConnection | undefined,
    release: (closed: DshSessionHandle) => void,
    private readonly history?: HistoryReadAccess,
  ) {
    this.journal = journal;
    this.release = release;
    this.id = id;
    this.header = runtime.header as unknown as SessionHeader;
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
    if (this.history && (length === undefined || (length > 0 && offset < this.inheritedEventCount)))
      throw new SessionHistoryUnavailableError();
    // Cancelling a read must not cancel writes already accepted by the queue.
    // Origin verdicts resolve inside the queue, so a plain flush already
    // covers them.
    await this.#drain();
    options.signal?.throwIfAborted();
    // Pin the whole read — the head lookup and every history page — to the
    // connection live when the read started: a settings switch mid-pagination
    // would otherwise serve page 1 from one Space and page 2 from another,
    // splicing two backends into one history under one contiguity check.
    const connection = this.history?.connection ?? this.journal.captureConnection(this.connection);
    const head = await this.journal.head(this.id, options.signal, {
      connection, history: this.history,
    });
    const runtime = harnessMetadata(head);
    if (this.history && (
      !isDeepStrictEqual(runtime.header, this.header) ||
      (runtime.inherited_event_count ?? 0) !== this.inheritedEventCount
    )) throw new SessionHistoryUnavailableError();
    if (head.next_seq < this.lastCount) throw new Error('Session log regressed');
    this.lastCount = head.next_seq;
    const raw = await this.journal.records(
      this.id, offset, length, options.signal, head, connection, this.history,
    );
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
  #classify(batch: SessionEvent[]): OriginVerdict[] {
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
      if (live) this.writer!.fail(error);
      throw persistenceError(this.id, error);
    }
    if (this.deferredSeed) return this.#appendSeed(batch, options);
    let pending: Promise<{ events: unknown[] }>;
    try {
      pending = this.writer!.append(
        records(batch),
        batch[0].seq,
        undefined,
        options.signal,
        allowExtraction,
        this.#classify(batch),
      );
    } catch (error) {
      if (live) this.writer!.fail(error);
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
      await this.writer!.appendAll(
        [...this.journal.batches(records(batch), this.writer!.identity)],
        batch[0].seq,
        options.signal,
        this.connection,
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
        await this.journal.removeSeed(this.id, failure, this.connection);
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
