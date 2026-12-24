import { test } from 'vitest';
import assert from 'node:assert/strict';

import {
  SessionJournal,
  type MemoryStore,
} from '../../../../packages/dsh-agentarts-memory/src/persistence/journal.js';
import {
  dshCodec,
  type DshEvent,
} from '../../../../packages/dsh-agentarts-memory/src/persistence/message-codec.js';
import { SessionStoreError } from '../../../../packages/dsh-agentarts-memory/src/shared/session-store-error.js';

// Core semantics of the serialized append queue: coalescing, batch limits,
// the pause protocol around exhausted `unavailable` results, overflow
// refusal, reconciliation at the original position and the idle batching
// window. Ported (focused subset) from the reviewed session-persistence
// plugin suite that specified these rules.

const id = 'queue-session';
const LIMIT = 2 * 1024 * 1024;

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

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

const unavailable = (): SessionStoreError =>
  new SessionStoreError('unavailable', 'HTTP 503', { status: 503 });
const conflict = (): SessionStoreError =>
  new SessionStoreError('conflict', 'position conflict', {
    code: 'SESSION_MESSAGE_POSITION_CONFLICT',
  });

const event = (seq: number, data: Record<string, unknown> = { turn: seq }): DshEvent['payload'] =>
  ({ type: 'turn/start', seq, time: 1000 + seq, data }) as DshEvent['payload'];
const record = (
  seq: number,
  data?: Record<string, unknown>,
): { type: string; payload: DshEvent['payload'] } => ({
  type: 'turn/start',
  payload: event(seq, data),
});
const records = (...seqs: number[]) => seqs.map((seq) => record(seq));
const range = (length: number): number[] => Array.from({ length }, (_, seq) => seq);

interface StoreLine {
  rows: Array<Record<string, unknown>>;
  calls: Array<{
    prev_seq: number;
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
}

function memoryStore(): MemoryStore & { line(sessionId: string): StoreLine } {
  const lines = new Map<string, StoreLine>();
  const line = (sessionId: string): StoreLine => {
    if (!lines.has(sessionId)) {
      lines.set(sessionId, { rows: [], calls: [], hooks: [], readHooks: [], active: 0 });
    }
    return lines.get(sessionId)!;
  };
  const store = {
    line,
    async createSession(body: Record<string, unknown>) {
      return body;
    },
    async getSession(sessionId: string) {
      return {
        id: sessionId,
        meta: {
          harness: {
            format: 'dsh/v1',
            storage: 'messages/v1',
            header: { createdAt: 1000, id: sessionId },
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
        key: body.idempotency_key as string | undefined,
        messages: body.messages,
        bytes: Buffer.byteLength(JSON.stringify(body)),
        overlap: current.active > 0,
      });
      current.active++;
      try {
        await current.hooks.shift()?.(body, current.rows);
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
  return store as unknown as MemoryStore & { line(sessionId: string): StoreLine };
}

const openQueue = (
  store: MemoryStore,
  sessionId = id,
  options: Record<string, unknown> = { appendDebounceMs: 0 },
) => new SessionJournal(store, dshCodec, options).open(sessionId);

const rowIds = (line: StoreLine): Array<string | undefined> =>
  line.rows.map((row) => row.id as string | undefined);
const lengths = (line: StoreLine): number[] => line.calls.map((call) => call.messages.length);
const sent = (line: StoreLine): Array<[number, number]> =>
  line.calls.map((call) => [call.prev_seq, call.messages.length] as [number, number]);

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

test('an idle queue starts on a microtask and sends the events of one tick together', async () => {
  const store = memoryStore();
  const queue = await openQueue(store);
  const pending = [queue.append(records(0)), queue.append(records(1)), queue.append(records(2, 3))];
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
  const first = queue.append(records(0), 0);
  await turn();
  assert.deepEqual(lengths(line), [1]);

  const later = [
    queue.append(records(1), 1),
    queue.append(records(2), 2),
    queue.append(records(3, 4), 3),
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
    range(250).map((seq) => record(seq)),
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

test('an exhausted unavailable result fails the current append and flush, and the next flush resends the batch', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const gate = deferred();
  const queue = await openQueue(store);
  await queue.append(records(0), 0);
  assert.deepEqual(lengths(line), [1]);

  line.hooks.push(async () => {
    await gate.promise;
    throw unavailable();
  });
  const current = queue.append(records(1, 2), 1);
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
  const later = queue.append(records(3), 3);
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

test('appends offered while paused wait in order, and one flush sends them together', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const queue = await paused(store);
  const resolved: number[] = [];
  const held: Array<Promise<unknown>> = [];
  for (const seq of [2, 3, 4]) {
    held.push(
      queue.append(records(seq), seq).then(() => {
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
    queue.append(records(0, 1), 0),
    (error: SessionStoreError) => error.kind === 'unavailable',
  );
  assert.deepEqual(rowIds(line), ['hmsg-0', 'hmsg-1'], 'the remote commit stays in place');
  assert.equal(queue.next, 0, 'the tail does not advance on an unconfirmed batch');
  const held = queue.append(records(2), 2);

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
    rows.push({ ...dshCodec.encodeMessage(record(0, { turn: 99 }), 0), seq: 1 });
    throw unavailable();
  });
  const current = queue.append(records(0), 0);
  const waiting = queue.flush();
  await assert.rejects(current, (error: SessionStoreError) => error.kind === 'conflict');
  await assert.rejects(waiting, (error: SessionStoreError) => error.kind === 'conflict');
  const failure = queue.failure as SessionStoreError;
  assert.equal(failure.code, 'SESSION_MESSAGE_POSITION_CONFLICT');

  await assert.rejects(queue.flush(), (error: unknown) => error === failure);
  await assert.rejects(queue.append(records(1), 1), (error: unknown) => error === failure);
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
    ...records(0, 1, 2).map((rec) => ({
      ...dshCodec.encodeMessage(rec as never, rec.payload.seq),
      seq: rec.payload.seq + 1,
    })),
  );
  const queue = await openQueue(store);
  assert.equal(queue.next, 3);
  // Re-submitting a committed prefix is verified in place instead of written again.
  await Promise.all([queue.append(records(0, 1), 0), queue.append(records(3), 3)]);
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
  const early = queue.append(records(0), 0);
  await turn();
  const flushing = queue.flush();
  const late = queue.append(records(1), 1);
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

test('close drains a paused queue', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const gate = deferred();
  const queue = await paused(store);
  const held = queue.append(records(2), 2);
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
  const held = queue.append(records(2), 2);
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

test('close drains the whole line and then refuses appends', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const gate = deferred();
  const queue = await openQueue(store);
  line.hooks.push(() => gate.promise);
  const pending = [queue.append(records(0), 0)];
  await turn();
  pending.push(queue.append(records(1, 2), 1), queue.append(records(3), 3));

  let closed = false;
  const closing = queue.close().then(() => {
    closed = true;
  });
  assert.throws(() => queue.append(records(4), 4), /Append queue closed/);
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
  const pending = queue.append(records(0), 0, undefined, controller.signal);
  const reason = new Error('cancelled before the request');
  controller.abort(reason);
  await assert.rejects(pending, (error: unknown) => error === reason);
  await queue.flush();
  assert.deepEqual(lengths(line), []);
  await queue.append(records(0), 0);
  await queue.close();
  assert.deepEqual(lengths(line), [1]);
});

test('an append beyond the pending-record cap is refused and the line stays sealed', async () => {
  const store = memoryStore();
  const queue = await openQueue(store);
  await assert.rejects(
    queue.append(
      range(2500).map((seq) => record(seq)),
      0,
    ),
    (error: SessionStoreError) => error.code === 'SESSION_APPEND_QUEUE_FULL',
  );
  await assert.rejects(
    queue.append(records(0), 0),
    (error: SessionStoreError) => error.code === 'SESSION_APPEND_QUEUE_FULL',
  );
  await assert.rejects(
    queue.flush(),
    (error: SessionStoreError) => error.code === 'SESSION_APPEND_QUEUE_FULL',
  );
  await assert.rejects(
    queue.close(),
    (error: SessionStoreError) => error.code === 'SESSION_APPEND_QUEUE_FULL',
  );
});

test('a request body that reaches 2 MiB is split between batches', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const queue = await openQueue(store);
  const all = range(12).map((seq) => record(seq, { x: '中'.repeat(100_000) + 'y'.repeat(50_000) }));
  await queue.append(all as never, 0);
  assert.ok(line.calls.length >= 2, 'the oversized set does not fit one request');
  assert.ok(line.calls.every((call) => call.bytes <= LIMIT));
  assert.deepEqual(
    rowIds(line),
    range(12).map((seq) => 'hmsg-' + seq),
  );
  await queue.close();
});

test('the idle batching window coalesces a trickle into one request', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const queue = await openQueue(store, id, {}); // default 10ms window
  const pending = [queue.append(records(0)), queue.append(records(1))];
  await turn();
  await Promise.resolve();
  assert.equal(line.calls.length, 0, 'the window holds the first append back');
  pending.push(queue.append(records(2)));
  await delay(30);
  assert.deepEqual(
    lengths(line),
    [3],
    'the whole trickle shares one request once the window expires',
  );
  await Promise.all([...pending, queue.close()]);
});

test('an explicit flush cancels the window and sends immediately', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const queue = await openQueue(store, id, {});
  const pending = queue.append(records(0));
  const flushing = queue.flush();
  await turn();
  assert.deepEqual(lengths(line), [1], 'flush does not wait for the window');
  await Promise.all([pending, flushing, queue.close()]);
});

test('close drains a running window immediately as one batch', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const queue = await openQueue(store, id, {});
  const pending = [queue.append(records(0)), queue.append(records(1, 2))];
  const closing = queue.close();
  await turn();
  assert.deepEqual(lengths(line), [3], 'close sends the windowed events at once');
  await Promise.all([...pending, closing]);
});
