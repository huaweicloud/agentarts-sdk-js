import { test } from 'vitest';
import assert from 'node:assert/strict';
import { mountPersistence } from './mount.js';
import {
  SESSION_FORMAT_VERSION,
  SessionLogOffset,
  type SessionEvent,
} from '@deepseek-ai/dsh-session';

import { SessionStoreError } from '../../../../packages/dsh-agentarts-memory/src/shared/session-store-error.js';
import type { PinnedConnection } from '../../../../packages/dsh-agentarts-memory/src/shared/agentarts-memory-client.js';

// Regression guards for mid-operation connection switches (PR #59 review):
// 1. a deferred-seed handle closed after the connection moved must not delete
//    a same-ID Session of the new backend — the cleanup pins to the connection
//    captured at CREATE time, not re-read at handle-construction time;
// 2. a fork (or parentSource create) whose parent history is still being read
//    when the connection moves must refuse before writing anything to the new
//    backend — the pin starts at the entry point, before the first read;
// 4. an append whose connection capture throws (an invalid live endpoint)
//    must not consume the pending-record budget: after the address is
//    corrected the same handle keeps appending.

const id = 'fixture-session';
const header = { id, version: SESSION_FORMAT_VERSION, createdAt: 1000, isSeeded: true };
const inherited = 1;

function seededEvents(): SessionEvent[] {
  const events: SessionEvent[] = [];
  for (let seq = 0; seq < inherited; seq++) {
    events.push({ type: 'turn/start', seq, time: 1000 + seq, data: { turn: seq } } as SessionEvent);
  }
  events.push({
    type: 'session/end-seed',
    seq: inherited,
    time: 1000 + inherited,
    data: { inherited: true },
  } as SessionEvent);
  return events;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

interface StoreCall {
  method: string;
  sessionId: string;
  space: string;
}

/**
 * One fake data plane whose `captureConnection` reads a live variable: tests
 * flip it mid-operation, exactly like a settings save switching the endpoint
 * or the Space. Every request method re-checks the pinned connection against
 * the live one at dispatch time — the guard the real client applies in
 * `#requestOnce`'s `checkDispatch` — so a pinned request whose connection
 * moved is refused with MEMORY_CONNECTION_CHANGED instead of being sent.
 */
function switchingStore() {
  const calls: StoreCall[] = [];
  const spaces = new Map<string, Map<string, { head: Record<string, unknown>; rows: unknown[] }>>();
  const space = (name: string) => {
    const existing = spaces.get(name);
    if (existing) return existing;
    const created = new Map();
    spaces.set(name, created);
    return created;
  };
  let live = { endpoint: 'http://backend-a', space: 'space-A', authentication: 'key-a' };
  const state = {
    calls,
    /** Switch the live connection; the next captureConnection observes it. */
    switchTo(next: { endpoint: string; space: string; authentication?: string }) {
      live = {
        endpoint: next.endpoint,
        space: next.space,
        authentication: next.authentication ?? 'key-a',
      };
    },
    /** Pre-seed an unrelated same-ID Session the cleanup must not touch. */
    preexisting(sessionId: string, spaceName: string, owner: string) {
      space(spaceName).set(sessionId, {
        head: { id: sessionId, meta: { owner } },
        rows: [{ seq: 1, owner }],
      });
    },
    rowsOf(sessionId: string, spaceName: string) {
      return space(spaceName).get(sessionId)?.rows ?? [];
    },
    has(sessionId: string, spaceName: string) {
      return space(spaceName).has(sessionId);
    },
  };
  const sameLive = (connection?: PinnedConnection): boolean => {
    if (connection === undefined) return true;
    return (
      connection.target.endpoint.href === live.endpoint + '/' &&
      connection.target.space === live.space &&
      connection.authentication.length === 1 &&
      connection.authentication[0] === live.authentication
    );
  };
  /** The dispatch-time guard: a pinned request refused when the connection moved. */
  const dispatch = (connection?: PinnedConnection): string => {
    if (!sameLive(connection)) throw switchError();
    return live.space;
  };
  const switchError = () =>
    new SessionStoreError('request_failed', 'The memory connection changed', {
      code: 'MEMORY_CONNECTION_CHANGED',
    });
  const store = {
    ...state,
    storageNamespace: 'http://live/',
    captureConnection(): PinnedConnection | undefined {
      // The live endpoint must be a URL: an invalid address throws here, as
      // the real client's endpoint reader does, before anything is queued.
      return {
        target: { endpoint: new URL(live.endpoint), space: live.space },
        authentication: [live.authentication],
      };
    },
    async createSession(
      body: Record<string, unknown>,
      connection?: PinnedConnection,
    ): Promise<Record<string, unknown>> {
      const spaceName = dispatch(connection);
      const sessions = space(spaceName);
      if (sessions.has(String(body.id)))
        throw Object.assign(new Error('exists'), { kind: 'already_exists' });
      const session = { ...body };
      sessions.set(String(body.id), { head: session, rows: [] });
      calls.push({ method: 'create', sessionId: String(body.id), space: spaceName });
      return session;
    },
    async getSession(sessionId: string, _signal?: unknown, connection?: PinnedConnection) {
      const spaceName = dispatch(connection);
      const found = space(spaceName).get(sessionId);
      if (!found) throw Object.assign(new Error('missing'), { kind: 'not_found' });
      return found.head;
    },
    async listMessages(
      sessionId: string,
      { offset = 0, limit = 100 }: { offset?: number; limit?: number } = {},
      connection?: PinnedConnection,
    ) {
      const spaceName = dispatch(connection);
      const entry = space(spaceName).get(sessionId);
      if (!entry) throw Object.assign(new Error('missing'), { kind: 'not_found' });
      const stored = entry.rows;
      return { total: stored.length, offset, items: stored.slice(offset, offset + limit) };
    },
    async appendMessages(
      sessionId: string,
      body: Record<string, unknown>,
      _checkIdentity?: unknown,
      connection?: PinnedConnection,
    ) {
      const spaceName = dispatch(connection);
      const entry = space(spaceName).get(sessionId);
      if (!entry) throw Object.assign(new Error('missing'), { kind: 'not_found' });
      const stored = entry.rows as Array<Record<string, unknown>>;
      if (body.prev_seq !== stored.length)
        throw Object.assign(new Error('position conflict'), { kind: 'conflict' });
      const appended = (body.messages as Array<Record<string, unknown>>).map((message, at) => ({
        ...message,
        seq: (body.prev_seq as number) + at + 1,
      }));
      entry.rows = [...stored, ...appended];
      calls.push({ method: 'append', sessionId, space: spaceName });
      return { count: appended.length, messages: appended };
    },
    async getMessage() {
      throw Object.assign(new Error('missing'), { kind: 'not_found' });
    },
    async deleteSession(sessionId: string, connection?: PinnedConnection) {
      const spaceName = dispatch(connection);
      calls.push({ method: 'delete', sessionId, space: spaceName });
      space(spaceName).delete(sessionId);
    },
  };
  return store;
}

// ---------------------------------------------------------------------------
// Finding 1: deferred-seed handle closed after a mid-create switch.
// ---------------------------------------------------------------------------

test('closing a deferred-seed handle after a switch deletes nothing from the new space', async (t) => {
  const store = switchingStore();
  // The create response parks until the test switches the connection.
  const release = deferred<Record<string, unknown>>();
  const create = store.createSession.bind(store);
  store.createSession = (body, connection) => {
    store.createSession = create;
    // The Session is created on A; the response returns only after the switch.
    const created = create(body, connection);
    return release.promise.then(() => created);
  };
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);

  // Space B already holds an unrelated Session under the same ID.
  store.preexisting(id, 'space-B', 'space-b-owner');

  const creating = persistence.create(header as never, {
    inheritedEventCount: SessionLogOffset(inherited),
  });
  // Wait until the create request reached A…
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(store.has(id, 'space-A'));
  // …then move the live connection to B before the response returns.
  store.switchTo({ endpoint: 'http://backend-b', space: 'space-B', authentication: 'key-b' });
  release.resolve({} as Record<string, unknown>);
  const handle = await creating;

  // Closing without appending: the cleanup must refuse to send the DELETE to
  // B (pinned to A, and A's dispatch is refused after the switch) instead of
  // deleting B's unrelated same-ID Session.
  const failure = (await handle.close().then(
    () => undefined,
    (error: unknown) => error,
  )) as AggregateError;
  assert.ok(failure instanceof AggregateError, 'the refused cleanup is reported');
  assert.match(failure.message, /cleanup unconfirmed/);
  assert.deepEqual(
    store.calls.filter((call) => call.method === 'delete'),
    [],
    'no DELETE reached either space',
  );
  assert.ok(store.has(id, 'space-B'), 'the unrelated same-ID Session in B survives');
  assert.ok(
    store.rowsOf(id, 'space-B').some((row: unknown) => (row as { owner?: string }).owner === 'space-b-owner'),
    'B keeps its history rows',
  );
});

test('a deferred seed appended after a mid-create switch stays pinned to the creation backend', async (t) => {
  const store = switchingStore();
  const release = deferred<Record<string, unknown>>();
  const create = store.createSession.bind(store);
  store.createSession = (body, connection) => {
    store.createSession = create;
    const created = create(body, connection);
    return release.promise.then(() => created);
  };
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);

  const creating = persistence.create(header as never, {
    inheritedEventCount: SessionLogOffset(inherited),
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  store.switchTo({ endpoint: 'http://backend-b', space: 'space-B', authentication: 'key-b' });
  release.resolve({} as Record<string, unknown>);
  const handle = await creating;

  // The initial record append is pinned to the creation connection: the write
  // is refused rather than delivered to B.
  await assert.rejects(handle.append(seededEvents() as never));
  assert.deepEqual(
    store.calls.filter((call) => call.method === 'append'),
    [],
    'the seed never reached either space',
  );
  assert.ok(store.has(id, 'space-A'), 'the created Session stays in A');
});

// ---------------------------------------------------------------------------
// Finding 2: parent history still being read when the connection moves.
// ---------------------------------------------------------------------------

test('a fork whose parent history read is pending refuses before writing to the new space', async (t) => {
  const store = switchingStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);

  // A parent with one committed row in A.
  const parent = await persistence.create(
    { ...header, id: 'parent', isSeeded: false } as never,
    {},
  );
  await parent.append([
    {
      type: 'user/message',
      seq: 0,
      time: 1000,
      surfaceOp: 'append',
      data: { id: 'u-0', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'parent fact' }] },
    } as never,
  ]);
  await parent.close();
  store.calls.splice(0, store.calls.length);

  const lastPage = deferred<void>();
  const listMessages = store.listMessages.bind(store);
  // Park the parent's history page: the fork entry has captured its
  // connection, the read is in flight, and the settings then move.
  store.listMessages = (sessionId, options, connection) => {
    store.listMessages = listMessages;
    return lastPage.promise.then(() => listMessages(sessionId, options, connection));
  };

  const forking = (persistence as unknown as { forkSession(id: string, target: string): Promise<unknown> }).forkSession('parent', 'fork-target');
  await new Promise((resolve) => setTimeout(resolve, 20));
  store.switchTo({ endpoint: 'http://backend-b', space: 'space-B', authentication: 'key-b' });
  lastPage.resolve();
  const forkFailure = (await forking.then(
    () => assert.fail('the switched fork must fail'),
    (error: unknown) => error,
  )) as SessionStoreError;
  assert.equal(forkFailure.code, 'MEMORY_CONNECTION_CHANGED');
  assert.deepEqual(
    store.calls.filter((call) => call.method === 'create'),
    [],
    'no child Session was created on either space',
  );
  assert.ok(!store.has('fork-target', 'space-B'), 'B never saw the fork target');
});

test('a parentSource create whose parent page is pending refuses before writing to the new space', async (t) => {
  const store = switchingStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);

  const parent = await persistence.create(
    { ...header, id: 'parent-src', isSeeded: false } as never,
    {},
  );
  await parent.close();
  store.calls.splice(0, store.calls.length);

  const lastPage = deferred<void>();
  const listMessages = store.listMessages.bind(store);
  store.listMessages = (sessionId, options, connection) => {
    store.listMessages = listMessages;
    return lastPage.promise.then(() => listMessages(sessionId, options, connection));
  };

  const creating = persistence.create(header as never, {
    inheritedEventCount: SessionLogOffset(0),
    parentSource: { sessionId: 'parent-src', endSeq: SessionLogOffset(0), events: [] },
  } as never);
  await new Promise((resolve) => setTimeout(resolve, 20));
  store.switchTo({ endpoint: 'http://backend-b', space: 'space-B', authentication: 'key-b' });
  lastPage.resolve();
  const createFailure = (await creating.then(
    () => assert.fail('the switched create must fail'),
    (error: unknown) => error,
  )) as SessionStoreError;
  assert.equal(createFailure.code, 'MEMORY_CONNECTION_CHANGED');
  assert.deepEqual(
    store.calls.filter((call) => call.method === 'create'),
    [],
    'no child Session was created on either space',
  );
});

// ---------------------------------------------------------------------------
// Round 8, finding 1: a paginated read whose connection moves between pages.
// ---------------------------------------------------------------------------

test('a paginated read refuses after a mid-read switch instead of splicing two spaces', async (t) => {
  const store = switchingStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);

  // 101 committed user rows in A: one full page (100 rows) plus a follow-up.
  const writer = await persistence.create({ ...header, isSeeded: false } as never, {});
  const rows: SessionEvent[] = [];
  for (let at = 0; at < 101; at++) {
    rows.push({
      type: 'user/message',
      seq: at,
      time: 1000 + at,
      surfaceOp: 'append',
      data: {
        id: `u-${at}`,
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: `A-row-${at}` }],
      },
    } as never);
  }
  await writer.append(rows);
  await writer.close();
  store.calls.splice(0, store.calls.length);

  // B holds an unrelated same-ID Session: whatever it contains, the read that
  // started on A must never pull a page from it.
  store.preexisting(id, 'space-B', 'space-b-owner');

  // Park the FIRST follow-up page (offset > 0): the head probe and page 1
  // have already been served from A when the settings move, exactly like a
  // Space switch mid-pagination.
  const secondPage = deferred<void>();
  const pages: Array<{ offset: number; pinned: string | undefined; served: boolean }> = [];
  const listMessages = store.listMessages.bind(store);
  store.listMessages = async (sessionId, options, connection) => {
    const entry = { offset: options?.offset ?? 0, pinned: connection?.target.space, served: false };
    pages.push(entry);
    if ((options?.offset ?? 0) === 0) {
      const page = await listMessages(sessionId, options, connection);
      entry.served = true;
      return page;
    }
    store.listMessages = listMessages;
    await secondPage.promise;
    const page = await listMessages(sessionId, options, connection);
    entry.served = true;
    return page;
  };

  const reader = await persistence.open(id as never, 'read');
  const reading = reader.read(0, 101);
  // Let the head probe and page 1 — and nothing past them — complete on A.
  await new Promise((resolve) => setTimeout(resolve, 20));
  store.switchTo({ endpoint: 'http://backend-b', space: 'space-B', authentication: 'key-b' });
  secondPage.resolve();
  const readFailure = (await reading.then(
    () => assert.fail('the switched read must fail'),
    (error: unknown) => error,
  )) as SessionStoreError;
  assert.equal(readFailure.code, 'MEMORY_CONNECTION_CHANGED');
  // Both open and read pin their entire operation, including the count probe.
  assert.deepEqual(pages, [
    { offset: 0, pinned: 'space-A', served: true },
    { offset: 0, pinned: 'space-A', served: true },
    { offset: 0, pinned: 'space-A', served: true },
    { offset: 100, pinned: 'space-A', served: false },
  ]);
  assert.ok(
    store.rowsOf(id, 'space-B').every(
      (row: unknown) => (row as { owner?: string }).owner === 'space-b-owner',
    ),
    'B keeps its own rows; none of them entered the history',
  );
});

// ---------------------------------------------------------------------------
// Finding 4: a failed connection capture must not consume the queue budget.
// ---------------------------------------------------------------------------

test('an append whose connection capture fails keeps the handle writable after the address is fixed', async (t) => {
  const store = switchingStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);

  // Open a writer while the endpoint is valid, then break the live endpoint.
  const handle = await persistence.create(
    { ...header, id: 'budget', isSeeded: false } as never,
    {},
  );
  await handle.flush();

  store.switchTo({ endpoint: 'not a url', space: 'space-A' });
  const event: SessionEvent = {
    type: 'user/message',
    seq: 0,
    time: 1000,
    surfaceOp: 'append',
    data: { id: 'u-0', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] },
  } as never;
  // The capture throws before any budget is reserved.
  await assert.rejects(handle.append([event]));

  // Correct the address: the same handle accepts the event and delivers it.
  store.switchTo({ endpoint: 'http://backend-a', space: 'space-A' });
  await handle.append([event]);
  await handle.close();
  assert.equal(store.rowsOf('budget', 'space-A').length, 1);
  assert.ok(
    store.calls.some((call) => call.method === 'append' && call.sessionId === 'budget'),
    'the corrected handle delivered the message',
  );
});

test('an already opened writer and reader reject a different target with the same session id', async t => {
  const store = switchingStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  const created = await persistence.create({ ...header, isSeeded: false } as never);
  await created.close();
  const writer = await persistence.open(id as never, 'write');
  const reader = await persistence.open(id as never, 'read');
  store.preexisting(id, 'space-B', 'other');
  store.switchTo({ endpoint: 'http://backend-a', space: 'space-B' });
  await assert.rejects(writer.append([seededEvents()[0]!]), { code: 'MEMORY_CONNECTION_CHANGED' });
  await assert.rejects(reader.read(), { code: 'MEMORY_CONNECTION_CHANGED' });
  assert.deepEqual(store.rowsOf(id, 'space-B'), [{ seq: 1, owner: 'other' }]);
  await Promise.all([reader.close(), writer.close()]);
});
