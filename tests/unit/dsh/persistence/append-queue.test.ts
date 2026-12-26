import { test, vi } from 'vitest';
import { createRecallMessage } from '../../../../packages/dsh-agentarts-memory/src/memory/recall.js';
import { memoryRef } from '../../../../packages/dsh-agentarts-memory/src/memory/context.js';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session';

import {
  SessionJournal,
  type MemoryStore,
} from '../../../../packages/dsh-agentarts-memory/src/persistence/journal.js';
import {
  dshCodec,
  createDshCodec,
  type DshEvent,
} from '../../../../packages/dsh-agentarts-memory/src/persistence/message-codec.js';
import { DshSessionPersistence } from '../../../../packages/dsh-agentarts-memory/src/persistence/session-persistence.js';
import { SessionIdentities } from '../../../../packages/dsh-agentarts-memory/src/shared/identity.js';
import { SessionStoreError } from '../../../../packages/dsh-agentarts-memory/src/shared/session-store-error.js';

// Guards for the per-Session write queue: one request in flight, the idle
// batching window (disabled below so the timing assertions can use one
// event-loop turn; the window itself has its own tests at the end), the
// 100-record and 2 MiB request limits, and what an exhausted `unavailable`
// result reports, keeps and holds for the next explicit flush. Full port from
// the reviewed session-persistence plugin suite.

const id = 'queue-session';
const other = 'queue-session-other';
const LIMIT = 2 * 1024 * 1024;
const KEY = '00000000-0000-4000-8000-000000000000';
const header = { id, version: SESSION_FORMAT_VERSION, createdAt: 1000, isSeeded: false };

const unavailable = (): SessionStoreError =>
  new SessionStoreError('unavailable', 'HTTP 503', { status: 503 });
const conflict = (): SessionStoreError =>
  new SessionStoreError('conflict', 'position conflict', {
    code: 'SESSION_MESSAGE_POSITION_CONFLICT',
  });

type Payload = DshEvent['payload'];
const event = (seq: number, data: Record<string, unknown> = { turn: seq }): Payload =>
  ({ type: 'turn/start', seq, time: 1000 + seq, data }) as Payload;
const record = (seq: number, data?: Record<string, unknown>): DshEvent =>
  ({
    id: 'dsh:' + seq,
    type: 'turn/start',
    timestamp: new Date(1000 + seq).toISOString(),
    payload: event(seq, data),
  }) as DshEvent;
const records = (...seqs: number[]): DshEvent[] => seqs.map((seq) => record(seq)!);
const range = (length: number): number[] => Array.from({ length }, (_, seq) => seq);

// The outcome of a promise, once it has settled.
function outcome(promise: Promise<unknown>): { settled: boolean; status?: string } {
  const state = { settled: false, status: undefined as string | undefined };
  promise.then(
    () => {
      state.settled = true;
      state.status = 'resolved';
    },
    () => {
      state.settled = true;
      state.status = 'rejected';
    },
  );
  return state;
}

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// The body messageBatch builds, measured even where messageBatch refuses it.
const bodyBytes = (journal: SessionJournal, batch: DshEvent[], start = 0): number =>
  Buffer.byteLength(
    JSON.stringify({
      prev_seq: start,
      idempotency_key: KEY,
      messages: batch.map((rec, at) => dshCodec.encodeMessage(rec, start + at)),
    }),
    'utf8',
  );

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

interface StoreLine {
  rows: Array<Record<string, unknown>>;
  calls: Array<{
    prev_seq: number;
    tail: number;
    key?: string;
    messages: Array<Record<string, unknown>>;
    bytes: number;
    overlap: boolean;
  }>;
  hooks: Array<
    | ((
        body: { prev_seq: number; messages: Array<Record<string, unknown>> },
        rows: Array<Record<string, unknown>>,
      ) => Promise<void>)
    | undefined
  >;
  readHooks: Array<() => Promise<void>>;
  active: number;
  before?: (
    body: { prev_seq: number; messages: Array<Record<string, unknown>> },
    rows: Array<Record<string, unknown>>,
  ) => Promise<void>;
}

// A fake Messages data plane with one line per Session: stored message rows,
// one scripted hook per write and per range read, and a record of every write
// with its body size.
function memoryStore({ header: stored }: { header?: Record<string, unknown> } = {}): MemoryStore & {
  line(sessionId: string): StoreLine;
  listMessages: MemoryStore['listMessages'];
} {
  const lines = new Map<string, StoreLine>();
  const line = (sessionId: string): StoreLine => {
    if (!lines.has(sessionId)) {
      lines.set(sessionId, { rows: [], calls: [], hooks: [], readHooks: [], active: 0 });
    }
    return lines.get(sessionId)!;
  };
  // Sessions remember the identity their creation carried, so provider-mode
  // ownership checks can read it back through getSession.
  const created = new Map<string, Record<string, unknown>>();
  const store = {
    line,
    async createSession(body: Record<string, unknown>) {
      created.set(String(body.id), body);
      return body;
    },
    async getSession(sessionId: string) {
      const known = created.get(sessionId);
      return {
        id: sessionId,
        ...(known?.actor_id !== undefined ? { actor_id: known.actor_id } : {}),
        ...(known?.assistant_id !== undefined ? { assistant_id: known.assistant_id } : {}),
        meta: {
          harness: {
            format: 'dsh/v1',
            storage: 'messages/v1',
            header: { createdAt: 1000, ...stored, id: sessionId },
            initial_event_count: 0,
          },
        },
      };
    },
    async listMessages(
      sessionId: string,
      { offset = 0, limit = 100 }: { offset?: number; limit?: number } = {},
    ) {
      await line(sessionId).readHooks.shift()?.();
      const { rows } = line(sessionId);
      return { total: rows.length, offset, items: rows.slice(offset, offset + limit) };
    },
    async appendMessages(
      sessionId: string,
      body: {
        prev_seq: number;
        idempotency_key?: string;
        messages: Array<Record<string, unknown>>;
      },
    ) {
      const current = line(sessionId);
      current.calls.push({
        prev_seq: body.prev_seq,
        tail: current.rows.length,
        key: body.idempotency_key,
        messages: body.messages,
        bytes: Buffer.byteLength(JSON.stringify(body)),
        overlap: current.active > 0,
      });
      current.active++;
      try {
        await current.hooks.shift()?.(body, current.rows);
        await current.before?.(body, current.rows);
        // Like the data plane, refuse a batch that does not continue the tail.
        if (body.prev_seq !== current.rows.length) throw conflict();
        const appended = body.messages.map((message, at) => ({
          ...message,
          seq: body.prev_seq + at + 1,
        }));
        current.rows.push(...appended);
        return { count: appended.length, messages: appended };
      } finally {
        current.active--;
      }
    },
    async deleteSession() {},
    async listSessions() {
      return { items: [] };
    },
    async getMessage() {
      return undefined;
    },
  };
  return store as unknown as MemoryStore & {
    line(sessionId: string): StoreLine;
    listMessages: MemoryStore['listMessages'];
  };
}

const openQueue = (
  store: MemoryStore,
  sessionId = id,
  options: Record<string, unknown> = { appendDebounceMs: 0 },
) => new SessionJournal(store, dshCodec, options).open(sessionId);

// Message fixtures for the extraction toggle. `userText` is a codec-level
// payload; the `live*` events are full envelopes that `validateStoredEvents`
// accepts, so a mounted handle can carry them too.
const userText = (
  seq: number,
  text = '你好',
  source: Record<string, unknown> = { kind: 'user' },
): Payload =>
  ({
    type: 'user/message',
    seq,
    time: 1000 + seq,
    surfaceOp: 'append',
    data: { source, content: [{ type: 'text', text }] },
  }) as Payload;
const liveUser = (
  seq: number,
  text = '你好',
  source: Record<string, unknown> = { kind: 'user' },
): Payload =>
  ({
    type: 'user/message',
    seq,
    time: 1000 + seq,
    surfaceOp: 'append',
    data: { id: 'm' + seq, role: 'user', source, content: [{ type: 'text', text }] },
  }) as Payload;
const liveAssistant = (seq: number, text = '回答'): Payload =>
  ({
    type: 'assistant/message',
    seq,
    time: 1000 + seq,
    surfaceOp: 'append',
    data: {
      message: {
        id: 'a' + seq,
        role: 'assistant',
        source: { kind: 'model', provider: 'p', model: 'm' },
        content: [{ type: 'text', text }],
      },
    },
  }) as Payload;
const liveToolCall = (seq: number, callId = 'c' + seq, name = 'run', args = '{}'): Payload =>
  ({
    type: 'tool/call',
    seq,
    time: 1000 + seq,
    data: { callId, name, arguments: args },
  }) as Payload;
const liveToolResult = (seq: number, callId = 'c' + (seq - 1), text = 'done'): Payload =>
  ({
    type: 'tool/result',
    seq,
    time: 1000 + seq,
    surfaceOp: 'append',
    data: {
      message: {
        id: 'r' + seq,
        role: 'tool',
        source: { kind: 'tool', callId },
        content: [{ type: 'text', text }],
        toolCallId: callId,
      },
    },
  }) as Payload;
const asRecord = (payload: Payload): DshEvent =>
  ({
    id: 'dsh:' + payload.seq,
    type: payload.type,
    timestamp: new Date(payload.time).toISOString(),
    payload,
  }) as DshEvent;
const rowFlags = (line: StoreLine): boolean[] =>
  line.rows.map((row) => row.skip_extract as boolean);

const rowIds = (line: StoreLine): Array<string | undefined> =>
  line.rows.map((row) => row.id as string | undefined);
const lengths = (line: StoreLine): number[] => line.calls.map((call) => call.messages.length);
const sent = (line: StoreLine): Array<[number, number]> =>
  line.calls.map((call) => [call.prev_seq, call.messages.length] as [number, number]);

const reason = (error: unknown): unknown =>
  error instanceof AggregateError ? error.errors[0] : error;

// Reach a paused queue: the only write so far, [0, 2], failed as `unavailable`
// and stays retained with its key.
async function paused(store: MemoryStore & { line(sessionId: string): StoreLine }) {
  const queue = await openQueue(store);
  store.line(id).hooks.push(async () => {
    throw unavailable();
  });
  await assert.rejects(
    queue.append(records(0, 1), 0),
    (error: SessionStoreError) => error.kind === 'unavailable',
  );
  assert.equal(store.line(id).calls.length, 1, 'a failed write is not retried on its own');
  assert.equal(queue.failure, undefined, 'a transient failure does not retire the line');
  return queue;
}

/** The mounted surface the tests drive: loose on purpose, the listeners are untyped. */
interface TestContext {
  emit(event: string, ...args: unknown[]): void;
  parallel(event: string, ...args: unknown[]): Promise<unknown[]>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sessionPersistence: any;
}

async function mount(
  t: { onTestFinished(fn: () => unknown): void },
  store: MemoryStore,
  options: Record<string, unknown> = {},
): Promise<TestContext> {
  const ctx = new Context();
  t.onTestFinished(() => ctx.fiber.dispose());
  await ctx.plugin(
    DshSessionPersistence,
    new SessionJournal(store, dshCodec, { appendDebounceMs: 0, ...options }),
  );
  return ctx as unknown as TestContext;
}

// One `turn/start` record whose `data.x` has a fixed UTF-16 length and whose
// single-record request body is exactly `target` bytes.
const UNITS = 700_000;
function sized(journal: SessionJournal, seq: number, target: number): DshEvent {
  const build = (drop: number): DshEvent =>
    record(seq, {
      x:
        'é'.repeat(drop % 2) +
        'y'.repeat(drop >> 1) +
        '中'.repeat(UNITS - (drop >> 1) - (drop % 2)),
    })!;
  const size = (rec: DshEvent): number => bodyBytes(journal, [rec], seq);
  const made = build(size(build(0)) - target);
  assert.equal(size(made), target, 'the fixture record must have the exact wire size');
  return made;
}

test('an idle queue starts on a microtask and sends the events of one tick together', async () => {
  const store = memoryStore();
  const queue = await openQueue(store);
  const pending = [
    queue.append(records(0)!),
    queue.append(records(1)!),
    queue.append(records(2, 3)!),
  ];
  assert.equal(
    store.line(id).calls.length,
    0,
    'nothing is sent inside the tick that queued the events',
  );
  await Promise.resolve();
  assert.equal(
    store.line(id).calls.length,
    1,
    'the send starts on a microtask, without a fixed wait',
  );
  await Promise.all(pending);
  assert.deepEqual(lengths(store.line(id)), [4], 'the events of one tick share one request');
  assert.deepEqual(rowIds(store.line(id)), ['hmsg-0', 'hmsg-1', 'hmsg-2', 'hmsg-3']);
  assert.equal(queue.next, 4);
  await queue.close();
});

test('one request is in flight at a time and the backlog joins the next batch', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const gate = deferred();
  line.hooks.push(() => gate.promise);
  const queue = await openQueue(store);
  const first = queue.append(records(0)!, 0);
  await turn();
  assert.deepEqual(lengths(line), [1]);

  const later = [
    queue.append(records(1)!, 1),
    queue.append(records(2)!, 2),
    queue.append(records(3, 4)!, 3),
  ];
  try {
    await turn();
    assert.deepEqual(lengths(line), [1], 'nothing is sent beside the pending request');
  } finally {
    gate.resolve();
  }

  await Promise.all([first, ...later]);
  assert.deepEqual(
    sent(line),
    [
      [0, 1],
      [1, 4],
    ],
    'the backlog that collected in flight is sent together',
  );
  assert.ok(
    line.calls.every((call) => !call.overlap),
    'no two requests overlap',
  );
  assert.notEqual(line.calls[0]!.key, line.calls[1]!.key);
  assert.equal(queue.next, 5);
  await queue.close();
});

test('a large array is split at 100 records and resolves after its last batch', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const gate = deferred();
  const queue = await openQueue(store);
  line.hooks.push(undefined, () => gate.promise);
  const pending = queue.append(
    range(250).map((seq) => record(seq)!),
    0,
  );
  let resolved = false;
  pending.then(
    () => {
      resolved = true;
    },
    () => {},
  );
  try {
    await turn();
    assert.deepEqual(
      lengths(line),
      [100, 100],
      'the first batch is committed and the second is in flight',
    );
    assert.equal(line.rows.length, 100);
    assert.equal(resolved, false, 'a committed prefix is not reported as durable');
  } finally {
    gate.resolve();
  }
  await pending;
  assert.deepEqual(sent(line), [
    [0, 100],
    [100, 100],
    [200, 50],
  ]);
  assert.equal(
    new Set(line.calls.map((call) => call.key)).size,
    3,
    'each batch has its own idempotency key',
  );
  assert.deepEqual(
    rowIds(line),
    range(250).map((seq) => 'hmsg-' + seq),
  );
  assert.equal(queue.next, 250);
  await queue.close();
});

test('a large array is split where the encoded request body reaches 2 MiB', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const journal = new SessionJournal(store, dshCodec, { appendDebounceMs: 0 });
  const queue = await journal.open(id);
  const all = range(12).map((seq) =>
    record(seq, { x: '中'.repeat(100_000) + 'y'.repeat(50_000) })!,
  );
  const fits = (batch: DshEvent[]): boolean => bodyBytes(journal, batch) <= LIMIT;
  assert.ok(!fits(all), 'the fixture cannot fit in one request');
  await queue.append(all, 0);
  // The split is greedy: every batch takes as many records as the limits allow.
  const expected: Array<[number, number]> = [];
  for (let start = 0; start < all.length;) {
    let end = start + 1;
    while (end < all.length && end - start < 100 && fits(all.slice(start, end + 1))) end++;
    expected.push([start, end - start]);
    start = end;
  }
  assert.deepEqual(sent(line), expected);
  assert.equal(
    line.calls[0]!.bytes,
    bodyBytes(journal, all.slice(0, expected[0]![1])),
    'the first batch is filled to the limit',
  );
  assert.ok(line.calls.every((call) => call.bytes <= LIMIT));
  await queue.close();
});

test('a request body of exactly 2 MiB is sent, and the next record starts a new batch', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const journal = new SessionJournal(store, dshCodec, { appendDebounceMs: 0 });
  const queue = await journal.open(id);
  const first = record(0)!;
  // The second record fills the request up to its last free byte.
  const second = sized(journal, 1, LIMIT - (journal.encodeRecord(first, 0).bytes - 1) - 1);
  await queue.append([first, second, record(2)!], 0);
  assert.deepEqual(sent(line), [
    [0, 2],
    [2, 1],
  ]);
  assert.equal(
    line.calls[0]!.bytes,
    LIMIT,
    'a batch is measured by its encoded body, not by an estimate with slack',
  );

  line.calls.length = 0;
  // One record that fills a whole request is still sent, alone.
  await queue.append([sized(journal, 3, LIMIT), record(4)!], 3);
  assert.deepEqual(sent(line), [
    [3, 1],
    [4, 1],
  ]);
  assert.equal(line.calls[0]!.bytes, LIMIT);
  assert.deepEqual(rowIds(line), ['hmsg-0', 'hmsg-1', 'hmsg-2', 'hmsg-3', 'hmsg-4']);
  await queue.close();
});

test('a single record that does not fit a 2 MiB request fails before anything is sent', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const journal = new SessionJournal(store, dshCodec, { appendDebounceMs: 0 });
  const queue = await journal.open(id);
  const tooLarge = /Runtime record exceeds the message batch byte limit/;
  await assert.rejects(queue.append([sized(journal, 0, LIMIT + 1), record(1)!], 0), tooLarge);
  assert.deepEqual(lengths(line), [], 'the oversized record is never submitted');
  await assert.rejects(queue.flush(), tooLarge);
  await assert.rejects(queue.close(), tooLarge);
});

test('an exhausted unavailable result fails the current append and flush, and the next flush resends the batch', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const gate = deferred();
  const queue = await openQueue(store);
  await queue.append(records(0)!, 0);
  assert.deepEqual(lengths(line), [1]);

  line.hooks.push(async () => {
    await gate.promise;
    throw unavailable();
  });
  const current = queue.append(records(1, 2)!, 1);
  const waiting = queue.flush();
  await turn();
  assert.deepEqual(lengths(line), [1, 2], 'the batch under test is in flight');
  gate.resolve();
  await assert.rejects(
    current,
    (error: SessionStoreError) => error.kind === 'unavailable',
    'the current append fails promptly',
  );
  await assert.rejects(
    waiting,
    (error: SessionStoreError) => error.kind === 'unavailable',
    'a waiting flush fails promptly',
  );
  assert.equal(queue.next, 1, 'an unconfirmed batch does not advance the tail');

  // The automatic path is paused: a later event waits in order and is not sent.
  const later = queue.append(records(3)!, 3);
  const laterState = outcome(later);
  await turn();
  assert.deepEqual(lengths(line), [1, 2], 'nothing is retried without an explicit flush');
  assert.deepEqual(rowIds(line), ['hmsg-0']);
  assert.equal(laterState.settled, false, 'a transient failure is not reported to a later append');

  await Promise.all([queue.flush(), later]);
  assert.deepEqual(
    sent(line),
    [
      [0, 1],
      [1, 2],
      [1, 2],
      [3, 1],
    ],
    'the confirmed prefix is not resent',
  );
  assert.equal(line.calls[2]!.key, line.calls[1]!.key, 'the retained batch keeps its key');
  assert.deepEqual(line.calls[2]!.messages, line.calls[1]!.messages, 'and its content');
  assert.deepEqual(rowIds(line), ['hmsg-0', 'hmsg-1', 'hmsg-2', 'hmsg-3']);
  assert.equal(queue.next, 4);
  await queue.close();
});

test('concurrent flushes share one re-drive', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const queue = await paused(store);
  const gate = deferred();
  line.hooks.push(() => gate.promise);
  const flushes = [queue.flush(), queue.flush(), queue.flush()];
  try {
    await turn();
    assert.deepEqual(
      sent(line),
      [
        [0, 2],
        [0, 2],
      ],
      'three callers run one attempt',
    );
  } finally {
    gate.resolve();
  }
  await Promise.all(flushes);
  assert.equal(line.calls.length, 2, 'the callers that shared the attempt do not run another');
  assert.deepEqual(rowIds(line), ['hmsg-0', 'hmsg-1']);
});

test('a failed re-drive pauses again until the next explicit flush', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const queue = await paused(store);
  line.hooks.push(async () => {
    throw unavailable();
  });
  await assert.rejects(queue.flush(), (error: SessionStoreError) => error.kind === 'unavailable');
  await turn();
  assert.deepEqual(
    sent(line),
    [
      [0, 2],
      [0, 2],
    ],
    'one explicit flush runs one attempt',
  );
  assert.deepEqual(rowIds(line), []);

  await queue.flush();
  assert.deepEqual(sent(line), [
    [0, 2],
    [0, 2],
    [0, 2],
  ]);
  assert.equal(
    new Set(line.calls.map((call) => call.key)).size,
    1,
    'every attempt posts the same batch',
  );
  assert.equal(new Set(line.calls.map((call) => call.prev_seq)).size, 1, 'at the same position');
  assert.deepEqual(rowIds(line), ['hmsg-0', 'hmsg-1']);
  await queue.close();
});

test('appends offered while paused wait in order, and one flush sends them together', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const queue = await paused(store);
  const resolved: number[] = [];
  const held: Array<Promise<unknown>> = [];
  for (const seq of [2, 3, 4]) {
    held.push(
      queue.append(records(seq)!, seq).then(() => {
        resolved.push(seq);
      }),
    );
    await turn();
  }
  assert.deepEqual(sent(line), [[0, 2]], 'no append drives a paused line, in any tick');
  assert.deepEqual(resolved, []);

  await Promise.all([queue.flush(), ...held]);
  assert.deepEqual(
    sent(line),
    [
      [0, 2],
      [0, 2],
      [2, 3],
    ],
    'the retained batch, then the waiting appends',
  );
  assert.deepEqual(resolved, [2, 3, 4], 'appends resolve in the order they were offered');
  assert.deepEqual(
    rowIds(line),
    range(5).map((seq) => 'hmsg-' + seq),
  );
  await queue.close();
});

test('an append queued behind a failing request is not reported with it', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const gate = deferred();
  const queue = await openQueue(store);
  line.hooks.push(async () => {
    await gate.promise;
    throw unavailable();
  });
  const current = queue.append(records(0, 1)!, 0);
  await turn();
  const behind = queue.append(records(2)!, 2);
  const behindState = outcome(behind);

  gate.resolve();
  await assert.rejects(
    current,
    (error: SessionStoreError) => error.kind === 'unavailable',
    'the append in flight is reported',
  );
  await turn();
  assert.equal(behindState.settled, false, 'an append whose request was never sent is not');
  assert.deepEqual(sent(line), [[0, 2]]);
  assert.deepEqual(rowIds(line), []);

  await Promise.all([queue.flush(), behind]);
  assert.deepEqual(sent(line), [
    [0, 2],
    [0, 2],
    [2, 1],
  ]);
  assert.deepEqual(rowIds(line), ['hmsg-0', 'hmsg-1', 'hmsg-2']);
  await queue.close();
});

test('a failed re-drive reports its flush and keeps the waiting appends for the next one', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const queue = await paused(store);
  const held = [queue.append(records(2)!, 2), queue.append(records(3)!, 3)];
  const states = held.map(outcome);
  line.hooks.push(async () => {
    throw unavailable();
  });
  await assert.rejects(queue.flush(), (error: SessionStoreError) => error.kind === 'unavailable');
  await turn();
  assert.deepEqual(
    sent(line),
    [
      [0, 2],
      [0, 2],
    ],
    'only the retained batch is posted again',
  );
  assert.deepEqual(
    states.map((state) => state.settled),
    [false, false],
    'an append is not failed by the retry of an earlier batch',
  );

  await Promise.all([queue.flush(), ...held]);
  assert.deepEqual(sent(line), [
    [0, 2],
    [0, 2],
    [0, 2],
    [2, 2],
  ]);
  assert.deepEqual(
    rowIds(line),
    range(4).map((seq) => 'hmsg-' + seq),
  );
  await queue.close();
});

test('when their own batch fails, waiting appends are reported and the appends behind them wait', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const gate = deferred();
  const queue = await paused(store);
  const first = queue.append(records(2, 3)!, 2);
  const firstState = outcome(first);
  // The re-drive confirms the retained batch; the batch behind it fails.
  line.hooks.push(undefined, async () => {
    await gate.promise;
    throw unavailable();
  });
  const flushing = queue.flush();
  await turn();
  assert.deepEqual(
    sent(line),
    [
      [0, 2],
      [0, 2],
      [2, 2],
    ],
    'the retained batch is confirmed and the next one is in flight',
  );
  assert.deepEqual(rowIds(line), ['hmsg-0', 'hmsg-1']);

  const behind = queue.append(records(4)!, 4);
  const behindState = outcome(behind);
  gate.resolve();
  await assert.rejects(
    first,
    (error: SessionStoreError) => error.kind === 'unavailable',
    'an append is reported when its own request fails',
  );
  await assert.rejects(flushing, (error: SessionStoreError) => error.kind === 'unavailable');
  assert.equal(firstState.status, 'rejected');
  assert.equal(behindState.settled, false, 'the append queued behind that request keeps waiting');
  assert.equal(queue.next, 2);

  await Promise.all([queue.flush(), behind]);
  assert.deepEqual(
    sent(line),
    [
      [0, 2],
      [0, 2],
      [2, 2],
      [2, 2],
      [4, 1],
    ],
    'the second retained batch keeps its place',
  );
  assert.equal(line.calls[3]!.key, line.calls[2]!.key, 'and its key');
  assert.deepEqual(
    rowIds(line),
    range(5).map((seq) => 'hmsg-' + seq),
  );
  await queue.close();
});

test('a permanent failure is reported to the appends waiting behind the batch', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const queue = await openQueue(store);
  line.hooks.push(async () => {
    throw unavailable();
  });
  await assert.rejects(
    queue.append(records(0)!, 0),
    (error: SessionStoreError) => error.kind === 'unavailable',
  );
  const held = [queue.append(records(1)!, 1), queue.append(records(2)!, 2)];
  for (const pending of held) outcome(pending);
  // On the re-drive, another writer's content occupies the retained position.
  line.rows.push({ ...dshCodec.encodeMessage(record(0, { turn: 99 })!, 0), seq: 1 });
  await assert.rejects(
    queue.flush(),
    (error: SessionStoreError) => error.code === 'SESSION_MESSAGE_POSITION_CONFLICT',
  );
  for (const pending of held)
    await assert.rejects(pending, (error: unknown) => error === queue.failure);
  await assert.rejects(queue.close(), (error: unknown) => error === queue.failure);
  assert.deepEqual(lengths(line), [1, 1], 'nothing is sent past the failed position');
});

test('a flush called during a pause also waits for the appends offered during it', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const gate = deferred();
  const queue = await paused(store);
  const held = queue.append(records(2)!, 2);
  line.hooks.push(undefined, () => gate.promise);
  const flushing = queue.flush();
  const flushed = outcome(flushing);
  try {
    await turn();
    assert.deepEqual(
      sent(line),
      [
        [0, 2],
        [0, 2],
        [2, 1],
      ],
      'the retained batch is confirmed and the waiting append is in flight',
    );
    assert.equal(flushed.settled, false, 'the flush covers the append offered during the pause');
  } finally {
    gate.resolve();
  }
  await Promise.all([flushing, held]);
  assert.equal(flushed.status, 'resolved');
  await queue.close();
});

test('after a pause is recovered, appends are sent on their own again', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const queue = await paused(store);
  await queue.flush();
  await queue.append(records(2)!, 2);
  assert.deepEqual(
    sent(line),
    [
      [0, 2],
      [0, 2],
      [2, 1],
    ],
    'no explicit flush is needed once the line has recovered',
  );
  await queue.close();
});

test('an append offered after an explicit flush in the same tick is sent with its re-drive', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const queue = await paused(store);
  const flushing = queue.flush();
  const late = queue.append(records(2)!, 2);
  await Promise.all([flushing, late]);
  assert.deepEqual(sent(line), [
    [0, 2],
    [0, 2],
    [2, 1],
  ]);
  await queue.close();
});

test('an append canceled while it waits in a paused queue is not sent when the line resumes', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const queue = await paused(store);
  const controller = new AbortController();
  const reason = new Error('cancelled while waiting');
  const canceled = queue.append(records(2)!, 2, undefined, controller.signal);
  controller.abort(reason);
  const flushing = queue.flush();
  await assert.rejects(canceled, (error: unknown) => error === reason);
  await flushing;
  assert.deepEqual(
    sent(line),
    [
      [0, 2],
      [0, 2],
    ],
    'the canceled append is not sent',
  );
  await queue.close();
  assert.deepEqual(rowIds(line), ['hmsg-0', 'hmsg-1']);
});

test('close drains a paused queue', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const gate = deferred();
  const queue = await paused(store);
  const held = queue.append(records(2)!, 2);
  line.hooks.push(() => gate.promise);
  let closed = false;
  const closing = queue.close().then(() => {
    closed = true;
  });
  try {
    await turn();
    assert.deepEqual(
      sent(line),
      [
        [0, 2],
        [0, 2],
      ],
      'close drives the retained batch again',
    );
    assert.equal(closed, false, 'close waits for the retained batch');
  } finally {
    gate.resolve();
  }
  await Promise.all([closing, held]);
  assert.deepEqual(
    sent(line),
    [
      [0, 2],
      [0, 2],
      [2, 1],
    ],
    'and for the append that waited behind it',
  );
  assert.deepEqual(rowIds(line), ['hmsg-0', 'hmsg-1', 'hmsg-2']);
});

test('a close that fails is the last answer for the appends still waiting', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const queue = await paused(store);
  const held = queue.append(records(2)!, 2);
  line.hooks.push(async () => {
    throw unavailable();
  });
  const closing = assert.rejects(
    queue.close(),
    (error: SessionStoreError) => error.kind === 'unavailable',
  );
  await assert.rejects(
    held,
    (error: SessionStoreError) => error.kind === 'unavailable',
    'a closed line can no longer store the append, so it is not left waiting',
  );
  await closing;
  assert.deepEqual(
    sent(line),
    [
      [0, 2],
      [0, 2],
    ],
    'the waiting append is not sent past the failed batch',
  );
  assert.deepEqual(rowIds(line), []);
});

test('a batch whose commit could not be confirmed is reconciled at its position when flushed', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const queue = await openQueue(store);
  // The write lands but its response is lost, and the range read fails too.
  line.hooks.push(async (body, rows) => {
    rows.push(...body.messages.map((message, at) => ({ ...message, seq: body.prev_seq + at + 1 })));
    throw unavailable();
  });
  line.readHooks.push(async () => {
    throw unavailable();
  });
  await assert.rejects(
    queue.append(records(0, 1)!, 0),
    (error: SessionStoreError) => error.kind === 'unavailable',
  );
  assert.deepEqual(rowIds(line), ['hmsg-0', 'hmsg-1'], 'the remote commit stays in place');
  assert.equal(queue.next, 0, 'the tail does not advance on an unconfirmed batch');
  const held = queue.append(records(2)!, 2);

  // The resend meets the committed position: it is verified there, not written twice.
  await Promise.all([queue.flush(), held]);
  assert.deepEqual(sent(line), [
    [0, 2],
    [0, 2],
    [2, 1],
  ]);
  assert.equal(line.calls[1]!.key, line.calls[0]!.key);
  assert.deepEqual(rowIds(line), ['hmsg-0', 'hmsg-1', 'hmsg-2']);
  assert.equal(queue.next, 3);
  await queue.close();
});

test('a permanent failure stays failed and is reported by every later operation', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const queue = await openQueue(store);
  // Another writer's content occupies the position this batch claims.
  line.hooks.push(async (body, rows) => {
    rows.push({ ...dshCodec.encodeMessage(record(0, { turn: 99 })!, 0), seq: 1 });
    throw unavailable();
  });
  const current = queue.append(records(0)!, 0);
  const waiting = queue.flush();
  await assert.rejects(current, (error: SessionStoreError) => error.kind === 'conflict');
  await assert.rejects(waiting, (error: SessionStoreError) => error.kind === 'conflict');
  const failure = queue.failure as SessionStoreError;
  assert.equal(failure.code, 'SESSION_MESSAGE_POSITION_CONFLICT');

  await assert.rejects(queue.flush(), (error: unknown) => error === failure);
  await assert.rejects(queue.append(records(1)!, 1), (error: unknown) => error === failure);
  await assert.rejects(
    queue.appendAll([[record(1)!]], 1),
    (error: unknown) => error === failure,
    'a batch-split write is not left pending on a failed line',
  );
  await assert.rejects(queue.close(), (error: unknown) => error === failure);
  assert.deepEqual(lengths(line), [1], 'nothing is sent past the failed position');
});

test('an append that claims another position is submitted there on its own', async () => {
  const store = memoryStore();
  const line = store.line(id);
  // Rows 0 to 2 are already committed.
  line.rows.push(
    ...records(0, 1, 2)!.map((rec) => ({
      ...dshCodec.encodeMessage(rec, rec.payload.seq),
      seq: rec.payload.seq + 1,
    })),
  );
  const queue = await openQueue(store);
  assert.equal(queue.next, 3);
  // Re-submitting a committed prefix is verified in place instead of written again.
  await Promise.all([queue.append(records(0, 1)!, 0), queue.append(records(3)!, 3)]);
  assert.deepEqual(
    sent(line),
    [
      [0, 2],
      [3, 1],
    ],
    'records that are not contiguous never share a batch',
  );
  assert.deepEqual(rowIds(line), ['hmsg-0', 'hmsg-1', 'hmsg-2', 'hmsg-3']);
  assert.equal(queue.next, 4);
  await queue.close();
});

test('flush waits for the events queued at the call and no later ones', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const first = deferred();
  const second = deferred();
  line.hooks.push(
    () => first.promise,
    () => second.promise,
  );
  const queue = await openQueue(store);
  const early = queue.append(records(0)!, 0);
  await turn();
  const flushing = queue.flush();
  const late = queue.append(records(1)!, 1);
  let flushed = false;
  flushing.then(
    () => {
      flushed = true;
    },
    () => {},
  );
  let settled = false;
  late.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );

  first.resolve();
  try {
    await turn();
    assert.equal(flushed, true, 'the flush returns once its own event is confirmed');
    assert.equal(settled, false, 'the later event is still in flight');
  } finally {
    second.resolve();
  }

  await Promise.all([early, late, queue.close()]);
  assert.deepEqual(sent(line), [
    [0, 1],
    [1, 1],
  ]);
});

test('close drains the whole line and then refuses appends', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const gate = deferred();
  const queue = await openQueue(store);
  line.hooks.push(() => gate.promise);
  const pending = [queue.append(records(0)!, 0)];
  await turn();
  pending.push(queue.append(records(1, 2)!, 1), queue.append(records(3)!, 3));

  let closed = false;
  const closing = queue.close().then(() => {
    closed = true;
  });
  assert.throws(() => queue.append(records(4)!, 4), /Append queue closed/);
  assert.throws(
    () => queue.appendAll([[record(4)!]], 4),
    /Append queue closed/,
    'the seed path is refused as well',
  );
  try {
    await turn();
    assert.equal(closed, false, 'close waits for the pending request and the backlog');
  } finally {
    gate.resolve();
  }
  await Promise.all([...pending, closing]);
  assert.deepEqual(sent(line), [
    [0, 1],
    [1, 3],
  ]);
  assert.equal(queue.next, 4);
});

test('an append canceled before it starts can be resubmitted at the same position', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const queue = await openQueue(store);
  const controller = new AbortController();
  const pending = queue.append(records(0)!, 0, undefined, controller.signal);
  const reason = new Error('cancelled before the request');
  controller.abort(reason);
  await assert.rejects(pending, (error: unknown) => error === reason);
  await queue.flush();
  assert.deepEqual(lengths(line), []);
  await queue.append(records(0)!, 0);
  await queue.close();
  assert.deepEqual(lengths(line), [1]);
});

function generator(seed: number) {
  return (limit: number): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % limit;
  };
}

test('appends interleaved with request turns are all stored in order without a flush', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const random = generator(20261216);
  line.before = async () => {
    for (let waits = random(5); waits; waits--) await Promise.resolve();
  };
  const queue = await openQueue(store);
  const total = 1500;
  const pending: Array<Promise<unknown>> = [];
  for (let seq = 0; seq < total; seq++) {
    pending.push(queue.append(records(seq)!, seq));
    for (let waits = random(4); waits; waits--) await Promise.resolve();
  }
  await Promise.all(pending);
  assert.deepEqual(
    rowIds(line),
    range(total).map((seq) => 'hmsg-' + seq),
    'no append is left behind',
  );
  assert.ok(line.calls.length > total / 4, 'appends that arrive in one turn share a request');
  assert.ok(
    line.calls.every((call) => !call.overlap),
    'no two requests overlap',
  );
  assert.ok(
    line.calls.every((call) => call.prev_seq === call.tail),
    'every batch continues the stored tail',
  );
  assert.equal(queue.next, total);
  await queue.close();
});

test('appends, flushes and unavailable results interleave without losing, repeating or reordering an event', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const random = generator(517);
  let flaky = true;
  // The message ids carried by a request that failed.
  const failed = new Set<string>();
  line.before = async (body) => {
    for (let waits = random(5); waits; waits--) await Promise.resolve();
    if (!flaky || random(5) !== 0) return;
    for (const message of body.messages) failed.add(message.id as string);
    throw unavailable();
  };
  const queue = await openQueue(store);
  const total = 1500;
  const pending: Array<Promise<unknown>> = [];
  let refusedAppends = 0;
  let refusedFlushes = 0;
  const observe = (error: unknown): boolean => {
    assert.equal((error as SessionStoreError).kind, 'unavailable', 'no failure becomes permanent');
    return true;
  };
  for (let seq = 0; seq < total; seq++) {
    pending.push(
      queue.append(records(seq)!, seq).catch((error: unknown) => {
        observe(error);
        refusedAppends++;
        assert.ok(failed.has('hmsg-' + seq), 'only an append whose own request failed is reported');
      }),
    );
    if (random(7) === 0)
      pending.push(
        queue.flush().catch((error: unknown) => {
          observe(error);
          refusedFlushes++;
        }),
      );
    for (let waits = random(4); waits; waits--) await Promise.resolve();
  }
  flaky = false;
  for (let attempts = 0; line.rows.length < total; attempts++) {
    assert.ok(attempts < 100, 'an explicit flush recovers the queue once the data plane answers');
    await queue.flush().catch(observe);
    for (let waits = 0; waits < 8; waits++) await Promise.resolve();
  }
  await Promise.all(pending);
  assert.ok(refusedAppends > total / 20, 'the fixture refused a fair share of appends');
  assert.ok(refusedFlushes > total / 50, 'and of flushes');
  assert.deepEqual(
    rowIds(line),
    range(total).map((seq) => 'hmsg-' + seq),
    'every event is stored once, in order',
  );
  assert.ok(
    line.calls.every((call) => !call.overlap),
    'no two requests overlap',
  );
  assert.ok(
    line.calls.every((call) => call.prev_seq === call.tail),
    'a resend keeps the position of its batch',
  );
  assert.equal(queue.next, total);
  await queue.close();
});

test('a line rides out an outage: appends offered through failed re-drives all land in order', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const queue = await openQueue(store);
  await queue.append(records(0)!, 0);
  line.hooks.push(async () => {
    throw unavailable();
  });
  await assert.rejects(
    queue.append(records(1, 2)!, 1),
    (error: SessionStoreError) => error.kind === 'unavailable',
  );

  // Three rounds of outage: events keep arriving and every flush fails.
  const held: Array<Promise<unknown>> = [];
  const resolved: number[] = [];
  for (let round = 0; round < 3; round++) {
    for (let seq = 3 + round * 40; seq < 43 + round * 40; seq++) {
      held.push(
        queue.append(records(seq)!, seq).then(() => {
          resolved.push(seq);
        }),
      );
    }
    await turn();
    line.hooks.push(async () => {
      throw unavailable();
    });
    await assert.rejects(queue.flush(), (error: SessionStoreError) => error.kind === 'unavailable');
  }
  assert.deepEqual(resolved, [], 'no append offered during the outage is settled');
  assert.deepEqual(rowIds(line), ['hmsg-0']);
  assert.deepEqual(
    lengths(line),
    [1, 2, 2, 2, 2],
    'each explicit flush ran one attempt, of the retained batch only',
  );

  // The data plane answers again: one flush stores the whole backlog.
  await Promise.all([queue.flush(), ...held]);
  assert.deepEqual(
    lengths(line),
    [1, 2, 2, 2, 2, 2, 100, 20],
    'the retained batch once more, then the backlog in two requests',
  );
  assert.deepEqual(
    resolved,
    range(120).map((seq) => seq + 3),
    'appends resolve in the order they were offered',
  );
  assert.deepEqual(
    rowIds(line),
    range(123).map((seq) => 'hmsg-' + seq),
  );
  assert.equal(queue.next, 123);
  await queue.close();
});

test('live events share one request per tick, and the next session/flush resends a failed write', async (t) => {
  const store = memoryStore({ header });
  const line = store.line(id);
  const ctx = await mount(t, store);
  const persistence = ctx.sessionPersistence;
  const handle = await persistence.create(header as never);
  for (const seq of [0, 1, 2]) ctx.emit('session/event', { id }, event(seq));
  await turn();
  assert.deepEqual(lengths(line), [3], 'the events of one tick share one request');

  line.hooks.push(async () => {
    throw unavailable();
  });
  for (const seq of [3, 4]) ctx.emit('session/event', { id }, event(seq));
  const waiting = ctx.parallel('session/flush', { id });
  await assert.rejects(
    waiting,
    (error: unknown) => (reason(error) as SessionStoreError).kind === 'unavailable',
    'a flush waiting on the failed write fails promptly',
  );

  ctx.emit('session/event', { id }, event(5));
  await turn();
  assert.deepEqual(lengths(line), [3, 2], 'the automatic path stays paused');
  assert.deepEqual(rowIds(line), ['hmsg-0', 'hmsg-1', 'hmsg-2']);

  await ctx.parallel('session/flush', { id });
  // The retained batch is posted again unchanged, behind its own key; the later event follows it.
  assert.deepEqual(sent(line), [
    [0, 3],
    [3, 2],
    [3, 2],
    [5, 1],
  ]);
  assert.equal(line.calls[2]!.key, line.calls[1]!.key);
  assert.deepEqual(line.calls[2]!.messages, line.calls[1]!.messages);
  assert.deepEqual(await persistence.stat(id), { header, revision: '6', eventCount: 6 });
  await handle.close();
});

test('a live event refused before it reaches the queue is reported by flush and close', async (t) => {
  const store = memoryStore({ header });
  const line = store.line(id);
  const ctx = await mount(t, store);
  const persistence = ctx.sessionPersistence;
  const handle = await persistence.create(header as never);
  // No Date can represent this time, so the event cannot be encoded for storage.
  ctx.emit(
    'session/event',
    { id },
    { type: 'turn/start', seq: 0, time: Number.MAX_SAFE_INTEGER, data: {} },
  );
  ctx.emit('session/event', { id }, event(1));
  await turn();
  assert.deepEqual(lengths(line), [], 'nothing is stored past the refused event');
  await assert.rejects(handle.flush(), RangeError);
  await assert.rejects(
    ctx.parallel('session/flush', { id }),
    (error: unknown) => reason(error) instanceof RangeError,
  );
  await assert.rejects(
    persistence.flush(),
    (error: unknown) =>
      error instanceof AggregateError && (error as AggregateError).errors[0] instanceof RangeError,
  );
  await assert.rejects(handle.close(), RangeError, 'a later close still reports the lost event');
});

test('a live event offered to a paused queue is retained, also in the tick of an explicit flush', async (t) => {
  const store = memoryStore({ header });
  const line = store.line(id);
  const ctx = await mount(t, store);
  const persistence = ctx.sessionPersistence;
  const handle = await persistence.create(header as never);
  line.hooks.push(undefined, async () => {
    throw unavailable();
  });
  ctx.emit('session/event', { id }, event(0));
  await turn();
  ctx.emit('session/event', { id }, event(1));
  await turn();
  assert.deepEqual(rowIds(line), ['hmsg-0'], 'the second write failed and paused the queue');

  // The flush is called first and the event arrives after it, all in one tick.
  const flushing = ctx.parallel('session/flush', { id });
  ctx.emit('session/event', { id }, event(2));
  await flushing;
  assert.deepEqual(
    sent(line),
    [
      [0, 1],
      [1, 1],
      [1, 1],
      [2, 1],
    ],
    'the queue recovers instead of retiring',
  );
  assert.deepEqual(rowIds(line), ['hmsg-0', 'hmsg-1', 'hmsg-2']);
  await handle.close();
});

test('a large direct append resolves only after every batch is confirmed', async (t) => {
  const store = memoryStore({ header });
  const line = store.line(id);
  const ctx = await mount(t, store);
  const persistence = ctx.sessionPersistence;
  const handle = await persistence.create(header as never);
  const gate = deferred();
  line.hooks.push(undefined, () => gate.promise);
  const pending = handle.append(range(250).map((seq) => event(seq)) as never);
  let resolved = false;
  pending.then(
    () => {
      resolved = true;
    },
    () => {},
  );
  try {
    await turn();
    assert.deepEqual(
      lengths(line),
      [100, 100],
      'the first batch is stored and the second is in flight',
    );
    assert.equal(line.rows.length, 100);
    assert.equal(resolved, false, 'a committed prefix is not reported as durable');
  } finally {
    gate.resolve();
  }
  await pending;
  assert.deepEqual(sent(line), [
    [0, 100],
    [100, 100],
    [200, 50],
  ]);
  assert.deepEqual(await persistence.stat(id), { header, revision: '250', eventCount: 250 });
  await handle.close();
});

test('a direct append that cannot be confirmed rejects, a later one waits, and a read resends both', async (t) => {
  const store = memoryStore({ header });
  const line = store.line(id);
  const ctx = await mount(t, store);
  const persistence = ctx.sessionPersistence;
  const handle = await persistence.create(header as never);
  line.hooks.push(async () => {
    throw unavailable();
  });
  await assert.rejects(
    handle.append([event(0), event(1)] as never),
    (error: SessionStoreError) => error.kind === 'unavailable',
  );
  const held = handle.append([event(2)] as never);
  const heldState = outcome(held);
  await turn();
  assert.deepEqual(rowIds(line), []);
  assert.equal(heldState.settled, false, 'a paused queue keeps a later append waiting');

  // Reading a write handle is a durability barrier too.
  assert.deepEqual(
    (await handle.read()).events.map((item: { seq: number }) => item.seq),
    [0, 1, 2],
  );
  assert.deepEqual(
    sent(line),
    [
      [0, 2],
      [0, 2],
      [2, 1],
    ],
    'the retained batch is not written twice',
  );
  assert.equal(line.calls[1]!.key, line.calls[0]!.key);
  await held;
  await handle.close();
});

test('appends offered to a paused writer wait, and the next session/flush stores them in order', async (t) => {
  const store = memoryStore({ header });
  const line = store.line(id);
  const ctx = await mount(t, store);
  const persistence = ctx.sessionPersistence;
  const handle = await persistence.create(header as never);
  line.hooks.push(undefined, async () => {
    throw unavailable();
  });
  ctx.emit('session/event', { id }, event(0));
  await turn();
  ctx.emit('session/event', { id }, event(1));
  await turn();
  assert.deepEqual(rowIds(line), ['hmsg-0'], 'the second write failed and paused the queue');

  ctx.emit('session/event', { id }, event(2));
  const direct = handle.append([event(3)] as never);
  const directState = outcome(direct);
  await turn();
  assert.deepEqual(
    lengths(line),
    [1, 1],
    'neither a live event nor a direct append drives a paused queue',
  );
  assert.equal(directState.settled, false);

  await Promise.all([ctx.parallel('session/flush', { id }), direct]);
  assert.deepEqual(
    sent(line),
    [
      [0, 1],
      [1, 1],
      [1, 1],
      [2, 2],
    ],
    'the retained batch, then the live event and the direct append behind it',
  );
  assert.deepEqual(rowIds(line), ['hmsg-0', 'hmsg-1', 'hmsg-2', 'hmsg-3']);
  assert.deepEqual(await persistence.stat(id), { header, revision: '4', eventCount: 4 });
  await handle.close();
});

test('a live event offered during a pause is not reported, and the next flush stores it', async (t) => {
  const store = memoryStore({ header });
  const line = store.line(id);
  const ctx = await mount(t, store);
  const handle = await ctx.sessionPersistence.create(header as never);
  line.hooks.push(async () => {
    throw unavailable();
  });
  const current = handle.appendLive(event(0) as never);
  await assert.rejects(
    current,
    (error: SessionStoreError) => error.kind === 'unavailable',
    'the event whose write failed is reported',
  );

  const held = handle.appendLive(event(1) as never);
  const heldState = outcome(held);
  await turn();
  assert.equal(heldState.settled, false, 'an event offered during the pause is held, not reported');
  assert.deepEqual(lengths(line), [1]);

  await Promise.all([handle.flush(), held]);
  assert.deepEqual(sent(line), [
    [0, 1],
    [0, 1],
    [1, 1],
  ]);
  assert.deepEqual(rowIds(line), ['hmsg-0', 'hmsg-1']);
  await handle.close();
});

test('one writer waiting on its request does not hold another back', async (t) => {
  const store = memoryStore({ header });
  const ctx = await mount(t, store);
  const persistence = ctx.sessionPersistence;
  const slow = await persistence.create(header as never);
  const quick = await persistence.create({ ...header, id: other } as never);
  const gate = deferred();
  store.line(id).hooks.push(() => gate.promise);
  ctx.emit('session/event', { id }, event(0));
  ctx.emit('session/event', { id: other }, event(0));
  try {
    await turn();
    assert.deepEqual(lengths(store.line(id)), [1]);
    assert.deepEqual(lengths(store.line(other)), [1]);
    assert.deepEqual(rowIds(store.line(id)), []);
    assert.deepEqual(rowIds(store.line(other)), ['hmsg-0']);
  } finally {
    gate.resolve();
  }

  await Promise.all([slow.close(), quick.close()]);
  assert.deepEqual(rowIds(store.line(id)), ['hmsg-0']);
});

test('flush in the same tick observes a live validation failure', async (t) => {
  const ctx = await mount(t, memoryStore({ header }));
  const handle = await ctx.sessionPersistence.create(header as never);
  ctx.emit('session/event', { id }, { ...event(0), time: Number.MAX_SAFE_INTEGER });
  const result = await Promise.allSettled([handle.flush(), handle.close()]);
  assert.deepEqual(
    result.map((entry) => entry.status),
    ['rejected', 'rejected'],
  );
});

test('a later codec failure cannot orphan an earlier append promise', async () => {
  const queue = await openQueue(memoryStore());
  const first = queue.append(records(0)!, 0);
  first.catch(() => {});
  await assert.rejects(queue.append([record(1, { text: 'a'.repeat(1000001) })!], 1));
  const settled = await Promise.race([
    first.then(
      () => true,
      () => true,
    ),
    turn().then(() => false),
  ]);
  assert.equal(settled, true);
});

test('flush respects Retry-After across HTTP retry rounds', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const queue = await openQueue(store);
  const failure = unavailable();
  failure.retryAt = Date.now() + 60000;
  line.hooks.push(() => {
    throw failure;
  });
  await assert.rejects(queue.append(records(0)!, 0), (error: unknown) => error === failure);
  await assert.rejects(queue.flush(), (error: unknown) => error === failure);
  assert.equal(line.calls.length, 1);

  // A flush that Retry-After still refuses does not fail the appends waiting.
  const held = queue.append(records(1)!, 1);
  const heldState = outcome(held);
  await assert.rejects(queue.flush(), (error: unknown) => error === failure);
  assert.equal(heldState.settled, false);
  assert.equal(line.calls.length, 1);

  failure.retryAt = Date.now() - 1;
  await Promise.all([queue.flush(), held]);
  assert.deepEqual(
    sent(line),
    [
      [0, 1],
      [0, 1],
      [1, 1],
    ],
    'the retained batch, then the append that waited',
  );
  await queue.close();
});

test('one range read per lost batch, serialized across sessions, verifies every row', async () => {
  const store = memoryStore();
  const journal = new SessionJournal(store, dshCodec, { appendDebounceMs: 0 });
  const queues = await Promise.all([journal.open(id), journal.open(other)]);
  for (const queue of queues) {
    await queue.append(records(0)!, 0);
    store.line(queue.id).hooks.push((body, rows) => {
      rows.push(...body.messages.map((message, i) => ({ ...message, seq: i + 2 })));
      if (queue.id === other)
        rows[49] = { ...dshCodec.encodeMessage(record(49, { turn: -1 })!, 49), seq: 50 };
      throw unavailable();
    });
  }
  let active = 0;
  let peak = 0;
  const reads: Array<[number, number, boolean | undefined]> = [];
  const list = store.listMessages.bind(store);
  store.listMessages = (async (
    sessionId: string,
    options: { offset: number; limit: number; signal?: AbortSignal; recovery?: boolean },
  ) => {
    peak = Math.max(peak, ++active);
    reads.push([options.offset, options.limit, options.recovery]);
    try {
      await turn();
      return await list(sessionId, options);
    } finally {
      active--;
    }
  }) as typeof store.listMessages;
  const batch = range(100).map((i) => record(i + 1)!);
  await Promise.all([
    queues[0]!.append(batch, 1),
    assert.rejects(
      queues[1]!.append(batch, 1),
      (error: SessionStoreError) => error.kind === 'conflict',
    ),
  ]);
  assert.equal(queues[0]!.next, 101);
  assert.equal(queues[1]!.next, 1);
  assert.equal(peak, 1);
  assert.deepEqual(reads, [
    [1, 100, true],
    [1, 100, true],
  ]);
});

const queueFull = (error: unknown): boolean =>
  (error as SessionStoreError).code === 'SESSION_APPEND_QUEUE_FULL';

test('the count bound includes in-flight writes and overflow drains only the accepted prefix', async () => {
  const store = memoryStore();
  const queue = await openQueue(store);
  const gate = deferred();
  store.line(id).hooks.push(() => gate.promise);
  const first = queue.append(records(0)!, 0);
  await turn();
  const rest = queue.append(
    range(2047).map((i) => record(i + 1)!),
    1,
  );
  await assert.rejects(queue.append(records(2048)!, 2048), queueFull);
  const flush = assert.rejects(queue.flush(), queueFull);
  gate.resolve();
  await Promise.all([first, rest, flush]);
  assert.equal(store.line(id).rows.length, 2048);
  await assert.rejects(queue.append(records(2049)!, 2049), queueFull);
  await assert.rejects(queue.close(), queueFull);
});

test('a paused queue limits retained UTF-8 bytes independently of record count', async () => {
  const store = memoryStore();
  const queue = await paused(store);
  const text = '中'.repeat(300000);
  const held: Array<Promise<unknown>> = [];
  for (let seq = 2; seq < 20; seq++) held.push(queue.append([record(seq, { text })!], seq));
  // The accepted appends wait behind the retained batch; the next one passes 16 MiB.
  await assert.rejects(queue.append([record(20, { text })!], 20), queueFull);
  assert.equal(store.line(id).calls.length, 1, 'a waiting append is not sent on its own');

  let resolved = 0;
  for (const pending of held)
    pending.then(
      () => {
        resolved++;
      },
      () => {},
    );
  // A later flush drains what was accepted, then reports the overflow.
  await assert.rejects(queue.flush(), queueFull);
  assert.equal(resolved, held.length);
  assert.deepEqual(
    rowIds(store.line(id)),
    range(20).map((seq) => 'hmsg-' + seq),
  );
  assert.ok(
    store
      .line(id)
      .calls.slice(2)
      .every((call) => call.bytes <= LIMIT && call.messages.length <= 2),
    'the waiting records are sent two to a request',
  );
});

test('completed requests release queue capacity', async () => {
  const queue = await openQueue(memoryStore());
  for (let start = 0; start < 4096; start += 2048) {
    await queue.append(
      range(2048).map((i) => record(start + i)!),
      start,
    );
  }
  await queue.close();
  assert.equal(queue.next, 4096);
});

// ------------------------------------------------------- extraction toggle

test('an extract-enabled queue flags eligible dialogue rows and keeps others skipped', async () => {
  const store = memoryStore();
  const queue = await new SessionJournal(store, dshCodec, {
    extractEnabled: true,
    appendDebounceMs: 0,
  }).open(id);
  const mixed = [
    { type: 'text', text: '请查天气' },
    { type: 'tool-call', id: 'c1', name: 'run', arguments: '{}' },
  ];
  await queue.append(
    [
      record(0)!,
      asRecord(userText(1)),
      asRecord(userText(2, '你好', { kind: 'system' })),
      asRecord({ ...userText(3), data: { source: { kind: 'user' }, content: mixed } }),
    ],
    0,
  );
  const line = store.line(id);
  assert.deepEqual(
    rowFlags(line),
    [true, false, true, true],
    'only the plain user text row is extractable, mixed rows stay skipped',
  );
  assert.deepEqual(
    line.rows.map((row) => JSON.parse(row.meta as string).harness.visibility),
    ['runtime', 'dialogue', 'runtime', 'dialogue'],
  );
  assert.equal(queue.next, 4);
  await queue.close();
});

test('the default toggle keeps eligible dialogue rows skipped', async () => {
  const store = memoryStore();
  const queue = await openQueue(store);
  await queue.append([asRecord(userText(0))], 0);
  assert.deepEqual(rowFlags(store.line(id)), [true]);
  await queue.close();
});

test('a receipt that rewrites skip_extract cannot confirm the batch', async () => {
  const store = memoryStore();
  const queue = await new SessionJournal(store, dshCodec, {
    extractEnabled: true,
    appendDebounceMs: 0,
  }).open(id);
  store.line(id).hooks.push(async (body) => {
    (body.messages[0] as { skip_extract: boolean }).skip_extract = true;
  });
  await assert.rejects(
    queue.append([asRecord(userText(0))], 0),
    /skip_extract/,
    'a flag mismatch fails the append',
  );
  assert.deepEqual(
    rowFlags(store.line(id)),
    [true],
    'the flipped row is stored but never confirmed',
  );
  assert.equal(queue.next, 0);
  await assert.rejects(queue.flush(), /skip_extract/, 'the mismatch stays a permanent failure');
});

test('seed history copied at initialization stays skip_extract=true with extraction on', async () => {
  const store = memoryStore();
  const journal = new SessionJournal(store, dshCodec, {
    extractEnabled: true,
    appendDebounceMs: 0,
  });
  const queue = await journal.create(
    id,
    'dsh/v1',
    { id, createdAt: 1000 },
    {
      records: [asRecord(userText(0)), record(1)!],
    },
  );
  await queue.close();
  assert.deepEqual(
    rowFlags(store.line(id)),
    [true, true],
    'copied initialization history is never extractable',
  );
});

test('extraction follows the toggle per instance, and an off instance still reads false rows', async (t) => {
  const store = memoryStore({ header });
  const ctx = await mount(t, store, { extractEnabled: true });
  const persistence = ctx.sessionPersistence;
  const handle = await persistence.create(header as never);
  ctx.emit('session/event', { id }, liveUser(0));
  ctx.emit('session/event', { id }, liveAssistant(1));
  ctx.emit('session/event', { id }, liveUser(2, '你好', { kind: 'system' }));
  ctx.emit('session/event', { id }, liveToolCall(3));
  ctx.emit('session/event', { id }, liveToolResult(4));
  await handle.flush();
  assert.deepEqual(rowFlags(store.line(id)), [false, false, true, false, false]);

  // A toggle-off instance reads the same log without recomputing the flags.
  const events = await new SessionJournal(store, dshCodec).records(id, 0);
  assert.deepEqual(
    events.map((item) => [item.seq, item.payload.type]),
    [
      [0, 'user/message'],
      [1, 'assistant/message'],
      [2, 'user/message'],
      [3, 'tool/call'],
      [4, 'tool/result'],
    ],
  );
  assert.equal(
    (events[1]!.payload.data.message as { content: Array<{ text: string }> }).content[0]!.text,
    '回答',
    'the projected assistant text restores from the stored rows',
  );
  assert.equal(
    (events[4]!.payload.data.message as { content: Array<{ text: string }> }).content[0]!.text,
    'done',
  );
  assert.deepEqual(
    (await handle.read()).events.map((item: { seq: number }) => item.seq),
    [0, 1, 2, 3, 4],
  );

  // Fork copies stay skipped; the fork's own new events follow the toggle.
  const fork = await persistence.forkSession(id, 'fork-session');
  assert.deepEqual(rowFlags(store.line('fork-session')), [true, true, true, true, true]);
  await fork.append([liveToolCall(5)] as never);
  assert.deepEqual(rowFlags(store.line('fork-session')), [true, true, true, true, true, false]);
  assert.equal(fork.writer!.next, 6, 'the fork tail advanced past its copied history');
  await handle.close();
  await fork.close();
});

test('standalone tool events are authoritative over mixed assistant rows', async () => {
  const store = memoryStore();
  const queue = await new SessionJournal(store, dshCodec, {
    extractEnabled: true,
    appendDebounceMs: 0,
  }).open(id);
  await queue.append(
    [
      asRecord(liveToolCall(0)),
      asRecord(liveToolResult(1)),
      asRecord({
        type: 'assistant/message',
        seq: 2,
        time: 1002,
        surfaceOp: 'append',
        data: {
          message: {
            id: 'a2',
            role: 'assistant',
            source: { kind: 'model', provider: 'p', model: 'm' },
            content: [
              { type: 'text', text: '调用了工具' },
              { type: 'tool-call', id: 'c0', name: 'run', arguments: '{}' },
            ],
          },
        },
      }),
    ],
    0,
  );
  const rows = store.line(id).rows;
  assert.deepEqual(
    rows.map((row) => row.skip_extract),
    [false, false, true],
    'tool events extract; the assistant row carrying the same call stays skipped',
  );
  assert.deepEqual(
    rows.slice(0, 2).map((row) => JSON.parse(row.meta as string).harness.extract),
    ['tool-call', 'tool-result'],
  );
  assert.deepEqual(
    (rows[0]!.parts as Array<{ type: string }>).map((part) => part.type),
    ['text', 'tool_call', 'data'],
  );
  assert.equal(
    (rows[1]!.parts as Array<{ text: string }>)[0]!.text,
    '[dsh:tool-result id=c0]\ndone',
  );
  const events = await new SessionJournal(store, dshCodec).records(id, 0);
  assert.deepEqual(
    events.map((item) => item.payload.type),
    ['tool/call', 'tool/result', 'assistant/message'],
  );
  assert.equal(
    (events[1]!.payload.data.message as { content: Array<{ text: string }> }).content[0]!.text,
    'done',
    'history reads restore the full result without the copy',
  );
  await queue.close();
});

test('the type whitelist selects independently and skips unselected events', async () => {
  const store = memoryStore();
  const queue = await new SessionJournal(store, dshCodec, {
    extractEnabled: true,
    extractTypes: ['tool/call'],
    appendDebounceMs: 0,
  }).open(id);
  await queue.append(
    [asRecord(liveToolCall(0)), asRecord(liveToolResult(1)), asRecord(userText(2))],
    0,
  );
  const rows = store.line(id).rows;
  assert.deepEqual(
    rows.map((row) => row.skip_extract),
    [false, true, true],
    'only the selected type extracts',
  );
  assert.equal(
    JSON.parse(rows[1]!.meta as string).harness.extract,
    undefined,
    'unselected events carry no extraction copy',
  );
  await queue.close();
});

test('an empty whitelist keeps every row skipped without copies', async () => {
  const store = memoryStore();
  const queue = await new SessionJournal(store, dshCodec, {
    extractEnabled: true,
    extractTypes: [],
    appendDebounceMs: 0,
  }).open(id);
  await queue.append([asRecord(userText(0)), asRecord(liveToolCall(1))], 0);
  const rows = store.line(id).rows;
  assert.deepEqual(
    rows.map((row) => row.skip_extract),
    [true, true],
  );
  assert.deepEqual(
    (rows[1]!.parts as Array<{ type: string }>).map((part) => part.type),
    ['tool_call', 'data'],
    'unselected tool events stay exactly as without extraction',
  );
  await queue.close();
});

// ---------------------------------------------------- idle batching window

test('an idle line waits out the batching window and sends the trickle together', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const store = memoryStore();
    const journal = new SessionJournal(store, dshCodec);
    assert.equal(journal.appendDebounceMs, 10, 'the shipped window is 10 ms');
    const queue = await journal.open(id);
    queue.append(records(0)!, 0).catch(() => {});
    await turn();
    assert.deepEqual(lengths(store.line(id)), [], 'the window delays the first send');
    // A second event inside the same window joins the pending batch; the send
    // only happens once the (fake) window expires.
    await vi.advanceTimersByTimeAsync(5);
    queue.append(records(1, 2)!, 1).catch(() => {});
    await vi.advanceTimersByTimeAsync(15);
    assert.deepEqual(sent(store.line(id)), [[0, 3]], 'events inside one window share one request');
    assert.equal(queue.next, 3);
    await queue.close();
  } finally {
    vi.useRealTimers();
  }
});

test('an explicit flush sends at once instead of waiting out the window', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const store = memoryStore();
    const queue = await new SessionJournal(store, dshCodec, { appendDebounceMs: 50 }).open(id);
    queue.append(records(0)!, 0).catch(() => {});
    await turn();
    assert.deepEqual(lengths(store.line(id)), [], 'the window is still running');
    // The flush drives the line without the window having expired: the batch
    // is already out while the fake clock still sits inside the window.
    await queue.flush();
    assert.deepEqual(sent(store.line(id)), [[0, 1]]);
    vi.advanceTimersByTime(50);
    assert.deepEqual(sent(store.line(id)), [[0, 1]], 'the expired window sends nothing new');
    await queue.close();
  } finally {
    vi.useRealTimers();
  }
});

test('a close drains a running window immediately, sending the trickle as one batch', async () => {
  // Fake timers: five appends arrive inside the 60 ms window, the clock is
  // advanced to just before expiry, and close must send the whole trickle as
  // one batch without the window ever expiring. No real-latency threshold is
  // involved, so a slow host cannot flip the outcome.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const store = memoryStore();
    const queue = await new SessionJournal(store, dshCodec, { appendDebounceMs: 60 }).open(id);
    const pending = [queue.append(records(0)!, 0)];
    for (let seq = 1; seq < 6; seq++) {
      await vi.advanceTimersByTimeAsync(8);
      pending.push(queue.append(records(seq)!, seq));
    }
    // 40 ms in: the window (60 ms) has not expired and nothing has been sent.
    assert.deepEqual(lengths(store.line(id)), [], 'the trickle is still inside the window');
    await Promise.all([...pending, queue.close()]);
    assert.deepEqual(sent(store.line(id)), [[0, 6]], 'the whole trickle left as one request');
  } finally {
    vi.useRealTimers();
  }
});

test('live extraction checks the exact session actor before batching', async (t) => {
  const store = memoryStore({ header });
  const ctx = new Context();
  t.onTestFinished(() => ctx.fiber.dispose());
  const session = { id };
  // The mock memoryIdentity binding flips per event, exactly like a host
  // revoking or re-pointing a session between turns.
  let actor: string | null = 'owner';
  const identities = new SessionIdentities({
    mode: 'provider',
    actorId: 'ignored-in-provider-mode',
    assistantId: 'bot',
    provider: {
      resolve: async (sessionId: string) =>
        sessionId === id && actor !== null ? { actorId: actor, assistantId: 'bot' } : undefined,
    },
  });
  await ctx.plugin(
    DshSessionPersistence,
    new SessionJournal(store, createDshCodec(), {
      extractEnabled: true,
      identity: identities,
      appendDebounceMs: 0,
    }),
  );
  const mounted = ctx as unknown as TestContext;
  const handle = await mounted.sessionPersistence.create(header);
  actor = 'different';
  mounted.emit('session/event', session, liveUser(0));
  actor = null;
  mounted.emit('session/event', session, liveToolCall(1));
  actor = 'owner';
  mounted.emit('session/event', session, liveUser(2));
  await handle.flush();
  assert.deepEqual(rowFlags(store.line(id)), [true, true, false]);
  assert.deepEqual(rowIds(store.line(id)), ['hmsg-0', 'hmsg-1', 'hmsg-2']);
  // The rows keep the writer's fixed identity regardless of the flips above.
  for (const row of store.line(id).rows) {
    assert.equal(row.actor_id, 'owner');
    assert.equal(row.assistant_id, 'bot');
  }
});

test('a recalled block survives live DSH validation and replay without becoming user input', async (t) => {
  const store = memoryStore({ header });
  const ctx = await mount(t, store, { extractEnabled: true });
  const handle = await ctx.sessionPersistence.create(header);
  const recalled = createRecallMessage(
    '[AgentArts memory]\n- [0.90] (semantic) a remembered fact',
    [
      memoryRef(
        {
          id: 'm1',
          version: '2026-12-26T00:00:00.000000000Z',
          score: 0.9,
          strategyType: 'semantic',
          content: 'a remembered fact',
        },
        0,
        20,
      ),
    ],
  );
  ctx.emit('session/event', { id }, { ...liveUser(0), data: recalled });
  ctx.emit('session/event', { id }, liveUser(1, '[AgentArts memory] literal user text'));
  await handle.flush();
  assert.deepEqual(rowFlags(store.line(id)), [true, false]);
  const { events } = await handle.read();
  assert.deepEqual(events[0].data, recalled);
});

test('provider mode never confirms a foreign actor in a receipt or its recovery page', async () => {
  const store = memoryStore({ header });
  const identity = new SessionIdentities({
    mode: 'provider',
    actorId: 'ignored',
    assistantId: 'bot',
    provider: { resolve: async () => ({ actorId: 'owner' }) },
  });
  const journal = new SessionJournal(store, createDshCodec(), { identity, appendDebounceMs: 0 });
  const writer = await journal.create(id, 'dsh/v1', header);
  store.line(id).hooks.push(async (body) => {
    body.messages[0]!.actor_id = 'wrong';
  });
  await assert.rejects(writer.append(records(0)), { code: 'SESSION_MESSAGE_POSITION_CONFLICT' });
  await assert.rejects(writer.close(), { code: 'SESSION_MESSAGE_POSITION_CONFLICT' });
});
