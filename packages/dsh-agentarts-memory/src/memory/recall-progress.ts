/**
 * Transient transport for auto-recall search activity (progress only).
 *
 * The browser half of the plugin may show which queries the current turn's
 * automatic recall is actually searching. That view is served from THIS
 * plugin instance's live memory only: nothing is persisted, nothing is
 * replayed, and no query is ever invented — live frames exist exactly while
 * a real, admitted, cache-miss search is in flight for that session and
 * turn, and a just-finished run leaves behind only a short-lived receipt of
 * the bounded queries that actually ran, for display by a late watcher.
 *
 * Shape: one owner-only exact GET route (`Connection.fetch.register`, the
 * same mechanism as the connection check) answering
 * `?sessionId=<id>&turn=<positive int>` with an NDJSON stream. Each line is
 * one JSON array of plain strings — the queries active at that moment (or,
 * from a just-finished receipt, the bounded queries that ran). An empty array
 * is either a genuine condition-only recall (the preference lane searches
 * without a query) or a receipt for a run that only searched conditions; a stream that
 * ends without any frame means the turn did no searchable work (admission,
 * identity, cache hits, skipped searches). The stream closes when the turn's
 * recall finishes, the watcher goes idle, the request aborts, the response
 * cancels, or the plugin disposes.
 *
 * Fast-recall receipts: a local search can settle in tens of milliseconds,
 * before the browser's watch even connects. A run that actually called
 * {@link RecallRun.started} and then finished leaves a bounded, transient
 * receipt — keyed by `(sessionId, turn)` with a 2s expiry, in a 64-key FIFO,
 * holding only the bounded queries that actually ran in that turn. A watcher
 * joining inside that window — including concurrent owner tabs and remount
 * retries — receives those queries as one frame and EOF, same wire format;
 * serving does not consume the receipt. The receipt is display-only: it
 * replays nothing into recall, is never persisted, and is cleared when a
 * turn is superseded, the plugin disposes, or the TTL elapses. Runs that
 * never started (cache hits, skips, admission, unkeyed turns) leave nothing.
 * Live watchers need no extra receipt: the pull-driven stream preloads one
 * frame, so a fast run's frame is buffered before the closing END arrives.
 *
 * Safety properties:
 * - Owner-only by route: DSH exact routes are reachable by owner Peers only
 *   and this plugin never broadcasts recall activity on any shared channel.
 * - Scoped by construction: frames are keyed by `(sessionId, turn)`; a
 *   watcher can only ever observe the record it asked for. A record whose
 *   run is superseded starts fresh — a late watch never sees the superseded
 *   run's stale frame.
 * - Bounded: at most {@link MAX_WATCHERS} concurrent watches, one pending
 *   latest-frame per watch (a newer frame replaces an undelivered older
 *   one), pull-based backpressure, capped query length and frame width, and
 *   every watch ends on a ~15s idle deadline at the latest.
 * - Fail-safe for recall: the publisher never throws into the recall path
 *   and never delays or shapes any request it reports.
 *
 * @module dsh-agentarts-memory/memory/recall-progress
 */

import {
  RECALL_PROGRESS_PATH,
  RECALL_PROGRESS_SESSION_PARAM,
  RECALL_PROGRESS_TURN_PARAM,
  boundRecallProgressQuery,
} from '../shared/recall-progress.js';
import type { CordisContext } from '../types.js';

/** How long a watch may stay open without delivering a frame. */
const IDLE_TIMEOUT_MS = 15_000;

/** Hard ceiling on concurrently open watches, across every session and turn. */
const MAX_WATCHERS = 64;

/** Per-frame width cap; one recall turn has at most two lanes, this is slack. */
const MAX_FRAME_QUERIES = 4;

/** Session ids are short identifiers; anything longer is not one. */
const MAX_SESSION_ID_CHARS = 256;

/** Canonical positive integer, no leading zeros. */
const TURN_PATTERN = /^[1-9][0-9]*$/;

/**
 * How long a finished run's receipt answers late watchers. It only needs to
 * cover the connect-lag of a browser whose recall already raced past it,
 * never to replay history.
 */
const RECEIPT_TTL_MS = 2_000;

/** Per-receipt query bound; matches the client's rotating display window. */
const MAX_RECEIPT_QUERIES = 8;

/** Hard ceiling on remembered receipts, across every session and turn. */
const MAX_RECEIPTS = 64;

/** Response headers shared by every answer of this route. */
const NO_STORE = { 'cache-control': 'no-store' } as const;

/** One live recall turn as seen by the recall path. Never throws. */
export interface RecallRun {
  /**
   * An actual, admitted, cache-miss search with this query just began.
   * A report is a state transition of the turn's active set: a query that
   * merely duplicates one already active, or an empty active set made no
   * emptier, publishes nothing.
   */
  started(query: string | undefined): void;
  /**
   * The search begun for this query settled (any outcome). Settlement is a
   * transition too: when the last active query leaves, watchers are told the
   * active set is now empty — searches in flight is the definition of
   * activity here, not searches that once ran.
   */
  settled(query: string | undefined): void;
  /** End the turn: close every watch of this session and turn. Idempotent. */
  finish(): void;
}

/** Per-plugin-instance publisher of live recall search activity. */
export interface RecallProgress {
  /**
   * Open the run of one session turn. Returns a no-op run when the keying
   * facts are unusable (no session id, no positive integer turn) or the
   * plugin already disposed — callers never need to check.
   *
   * @param sessionId - DSH session id the recall turn belongs to
   * @param turn - positive turn number within that session
   */
  begin(sessionId: string | undefined, turn: number | undefined): RecallRun;
}

/** A run whose methods do nothing (unkeyed or disposed). */
const NOOP_RUN: RecallRun = {
  started() {},
  settled() {},
  finish() {},
};

/** One event a watch can receive: a frame of active queries, or the end. */
type WatchEvent =
  { readonly kind: 'frame'; readonly frame: readonly string[] } | { readonly kind: 'end' };

const END: WatchEvent = { kind: 'end' };

/**
 * Single-consumer event mailbox with latest-frame-wins semantics: at most one
 * undelivered event is retained, and a newer frame replaces an undelivered
 * older one (frames are snapshots of the same active set, so nothing of
 * substance is lost while a slow consumer drains). The end discards any
 * still-pending frame: on finish, abort, cancel, idle and disposal alike,
 * nothing is delivered past the end — the short-lived receipt (not
 * the mailbox) is what answers a late joiner after a fast run.
 */
class WatchMailbox {
  private pending: WatchEvent | undefined;
  private waiter: ((event: WatchEvent) => void) | undefined;
  private ended = false;

  /** Deliver one event; ignored after the end. */
  push(event: WatchEvent): void {
    if (this.ended) return;
    if (event.kind === 'end') this.ended = true;
    const waiter = this.waiter;
    if (waiter) {
      this.waiter = undefined;
      waiter(event);
      return;
    }
    this.pending = event;
  }

  /** Next event for the consumer; always settles, never rejects. */
  next(): Promise<WatchEvent> {
    if (this.pending !== undefined) {
      const event = this.pending;
      this.pending = undefined;
      return Promise.resolve(event);
    }
    if (this.ended) return Promise.resolve(END);
    return new Promise<WatchEvent>((resolve) => {
      this.waiter = resolve;
    });
  }
}

/** Live state of one `(sessionId, turn)` key. Never outlives its usefulness. */
interface TurnRecord {
  readonly key: string;
  /** Latest published frame, replayed to a late-subscribing owner. */
  frame: readonly string[] | null;
  /** Queries of the searches currently in flight for the owning run. */
  active: readonly string[];
  /**
   * Whether the owning run actually called `started` — the gate for leaving
   * a short-lived receipt behind. Cache hits, skips and admission
   * rejections never reach `started`, so they leave nothing behind.
   */
  searchStarted: boolean;
  /** The run owning this turn; absent while only watchers hold the record. */
  run: RunHandle | undefined;
  readonly watchers: Set<WatchMailbox>;
}

/** Transient display data of one just-finished run. Never persisted. */
interface RecallReceipt {
  readonly at: number;
  readonly queries: readonly string[];
}

/** The run handle handed out by {@link RecallProgress.begin}. */
class RunHandle implements RecallRun {
  /** Distinct queries that actually started during this run, in order. */
  private readonly observed: string[] = [];

  constructor(
    private readonly service: RecallProgressService,
    private readonly records: Map<string, TurnRecord>,
    private readonly record: TurnRecord,
  ) {}

  /** False once a newer run took the record or the record was retired. */
  private owns(): boolean {
    return this.record.run === this;
  }

  /** Publish the active set when it changed; skip no-op transitions. */
  private transition(active: readonly string[]): void {
    const frame = [...active];
    const prior = this.record.frame;
    if (
      prior !== null &&
      prior.length === frame.length &&
      prior.every((query, index) => query === frame[index])
    ) {
      this.record.active = active;
      return;
    }
    this.record.active = active;
    this.record.frame = frame;
    for (const watcher of this.record.watchers) {
      watcher.push({ kind: 'frame', frame });
    }
  }

  started(query: string | undefined): void {
    if (!this.owns()) return;
    this.record.searchStarted = true;
    const bounded = boundRecallProgressQuery(query);
    if (bounded !== undefined && !this.observed.includes(bounded)) {
      this.observed.push(bounded);
      if (this.observed.length > MAX_RECEIPT_QUERIES) this.observed.shift();
    }
    if (bounded !== undefined && !this.record.active.includes(bounded)) {
      this.transition([...this.record.active, bounded].slice(-MAX_FRAME_QUERIES));
      return;
    }
    // A duplicate query (or a condition-only search joining a non-empty
    // active set) is not a visible transition — nothing is published.
    this.transition(this.record.active);
  }

  settled(query: string | undefined): void {
    if (!this.owns()) return;
    const bounded = boundRecallProgressQuery(query);
    if (bounded === undefined) return;
    if (!this.record.active.includes(bounded)) return;
    this.transition(this.record.active.filter((active) => active !== bounded));
  }

  finish(): void {
    if (!this.owns()) return;
    this.record.run = undefined;
    this.record.active = [];
    if (this.record.searchStarted) {
      this.service.rememberReceipt(this.record.key, this.observed);
    }
    for (const watcher of this.record.watchers) watcher.push(END);
    this.record.watchers.clear();
    retire(this.records, this.record);
  }
}

/**
 * Delete one record from the live map when it is still the mapped one; used
 * both by runs (finish) and by watch cleanup (last watcher of a runless
 * record). Detached runs stop publishing because `owns()` no longer matches.
 */
function retire(records: Map<string, TurnRecord>, record: TurnRecord): void {
  if (records.get(record.key) === record) records.delete(record.key);
}

/** Publisher plus the owner-only exact GET route serving its live frames. */
class RecallProgressService implements RecallProgress {
  private readonly records = new Map<string, TurnRecord>();
  /**
   * Display-only receipts of just-finished runs, keyed by the same
   * `(sessionId, turn)` string. FIFO order is the map's insertion order; a
   * re-remembered key is deleted and re-inserted to refresh both its expiry
   * and its queue position. Each holds only the bounded queries that ran.
   */
  private readonly receipts = new Map<string, RecallReceipt>();
  /** Cleanup closures of every open watch; also the concurrency bound. */
  private readonly openWatches = new Set<() => void>();
  private alive = true;

  begin(sessionId: string | undefined, turn: number | undefined): RecallRun {
    if (!this.alive) return NOOP_RUN;
    if (
      typeof sessionId !== 'string' ||
      sessionId === '' ||
      sessionId.length > MAX_SESSION_ID_CHARS
    ) {
      return NOOP_RUN;
    }
    if (typeof turn !== 'number' || !Number.isSafeInteger(turn) || turn < 1) {
      return NOOP_RUN;
    }
    const record = this.reserve(JSON.stringify([sessionId, turn]));
    // A superseding begin invalidates any receipt the finished run left —
    // the key now describes a different run, and the new run starts from an
    // empty active set, an empty replayed frame, and no search yet.
    this.receipts.delete(record.key);
    // A superseded run's state is stale by definition: the new turn starts
    // from an empty active set and an empty replayed frame, so a late watch
    // never inherits queries the finished run left behind.
    record.run = new RunHandle(this, this.records, record);
    record.active = [];
    record.frame = null;
    record.searchStarted = false;
    return record.run;
  }

  /** Answer one GET on the exact route. */
  async handle(request: Request): Promise<Response> {
    if (!this.alive) {
      return Response.json({ error: 'unavailable' }, { status: 503, headers: NO_STORE });
    }
    let params: URLSearchParams;
    try {
      params = new URL(request.url).searchParams;
    } catch {
      return this.badRequest();
    }
    const sessionId = params.get(RECALL_PROGRESS_SESSION_PARAM);
    const turnText = params.get(RECALL_PROGRESS_TURN_PARAM);
    const turn = turnText !== null && TURN_PATTERN.test(turnText) ? Number(turnText) : undefined;
    if (
      sessionId === null ||
      sessionId === '' ||
      sessionId.length > MAX_SESSION_ID_CHARS ||
      turn === undefined ||
      !Number.isSafeInteger(turn)
    ) {
      return this.badRequest();
    }
    const key = JSON.stringify([sessionId, turn]);
    const receipt = this.receiptFor(key);
    if (receipt !== undefined) {
      // Truthful recently-completed recall receipt: the bounded queries that
      // actually ran, one frame and EOF in the exact live wire format. Checked before the busy
      // gate — an already-complete answer takes no watch seat, so it never
      // counts against the concurrency bound even at full capacity — and
      // not consumed by serving: concurrent owner tabs and a remount/retry
      // inside the TTL window all get the same answer (the TTL and the
      // FIFO bound, not the reads, retire it).
      return new Response(`${JSON.stringify(receipt.queries)}\n`, {
        status: 200,
        headers: {
          'content-type': 'application/x-ndjson; charset=utf-8',
          ...NO_STORE,
        },
      });
    }
    if (this.openWatches.size >= MAX_WATCHERS) {
      return Response.json({ error: 'busy' }, { status: 503, headers: NO_STORE });
    }
    return this.watch(this.reserve(key), request.signal);
  }

  /** Close every watch and forget every record; later runs are no-ops. */
  dispose(): void {
    this.alive = false;
    for (const cleanup of [...this.openWatches]) cleanup();
    this.openWatches.clear();
    for (const record of this.records.values()) record.run = undefined;
    this.records.clear();
    this.receipts.clear();
  }

  private badRequest(): Response {
    return Response.json({ error: 'badRequest' }, { status: 400, headers: NO_STORE });
  }

  /**
   * Record a just-finished run's receipt with a fresh expiry. Bounded FIFO:
   * a re-remembered key refreshes to the back of the queue, and the oldest
   * entry is evicted past {@link MAX_RECEIPTS}. Expiry itself is lazy — the
   * TTL is compared on lookup, not on a timer — so nothing runs in the
   * background between requests. Not on the {@link RecallProgress} contract:
   * reachable only by this module's runs.
   */
  rememberReceipt(key: string, queries: readonly string[]): void {
    if (!this.alive) return;
    this.receipts.delete(key);
    this.receipts.set(key, { at: Date.now(), queries: [...queries] });
    while (this.receipts.size > MAX_RECEIPTS) {
      const oldest = this.receipts.keys().next();
      if (oldest.done === true) break;
      this.receipts.delete(oldest.value);
    }
  }

  /** The unexpired receipt of a key, if any; expired entries are dropped. */
  private receiptFor(key: string): RecallReceipt | undefined {
    const receipt = this.receipts.get(key);
    if (receipt === undefined) return undefined;
    if (Date.now() - receipt.at > RECEIPT_TTL_MS) {
      this.receipts.delete(key);
      return undefined;
    }
    return receipt;
  }

  /** Get or create the record of one key; parked watchers survive this. */
  private reserve(key: string): TurnRecord {
    let record = this.records.get(key);
    if (record === undefined) {
      record = {
        key,
        frame: null,
        active: [],
        searchStarted: false,
        run: undefined,
        watchers: new Set(),
      };
      this.records.set(key, record);
    }
    return record;
  }

  /**
   * Serve one watch of a record as an NDJSON stream of JSON string arrays.
   * The stream is pull-driven, so a slow connection applies backpressure
   * instead of buffering: each watch holds at most one latest frame beyond
   * what the consumer asked for.
   */
  private watch(record: TurnRecord, signal: AbortSignal | undefined): Response {
    const mailbox = new WatchMailbox();
    // A late-subscribing owner first sees what is active right now.
    if (record.frame !== null) mailbox.push({ kind: 'frame', frame: record.frame });
    record.watchers.add(mailbox);
    const encoder = new TextEncoder();
    let idle: ReturnType<typeof setTimeout> | undefined;
    let cleaned = false;

    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      if (idle !== undefined) clearTimeout(idle);
      this.openWatches.delete(cleanup);
      record.watchers.delete(mailbox);
      mailbox.push(END);
      signal?.removeEventListener('abort', onAbort);
      // A record nobody watches and no run owns is pure ballast.
      if (record.watchers.size === 0 && record.run === undefined) {
        retire(this.records, record);
      }
    };
    const armIdle = (): void => {
      if (cleaned) return;
      if (idle !== undefined) clearTimeout(idle);
      idle = setTimeout(cleanup, IDLE_TIMEOUT_MS);
      idle.unref?.();
    };
    const onAbort = (): void => cleanup();

    const stream = new ReadableStream<Uint8Array>({
      async pull(controller): Promise<void> {
        const event = await mailbox.next();
        if (event.kind === 'frame') {
          try {
            controller.enqueue(encoder.encode(`${JSON.stringify(event.frame)}\n`));
            armIdle();
          } catch {
            // Cancelled underneath us; nothing left to deliver.
            cleanup();
          }
          return;
        }
        cleanup();
        try {
          controller.close();
        } catch {
          // Already closed or cancelled — the body is done either way.
        }
      },
      cancel(): void {
        cleanup();
      },
    });
    // Capacity is claimed BEFORE the already-aborted check: an aborted
    // request runs cleanup immediately, which releases the seat — a check
    // placed first would leak one permanent slot per aborted request.
    this.openWatches.add(cleanup);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) cleanup();
    armIdle();
    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'application/x-ndjson; charset=utf-8',
        ...NO_STORE,
      },
    });
  }
}

/**
 * Install the recall-progress publisher and its owner-only exact GET route.
 *
 * Lifetime: the service belongs to the plugin instance and is disposed by an
 * effect owned HERE, at the plugin scope — not inside the conditional
 * Connection inject scope. If the connection service disappears and
 * reappears on the same plugin fiber, a freshly registered route would
 * otherwise point at a permanently disposed service; owning the disposal
 * outside the inject keeps the service alive exactly as long as the plugin,
 * while each route registration comes and goes with its connection scope.
 *
 * The route registers through the shared DSH Connection service when present;
 * without one the publisher still works (recall keeps reporting to nobody),
 * so a host build without Connection loses the view, never the recall.
 *
 * @param ctx - Cordis context
 * @returns the live publisher for this plugin instance
 */
export function installRecallProgress(ctx: CordisContext): RecallProgress {
  const service = new RecallProgressService();
  // Plugin-level disposal: one owner, unconditional, exactly once.
  ctx.effect(() => () => service.dispose());
  ctx.inject?.(['connection'], (scope) => {
    scope.get('connection')?.fetch?.register({
      path: RECALL_PROGRESS_PATH,
      methods: ['GET'],
      // GET never carries a request body; the field just satisfies the route contract.
      requestBody: 'buffered',
      fetch: (request: Request) => service.handle(request),
    });
  });
  return service;
}
