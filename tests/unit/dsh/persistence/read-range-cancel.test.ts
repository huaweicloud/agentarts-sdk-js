import { test } from 'vitest';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { mountPersistence } from './mount.js';
import { SESSION_FORMAT_VERSION, type SessionEvent } from '@deepseek-ai/dsh-session';

import {
  SessionHistoryUnavailableError,
  SessionJournal,
  type MemoryStore,
} from '../../../../packages/dsh-agentarts-memory/src/persistence/journal.js';
import { DshSessionPersistence } from '../../../../packages/dsh-agentarts-memory/src/persistence/session-persistence.js';
import { createDshCodec, dshCodec } from '../../../../packages/dsh-agentarts-memory/src/persistence/message-codec.js';
import { SessionIdentities } from '../../../../packages/dsh-agentarts-memory/src/shared/identity.js';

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

/** A fake data plane recording every listMessages page request. */
function plane(eventCount: number, codec = dshCodec) {
  const pages: Array<{ offset: number; limit: number }> = [];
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
  } = {
    storageNamespace: 'test://space',
    pages,
    async createSession(body: Record<string, unknown>) {
      return body;
    },
    async getSession(sessionId: string) {
      return sessionId === id ? session : { id: sessionId };
    },
    async listSessions() {
      return { items: [session] };
    },
    async listMessages(sessionId: string, { offset, limit }: { offset: number; limit: number }) {
      pages.push({ offset, limit });
      const items = events(eventCount)
        .slice(offset, offset + limit)
        .map((event) => ({
          ...codec.encodeMessage({ type: event.type, payload: event } as never, event.seq, true),
          seq: event.seq + 1,
        }));
      return { total: eventCount, offset, items };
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

test('the history guard skips fork-prefix probes and refuses a changed session header', async (t) => {
  const identity = { actorId: 'dsh-user', assistantId: 'dsh' };
  const codec = createDshCodec(identity);
  const store = plane(50, codec);
  const connection = {
    target: { endpoint: new URL('https://memory.example'), space: 'fixture-space' },
    authentication: ['0'],
  };
  const cwd = '/fixture/workspace';
  let changed = false;
  const get = store.getSession.bind(store);
  store.getSession = async (sessionId, signal, pin) => {
    assert.equal(pin, connection);
    const data = await get(sessionId, signal, pin);
    return {
      ...data,
      space_id: connection.target.space,
      actor_id: identity.actorId,
      assistant_id: identity.assistantId,
      meta: {
        harness: {
          ...data.meta.harness,
          inherited_event_count: 30,
          header: { ...header, cwd, isSeeded: true, createdAt: changed ? 1001 : 1000 },
        },
      },
    };
  };
  const ctx = new Context();
  t.onTestFinished(() => ctx.fiber.dispose());
  await ctx.plugin(DshSessionPersistence, new SessionJournal(store, codec, {
    identity: new SessionIdentities({ ...identity, mode: 'static' }),
  }));
  const options = { history: { cwd, identity, connection } };
  const persistence = ctx.sessionPersistence as DshSessionPersistence;
  const handle = await persistence.open(id as never, 'read', options);
  assert.equal(handle.inheritedEventCount, 30);
  await assert.rejects(handle.read(29, 2), SessionHistoryUnavailableError);
  assert.deepEqual((await handle.read(30, 2)).events.map(({ seq }) => seq), [30, 31]);
  changed = true;
  await assert.rejects(handle.read(30, 2), SessionHistoryUnavailableError);
  assert.deepEqual(store.pages, [
    { offset: 30, limit: 1 },
    { offset: 30, limit: 1 },
    { offset: 30, limit: 2 },
    { offset: 30, limit: 1 },
  ]);
  await handle.close();
});

test('cancellation during getSession prevents the count request', async (t) => {
  const store = plane(50);
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  const handle = await persistence.open(id as never, 'read');
  store.pages.length = 0;
  const controller = new AbortController();
  const reason = new Error('cancelled during getSession');
  const get = store.getSession.bind(store);
  store.getSession = async (sessionId, signal) => {
    assert.equal(signal, controller.signal);
    controller.abort(reason);
    // A response can still arrive after the caller cancels.
    return get(sessionId, signal);
  };
  await assert.rejects(handle.read(0, 10, { signal: controller.signal }), (e) => e === reason);
  assert.deepEqual(store.pages, []);
});

test('cancellation during the count request supersedes an empty read', async (t) => {
  const store = plane(0);
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  const handle = await persistence.open(id as never, 'read');
  const controller = new AbortController();
  const reason = new Error('cancelled during count');
  const list = store.listMessages.bind(store);
  store.listMessages = async (sessionId, options) => {
    assert.equal(options.signal, controller.signal);
    controller.abort(reason);
    return list(sessionId, options);
  };
  await assert.rejects(
    handle.read(0, undefined, { signal: controller.signal }),
    (e) => e === reason,
  );
});

test('cancelling a read during flush keeps the accepted write and skips the head lookup', async (t) => {
  const store = plane(0);
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  const writer = await persistence.open(id as never, 'write');
  const controller = new AbortController();
  const reason = new Error('cancelled during flush');
  let committed = 0;
  store.getSession = async () => assert.fail('unexpected head lookup');
  store.appendMessages = async (_, body) => {
    controller.abort(reason);
    const messages = (body.messages as object[]).map((message) => ({
      ...message,
      seq: ++committed,
    }));
    return { count: messages.length, messages };
  };
  const append = writer.append(events(1) as never);
  await assert.rejects(writer.read(0, 1, { signal: controller.signal }), (e) => e === reason);
  await append;
  assert.equal(committed, 1);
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
