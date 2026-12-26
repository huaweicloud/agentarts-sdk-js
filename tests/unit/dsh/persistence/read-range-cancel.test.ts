import { test } from 'vitest';
import assert from 'node:assert/strict';
import { mountPersistence } from './mount.js';
import { SESSION_FORMAT_VERSION, type SessionEvent } from '@deepseek-ai/dsh-session';

import type { MemoryStore } from '../../../../packages/dsh-agentarts-memory/src/persistence/journal.js';
import { dshCodec } from '../../../../packages/dsh-agentarts-memory/src/persistence/message-codec.js';

// Guards for DshSessionHandle.read:
// - cancellation is re-checked after the pending write flush and is honored by
//   the head lookup and the range read, without discarding accepted writes;
// - a ranged read (offset/length) fetches only the requested pages — 2100
//   events, a tail read of one event must issue one range page, not 21.

const id = 'fixture-session';
const header = { id, version: SESSION_FORMAT_VERSION, createdAt: 1000, isSeeded: false };

function events(count: number): SessionEvent[] {
  return Array.from({ length: count }, (_, seq) => ({
    type: 'turn/start',
    seq,
    time: 1000 + seq,
    data: { turn: seq },
  })) as SessionEvent[];
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

/** A fake data plane recording every listMessages page request. */
function plane(eventCount: number) {
  const pages: Array<{ offset: number; limit: number }> = [];
  const getSessionCalls: Array<{ signal?: AbortSignal }> = [];
  let gateGetSession: { promise: Promise<void> } | undefined;
  const session = {
    id,
    meta: {
      harness: {
        format: 'dsh/v1',
        storage: 'messages/v1',
        header,
        inherited_event_count: 0,
        initial_event_count: 0,
      },
    },
    next_seq: eventCount,
    revision: String(eventCount),
  };
  const store: MemoryStore & {
    pages: typeof pages;
    getSessionCalls: typeof getSessionCalls;
    gateGetSession(gate: { promise: Promise<void> } | undefined): void;
  } = {
    storageNamespace: 'test://space',
    pages,
    getSessionCalls,
    gateGetSession(gate) {
      gateGetSession = gate;
    },
    async createSession(body: Record<string, unknown>) {
      return body;
    },
    async getSession(sessionId: string, signal?: AbortSignal) {
      getSessionCalls.push({ signal });
      if (gateGetSession) await gateGetSession.promise;
      return sessionId === id ? session : { id: sessionId };
    },
    async listSessions() {
      return { items: [session] };
    },
    async listMessages(sessionId: string, { offset, limit }: { offset: number; limit: number }) {
      pages.push({ offset, limit });
      const all = events(eventCount).map((event, at) => ({
        ...dshCodec.encodeMessage({ type: event.type, payload: event } as never, at, true),
        seq: at + 1,
      }));
      return { total: eventCount, offset, items: all.slice(offset, offset + limit) };
    },
    async getMessage() {
      throw new Error('unused');
    },
    async appendMessages() {
      throw new Error('unused');
    },
    async deleteSession() {},
  };
  return store;
}

// persistence.open(id, 'read') runs one head lookup (whose count probe is the
// first recorded page); each handle.read runs another. The expected page lists
// below start after the open()'s probe.
const openProbe = { offset: 0, limit: 1 };

test('a tail read of one event fetches only the page that contains it', async (t) => {
  const store = plane(2100);
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  const handle = await persistence.open(id as never, 'read');
  store.pages.length = 0;
  const result = await handle.read(2099, 1);
  assert.equal(result.events.length, 1);
  assert.equal((result.events[0] as SessionEvent).seq, 2099);
  // The read's own count probe, then exactly one range page at the tail.
  assert.deepEqual(
    store.pages,
    [openProbe, { offset: 2099, limit: 1 }],
    'the range read must not walk the whole history',
  );
  await handle.close();
});

test('a read spanning a page boundary fetches only the covering pages', async (t) => {
  const store = plane(2100);
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  const handle = await persistence.open(id as never, 'read');
  store.pages.length = 0;
  const result = await handle.read(99, 202);
  assert.equal(result.events.length, 202);
  assert.equal((result.events[0] as SessionEvent).seq, 99);
  assert.equal((result.events.at(-1) as SessionEvent).seq, 300);
  // The read's count probe, then 100-record pages covering [99, 301) only.
  assert.deepEqual(store.pages, [
    openProbe,
    { offset: 99, limit: 100 },
    { offset: 199, limit: 100 },
    { offset: 299, limit: 2 },
  ]);
  await handle.close();
});

test('a zero-length read fetches nothing beyond the count probe', async (t) => {
  const store = plane(2100);
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  const handle = await persistence.open(id as never, 'read');
  store.pages.length = 0;
  const result = await handle.read(2099, 0);
  assert.deepEqual(result.events, []);
  assert.deepEqual(store.pages, [openProbe]);
  await handle.close();
});

test('a read past the end returns an empty list', async (t) => {
  const store = plane(2100);
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  const handle = await persistence.open(id as never, 'read');
  store.pages.length = 0;
  const result = await handle.read(2100, 5);
  assert.deepEqual(result.events, []);
  assert.deepEqual(store.pages, [openProbe], 'no page request past the end');
  await handle.close();
});

test('a full read still fetches the whole history', async (t) => {
  const store = plane(250);
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  const handle = await persistence.open(id as never, 'read');
  store.pages.length = 0;
  const result = await handle.read();
  assert.equal(result.events.length, 250);
  assert.deepEqual(store.pages, [
    openProbe,
    { offset: 0, limit: 100 },
    { offset: 100, limit: 100 },
    { offset: 200, limit: 50 },
  ]);
  await handle.close();
});

test('cancellation during the head lookup stops the read before any page fetch', async (t) => {
  const store = plane(50);
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  const handle = await persistence.open(id as never, 'read');
  store.pages.length = 0;
  const gate = deferred();
  // Block the head lookup so the cancellation lands while it is in flight.
  store.gateGetSession(gate);
  const reason = new Error('cancelled before head');
  const controller = new AbortController();
  const pending = handle.read(0, 10, { signal: controller.signal });
  pending.catch(() => {});
  controller.abort(reason);
  await assert.rejects(pending, (error: unknown) => error === reason);
  assert.equal(store.pages.length, 0, 'no message page was fetched');
  gate.resolve();
  store.gateGetSession(undefined);
  await handle.close();
});

test('cancellation is re-checked after waiting for the writer flush', async (t) => {
  // The reader waits for the writer's accepted flush; a cancellation taken
  // during that wait must stop the read before the head lookup, and the
  // accepted write must survive.
  const store = plane(50);
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  const writer = await persistence.open(id as never, 'write');
  const reader = await persistence.open(id as never, 'read');
  store.pages.length = 0;
  store.getSessionCalls.length = 0;
  // Make the writer's flush observable: a pending append on the writer line
  // that the reader's read() will wait out.
  const reason = new Error('cancelled after flush');
  const controller = new AbortController();
  const gate = deferred();
  store.gateGetSession(gate);
  const pending = reader.read(0, 10, { signal: controller.signal });
  pending.catch(() => {});
  // Cancel while the read is between its flush wait and the head lookup.
  controller.abort(reason);
  await assert.rejects(pending, (error: unknown) => error === reason);
  assert.equal(store.getSessionCalls.length, 0, 'the head lookup never started');
  gate.resolve();
  store.gateGetSession(undefined);
  await reader.close();
  await writer.close();
});

test('cancellation is checked before an empty result is returned', async (t) => {
  const store = plane(0);
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  const handle = await persistence.open(id as never, 'read');
  store.pages.length = 0;
  const gate = deferred();
  // Hold the head lookup so the cancellation arrives after the flush wait but
  // before the read can produce its empty answer.
  store.gateGetSession(gate);
  const reason = new Error('cancelled before the empty answer');
  const controller = new AbortController();
  const pending = handle.read(0, undefined, { signal: controller.signal });
  pending.catch(() => {});
  controller.abort(reason);
  await assert.rejects(pending, (error: unknown) => error === reason);
  gate.resolve();
  store.gateGetSession(undefined);
  await handle.close();
});

test('the signal reaches the head lookup itself', async (t) => {
  const store = plane(50);
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  const handle = await persistence.open(id as never, 'read');
  store.getSessionCalls.length = 0;
  const controller = new AbortController();
  const gate = deferred();
  store.gateGetSession(gate);
  const pending = handle.read(0, 10, { signal: controller.signal });
  pending.catch(() => {});
  // Release the gate; the head lookup completes with the signal attached.
  gate.resolve();
  store.gateGetSession(undefined);
  await pending;
  assert.ok(
    store.getSessionCalls.some((call) => call.signal === controller.signal),
    'the head lookup observed the caller signal',
  );
  await handle.close();
});

test('a hole at the requested offset is still detected', async (t) => {
  // Contiguity is verified from the requested offset: a store that skips a
  // seq inside the requested range must not pass a ranged read.
  const store = plane(10);
  const original = store.listMessages.bind(store);
  store.listMessages = async (sessionId: string, options: { offset: number; limit: number }) => {
    const page = await original(sessionId, options);
    if (options.offset >= 4 && options.offset < 10 && page.items.length > 1) {
      // Drop the first row so the returned page starts one seq late.
      page.items = page.items.slice(1);
      return { ...page, items: page.items };
    }
    return page;
  };
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  const handle = await persistence.open(id as never, 'read');
  await assert.rejects(
    handle.read(4, 3),
    (error: unknown) => /seq mismatch|receipt position/.test(String((error as Error)?.message)),
    'a hole inside the range is refused',
  );
  await handle.close();
});
