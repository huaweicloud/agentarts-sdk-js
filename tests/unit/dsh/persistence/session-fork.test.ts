import { test } from 'vitest';
import assert from 'node:assert/strict';
import { mountPersistence } from './mount.js';
import {
  SESSION_FORMAT_VERSION,
  SessionLogOffset,
  type SessionEvent,
} from '@deepseek-ai/dsh-session';
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence';

// The DSH 0.4 storage contract sends `parentSource.continuation` — only the
// child's own events from seq endSeq — while DSH ≤ 0.2.x sends
// `parentSource.events`, the complete child log from seq 0. Both must work
// against the same backend, and the contract checks (inherited count,
// continuation contiguity, parent prefix durability, no duplicate copy, no
// child before commit) must hold in both shapes.

const CHILD = 'child-session';
const PARENT = 'parent-session';
const header = (id: string, isSeeded = false) => ({
  id,
  version: SESSION_FORMAT_VERSION,
  createdAt: 1000,
  isSeeded,
});

// DSH session events are flat: `seq` sits at the top level.
function events(count: number, { start = 0, type = 'turn/start' } = {}): SessionEvent[] {
  return Array.from({ length: count }, (_, at) => ({
    type,
    seq: start + at,
    time: 1000 + start + at,
    data: { turn: start + at },
  })) as SessionEvent[];
}

/** One fake Messages data plane with call tracking. */
function memoryStore() {
  const sessions = new Map<string, unknown>();
  const rows = new Map<string, Array<Record<string, unknown>>>();
  const createCalls: string[] = [];
  const appendCalls: Array<{ id: string; prevSeq: number; count: number }> = [];
  return {
    sessions,
    rows,
    createCalls,
    appendCalls,
    storageNamespace: 'test',
    async createSession({ id, meta }: { id: string; meta: unknown }) {
      createCalls.push(id);
      if (sessions.has(id)) throw new Error('exists');
      const session = { id, meta };
      sessions.set(id, session);
      return session;
    },
    async getSession(id: string) {
      if (!sessions.has(id)) {
        const error = new Error('missing session') as Error & {
          kind: string;
          code: string;
          status: number;
        };
        error.kind = 'not_found';
        error.code = 'AgentArts.01020005';
        error.status = 404;
        throw error;
      }
      return sessions.get(id);
    },
    async listMessages(id: string, { offset = 0, limit = 100 } = {}) {
      const stored = rows.get(id) ?? [];
      return { total: stored.length, offset, items: stored.slice(offset, offset + limit) };
    },
    async appendMessages(
      id: string,
      body: { prev_seq: number; messages: Array<Record<string, unknown>> },
    ) {
      appendCalls.push({ id, prevSeq: body.prev_seq, count: body.messages.length });
      const stored = rows.get(id) ?? [];
      if (body.prev_seq !== stored.length) throw new Error('position conflict');
      const appended = body.messages.map((message, at) => ({
        ...message,
        seq: body.prev_seq + at + 1,
      }));
      rows.set(id, [...stored, ...appended]);
      return { count: appended.length, messages: appended };
    },
    async deleteSession(id: string) {
      sessions.delete(id);
      rows.delete(id);
    },
  };
}

/** The parent writer gate: appends park until released. */
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((accept) => {
    release = accept;
  });
  return { promise, release };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

async function writeParent(
  persistence: Awaited<ReturnType<typeof mountPersistence>>['persistence'],
  count: number,
) {
  const parent = await persistence.create(header(PARENT) as never);
  if (count) await parent.append(events(count) as never);
  await parent.close();
}

test('continuation input (DSH 0.4) reads the parent prefix and stores the whole child log', async (t) => {
  const store = memoryStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  await writeParent(persistence, 5);

  const child = await persistence.create(header(CHILD) as never, {
    parentSource: {
      sessionId: PARENT as never,
      endSeq: SessionLogOffset(3),
      continuation: events(2, { start: 3 }),
    },
  } as never);
  await child.close();
  // 3 copied parent rows + 2 continuation rows, written once, no duplicates.
  assert.equal(store.rows.get(CHILD)!.length, 5);
  assert.equal(store.appendCalls.filter((call) => call.id === CHILD).length, 1);
  assert.equal(store.appendCalls.find((call) => call.id === CHILD)!.prevSeq, 0);
  const read = await persistence.open(CHILD as never, 'read');
  assert.deepEqual((await read.read()).events, [...events(3), ...events(2, { start: 3 })]);
  await read.close();
});

test('legacy events input (DSH 0.2.x) still works and copies the parent prefix once', async (t) => {
  const store = memoryStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  await writeParent(persistence, 3);

  const child = await persistence.create(header(CHILD) as never, {
    parentSource: {
      sessionId: PARENT as never,
      endSeq: SessionLogOffset(3),
      events: [...events(3), ...events(2, { start: 3 })],
    },
  } as never);
  await child.close();
  assert.equal(store.rows.get(CHILD)!.length, 5);
  assert.equal(store.appendCalls.filter((call) => call.id === CHILD).length, 1);
  const read = await persistence.open(CHILD as never, 'read');
  assert.deepEqual((await read.read()).events, [...events(3), ...events(2, { start: 3 })]);
  await read.close();
});

test('legacy input allows endSeq below the inherited cut (DSH 0.3 in-memory turn closers)', async (t) => {
  const store = memoryStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  // DSH 0.3's buildForkCreation with boundary at=2 and only 1 persisted event:
  // endSeq = min(3, 1) = 1 while inheritedEventCount = 3. buildForkSeed still
  // emits the in-memory prefix (events 0..2), the marker at seq 3, and turn
  // closers after it. The equality constraint is a 0.4 continuation rule and
  // must not reject this shape.
  await writeParent(persistence, 1);
  const marker: SessionEvent = {
    type: 'session/end-seed',
    seq: 3,
    time: 1003,
    data: { inherited: true },
  } as SessionEvent;
  const child = await persistence.create(
    { ...header(CHILD), isSeeded: true } as never,
    {
      inheritedEventCount: SessionLogOffset(3),
      parentSource: {
        sessionId: PARENT as never,
        endSeq: SessionLogOffset(1),
        events: [...events(3), marker, ...events(1, { start: 4 })],
      },
    } as never,
  );
  await child.close();
  // The persisted parent prefix (1 row) plus the child's own rows (events 1
  // and 2 in memory, the marker, and the closer) are all written once.
  assert.equal(store.rows.get(CHILD)!.length, 5);
  const read = await persistence.open(CHILD as never, 'read');
  assert.deepEqual(
    (await read.read()).events,
    [...events(3), marker, ...events(1, { start: 4 })],
  );
  await read.close();
});

test('a continuation is snapshotted so caller mutation mid-create cannot alter it', async (t) => {
  const store = memoryStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  await writeParent(persistence, 3);

  const continuation = events(2, { start: 3 });
  const creating = persistence.create(header(CHILD) as never, {
    parentSource: {
      sessionId: PARENT as never,
      endSeq: SessionLogOffset(3),
      continuation,
    },
  } as never);
  // Mutate the caller's array while the create is between the pre-read checks
  // and the durable write: the snapshot must win.
  continuation[0] = { type: 'turn/start', seq: 99, time: 1, data: { turn: 99 } } as SessionEvent;
  continuation.push({ type: 'turn/start', seq: 100, time: 1, data: { turn: 100 } } as SessionEvent);
  const child = await creating;
  await child.close();
  const read = await persistence.open(CHILD as never, 'read');
  assert.deepEqual((await read.read()).events, [...events(3), ...events(2, { start: 3 })]);
  await read.close();
});

test('continuation create waits for this process open parent writer before reading the parent', async (t) => {
  const store = memoryStore();
  // Park the parent's pending append: the child create must not read the
  // parent's stored log until the parent writer has stored it.
  const parked = gate();
  const originalAppend = store.appendMessages.bind(store);
  store.appendMessages = async (id: string, body: { prev_seq: number; messages: Array<Record<string, unknown>> }) => {
    if (id === PARENT) await parked.promise;
    return originalAppend(id, body);
  };
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);

  const parent = await persistence.create(header(PARENT) as never);
  const appending = parent.append(events(3) as never);
  appending.catch(() => {});

  const creating = persistence.create(header(CHILD) as never, {
    parentSource: {
      sessionId: PARENT as never,
      endSeq: SessionLogOffset(3),
      continuation: events(1, { start: 3 }),
    },
  } as never);
  await settle();
  // The parent rows are not stored yet; the child create stays parked.
  assert.equal(store.rows.has(PARENT), false);
  assert.equal(store.createCalls.includes(CHILD), false, 'no child before the parent is stored');

  parked.release();
  const child = await creating;
  await appending;
  await child.close();
  assert.equal(store.rows.get(CHILD)!.length, 4);
  const read = await persistence.open(CHILD as never, 'read');
  assert.deepEqual((await read.read()).events, [...events(3), ...events(1, { start: 3 })]);
  await read.close();
});

test('a seeded header whose inherited count differs from endSeq is refused before the parent is read', async (t) => {
  const store = memoryStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);

  await assert.rejects(
    persistence.create(
      header(CHILD, true) as never,
      {
        inheritedEventCount: SessionLogOffset(2),
        parentSource: {
          sessionId: PARENT as never,
          endSeq: SessionLogOffset(3),
          continuation: events(2, { start: 3 }),
        },
      } as never,
    ),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'SESSION_FORK_INHERITED_COUNT_MISMATCH');
      return true;
    },
  );
  // Refused before the parent is read: no parent lookup, no child created.
  assert.deepEqual(store.createCalls, []);
});

test('an unseeded header with a nonzero inherited count is refused', async (t) => {
  const store = memoryStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  await assert.rejects(
    persistence.create(
      header(CHILD) as never,
      {
        inheritedEventCount: SessionLogOffset(1),
        parentSource: {
          sessionId: PARENT as never,
          endSeq: SessionLogOffset(1),
          continuation: events(1, { start: 1 }),
        },
      } as never,
    ),
    (error: unknown) => (error as { code?: string }).code === 'SESSION_FORK_INHERITED_COUNT_MISMATCH',
  );
  assert.deepEqual(store.createCalls, []);
});

test('a noncontiguous continuation is refused before the parent is read', async (t) => {
  const store = memoryStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  await writeParent(persistence, 3);
  await assert.rejects(
    persistence.create(
      header(CHILD) as never,
      {
        parentSource: {
          sessionId: PARENT as never,
          endSeq: SessionLogOffset(3),
          continuation: events(2, { start: 4 }),
        },
      } as never,
    ),
    /seq mismatch/,
  );
  assert.deepEqual(store.createCalls, [PARENT], 'no child session was created');
});

test('a parent that stores fewer than endSeq events refuses without creating a child', async (t) => {
  const store = memoryStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  await writeParent(persistence, 2);
  await assert.rejects(
    persistence.create(
      header(CHILD) as never,
      {
        parentSource: {
          sessionId: PARENT as never,
          endSeq: SessionLogOffset(3),
          continuation: events(1, { start: 3 }),
        },
      } as never,
    ),
    (error: unknown) =>
      (error as { code?: string }).code === 'SESSION_FORK_PREFIX_NOT_PERSISTED',
  );
  assert.deepEqual(store.createCalls, [PARENT], 'no child session was created');
});

test('a missing parent throws a not-found pointing at the parent, not the prefix code', async (t) => {
  const store = memoryStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  await assert.rejects(
    persistence.create(
      header(CHILD) as never,
      {
        parentSource: {
          sessionId: 'absent' as never,
          endSeq: SessionLogOffset(1),
          continuation: events(1, { start: 1 }),
        },
      } as never,
    ),
    (error: unknown) => {
      assert.ok(error instanceof SessionPersistenceNotFoundError);
      // The contract points the not-found at the parent, not the child.
      assert.equal(error.sessionId, 'absent');
      return true;
    },
  );
  assert.deepEqual(store.createCalls, [], 'no child session was created');
});

test('neither events nor continuation in parentSource is refused', async (t) => {
  const store = memoryStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  await assert.rejects(
    persistence.create(
      header(CHILD) as never,
      {
        parentSource: { sessionId: PARENT as never, endSeq: SessionLogOffset(0) } as never,
      },
    ),
    /Invalid fork source/,
  );
  assert.deepEqual(store.createCalls, []);
});

test('a legacy endSeq beyond the supplied events is refused', async (t) => {
  const store = memoryStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  await assert.rejects(
    persistence.create(
      header(CHILD) as never,
      {
        parentSource: {
          sessionId: PARENT as never,
          endSeq: SessionLogOffset(4),
          events: events(3),
        },
      } as never,
    ),
    /Invalid fork prefix/,
  );
  assert.deepEqual(store.createCalls, []);
});

test('a seeded continuation create stores the inherited marker and validates the whole log', async (t) => {
  const store = memoryStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  // An unseeded parent whose stored log carries the inherited marker at its
  // tail: 2 own events, then `session/end-seed { inherited: true }` at seq 2.
  const parent = await persistence.create(header(PARENT) as never);
  const marker: SessionEvent = {
    type: 'session/end-seed',
    seq: 2,
    time: 1002,
    data: { inherited: true },
  } as SessionEvent;
  await parent.append([...events(2), marker] as never);
  await parent.close();

  // The child is seeded through seq 3 (prefix + its own inherited marker) and
  // adds one event after it. DSH 0.4's createData appends the inherited marker
  // at the cut before the continuation reaches the backend, so the marker is
  // the continuation's first event.
  const childMarker: SessionEvent = {
    type: 'session/end-seed',
    seq: 3,
    time: 1003,
    data: { inherited: true },
  } as SessionEvent;
  const child = await persistence.create(
    { ...header(CHILD), isSeeded: true } as never,
    {
      inheritedEventCount: SessionLogOffset(3),
      parentSource: {
        sessionId: PARENT as never,
        endSeq: SessionLogOffset(3),
        continuation: [childMarker, ...events(1, { start: 4 })],
      },
    } as never,
  );
  await child.close();
  assert.equal(store.rows.get(CHILD)!.length, 5);
  const read = await persistence.open(CHILD as never, 'read');
  assert.deepEqual(
    (await read.read()).events,
    [...events(2), marker, childMarker, ...events(1, { start: 4 })],
  );
  await read.close();
});
