import { test } from 'vitest';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session';

import {
  SessionJournal,
  type MemoryStore,
} from '../../../../packages/dsh-agentarts-memory/src/persistence/journal.js';
import {
  createDshCodec,
  type DshEvent,
} from '../../../../packages/dsh-agentarts-memory/src/persistence/message-codec.js';
import { DshSessionPersistence } from '../../../../packages/dsh-agentarts-memory/src/persistence/session-persistence.js';
import {
  MemoryToolOrigin,
  type OriginVerdict,
} from '../../../../packages/dsh-agentarts-memory/src/memory/tool-origin.js';
import type { PinnedConnection } from '../../../../packages/dsh-agentarts-memory/src/shared/agentarts-memory-client.js';
import { SessionIdentities } from '../../../../packages/dsh-agentarts-memory/src/shared/identity.js';

// RFC 0004: the plugin's own memory tools persist their calls and results
// like every other event, but always as skip_extract=true, and without an
// extraction text copy — the memory service must never re-ingest a search
// result as a discovered fact. Identification uses exact registered names and
// the plugin-written agentartsMemory marker; a restart resolves origins from
// the bounded committed tail.

const id = 'origin-session';
const header = { id, version: SESSION_FORMAT_VERSION, createdAt: 1000, isSeeded: false };

type Payload = DshEvent['payload'];

const userMessage = (seq: number, text = '你好'): Payload =>
  ({
    type: 'user/message',
    seq,
    time: 1000 + seq,
    surfaceOp: 'append',
    data: {
      id: 'm' + seq,
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text }],
    },
  }) as Payload;

const toolCall = (
  seq: number,
  name: string,
  callId = 'c' + seq,
  args = '{"query":"x"}',
  at: [number, number] = [1, 1],
): Payload => ({
  type: 'tool/call',
  seq,
  time: 1000 + seq,
  data: { callId, name, arguments: args, turn: at[0], step: at[1] },
});

const toolResult = (
  seq: number,
  callId = 'c' + (seq - 1),
  text = '- [0.91] (semantic) a fact',
  meta?: Record<string, unknown>,
  at: [number, number] = [1, 1],
): Payload => ({
  type: 'tool/result',
  seq,
  time: 1000 + seq,
  surfaceOp: 'append',
  data: {
    turn: at[0],
    step: at[1],
    ...(meta ? { meta } : {}),
    message: {
      id: 'r' + seq,
      role: 'tool',
      source: { kind: 'tool', callId },
      content: [{ type: 'text', text }],
      toolCallId: callId,
    },
  },
});

interface StoreLine {
  rows: Array<Record<string, unknown>>;
  calls: Array<{ prev_seq: number; messages: Array<Record<string, unknown>> }>;
  readHooks: Array<() => Promise<void>>;
  hooks: Array<() => Promise<void>>;
  /** Completed committed-range reads (origin lookups), for sharing assertions. */
  reads: number;
}

function memoryStore({ header: stored }: { header?: Record<string, unknown> } = {}): MemoryStore & {
  line(sessionId: string): StoreLine;
} {
  const lines = new Map<string, StoreLine>();
  const line = (sessionId: string): StoreLine => {
    if (!lines.has(sessionId))
      lines.set(sessionId, { rows: [], calls: [], readHooks: [], hooks: [], reads: 0 });
    return lines.get(sessionId)!;
  };
  return {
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
      const current = line(sessionId);
      current.reads += 1;
      return {
        total: current.rows.length,
        offset,
        items: current.rows.slice(offset, offset + limit),
      };
    },
    async appendMessages(
      sessionId: string,
      body: { prev_seq: number; messages: Array<Record<string, unknown>> },
    ) {
      const current = line(sessionId);
      current.calls.push({ prev_seq: body.prev_seq, messages: body.messages });
      await current.hooks.shift()?.();
      if (body.prev_seq !== current.rows.length) throw new Error('position conflict');
      const appended = body.messages.map((message, at) => ({
        ...message,
        seq: body.prev_seq + at + 1,
      }));
      current.rows.push(...appended);
      return { count: appended.length, messages: appended };
    },
    async deleteSession() {},
    async listSessions() {
      return { items: [] };
    },
    async getMessage() {
      return undefined;
    },
  } as unknown as MemoryStore & { line(sessionId: string): StoreLine };
}

interface TestContext {
  emit(event: string, ...args: unknown[]): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sessionPersistence: any;
}

async function mount(
  t: { onTestFinished(fn: () => unknown): void },
  store: MemoryStore,
  journal: SessionJournal,
): Promise<TestContext> {
  const ctx = new Context();
  t.onTestFinished(() => ctx.fiber.dispose());
  await ctx.plugin(DshSessionPersistence, journal);
  return ctx as unknown as TestContext;
}

const originJournal = (store: MemoryStore, names?: readonly string[]) =>
  new SessionJournal(store, createDshCodec(), {
    extractEnabled: true,
    appendDebounceMs: 0,
    toolOrigin: new MemoryToolOrigin(names ?? ['huawei_memory_search', 'huawei_memory_save']),
  });

const flags = (line: StoreLine): boolean[] => line.rows.map((row) => row.skip_extract as boolean);
// Let pending microtasks (the identity check, the look-back start) run.
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
test('memory-tool calls and results skip extraction; ordinary tools keep it (RFC 0004)', async (t) => {
  const store = memoryStore({ header });
  const ctx = await mount(t, store, originJournal(store));
  const handle = await ctx.sessionPersistence.create(header);

  ctx.emit('session/event', { id }, userMessage(0));
  ctx.emit('session/event', { id }, toolCall(1, 'huawei_memory_search', 'call-1'));
  ctx.emit(
    'session/event',
    { id },
    toolResult(2, 'call-1', '- [0.91] (semantic) a fact', {
      agentartsMemory: { memories: [] },
    }),
  );
  ctx.emit('session/event', { id }, toolCall(3, 'run_tests', 'call-2'));
  ctx.emit('session/event', { id }, toolResult(4, 'call-2', '3 passed'));
  ctx.emit('session/event', { id }, toolCall(5, 'huawei_memory_save', 'call-3'));
  ctx.emit('session/event', { id }, toolResult(6, 'call-3', 'saved: false'));
  await handle.flush();

  // user, search call, search result, tests call, tests result, save call, save result
  assert.deepEqual(flags(store.line(id)), [false, true, true, false, false, true, true]);
  assert.deepEqual(
    store.line(id).rows.slice(1).map((row) => (row.parts as Array<{ type: string }>).map((part) => part.type)),
    [
      ['tool_call', 'data'], ['tool_result', 'data'],
      ['tool_call', 'data'], ['tool_result', 'data'],
      ['tool_call', 'data'], ['tool_result', 'data'],
    ],
  );

  // Mixed flags survived as one merged batch per contiguous run, replay intact.
  const { events } = await handle.read();
  assert.equal(events.length, 7);
  assert.equal(events[1]!.data.name, 'huawei_memory_search');
});

test('a result without marker resolves through the call association', async (t) => {
  const store = memoryStore({ header });
  const ctx = await mount(t, store, originJournal(store));
  const handle = await ctx.sessionPersistence.create(header);
  ctx.emit('session/event', { id }, toolCall(0, 'huawei_memory_search', 'call-x'));
  ctx.emit('session/event', { id }, toolResult(1, 'call-x', 'no marker on this one'));
  await handle.flush();
  assert.deepEqual(flags(store.line(id)), [true, true]);
});

test('after a restart, the bounded committed lookup classifies both ways', async (t) => {
  const store = memoryStore({ header });
  // Phase one: write a memory call and a foreign call through a live handle,
  // then close it — the association table dies with the writer.
  const first = originJournal(store);
  const ctx1 = await mount(t, store, first);
  const handle1 = await ctx1.sessionPersistence.create(header);
  ctx1.emit('session/event', { id }, userMessage(0));
  ctx1.emit('session/event', { id }, toolCall(1, 'huawei_memory_search', 'call-r'));
  ctx1.emit('session/event', { id }, toolCall(2, 'shell', 'call-s'));
  await handle1.flush();
  await handle1.close();

  // Phase two: a fresh process receives the results with no association.
  const journal = originJournal(store);
  const ctx = await mount(t, store, journal);
  const handle = await ctx.sessionPersistence.open(id, 'write');
  ctx.emit('session/event', { id }, toolResult(3, 'call-r', 'restarted result'));
  ctx.emit('session/event', { id }, toolResult(4, 'call-s', 'foreign result'));
  await handle.flush();
  assert.deepEqual(flags(store.line(id)), [false, true, false, true, false]);
});

test('an unverifiable origin keeps the row but skips extraction', async (t) => {
  const store = memoryStore({ header });
  const ctx = await mount(t, store, originJournal(store));
  const handle = await ctx.sessionPersistence.create(header);
  // A result for a call this process never saw, with a failing tail read.
  store.line(id).readHooks.push(async () => {
    throw new Error('tail read failed');
  });
  ctx.emit('session/event', { id }, toolResult(0, 'call-ghost', 'unknown origin'));
  await handle.flush();
  assert.deepEqual(flags(store.line(id)), [true]);
});

test('with the tools unregistered no tool row is treated as a memory tool', async (t) => {
  const store = memoryStore({ header });
  const ctx = await mount(t, store, originJournal(store, []));
  const handle = await ctx.sessionPersistence.create(header);
  ctx.emit('session/event', { id }, toolCall(0, 'huawei_memory_search', 'call-1'));
  ctx.emit('session/event', { id }, toolResult(1, 'call-1', 'plain', { agentartsMemory: {} }));
  await handle.flush();
  assert.deepEqual(flags(store.line(id)), [false, false]);
});

test('an ambiguous reused id stays unknown live and releases its entry (S9 parity)', () => {
  const origin = new MemoryToolOrigin(['huawei_memory_search', 'huawei_memory_save']);
  const record = (
    type: string,
    data: Record<string, unknown>,
  ): { type: string; payload: { type: string; data: Record<string, unknown> } } => ({
    type,
    payload: { type, data },
  });
  assert.equal(
    origin.classify(
      's',
      record('tool/call', { name: 'huawei_memory_save', callId: 'c1', turn: 1, step: 1 }),
    ),
    'memory',
  );
  // The id is reused by a foreign call while the first never finished: the
  // live table cannot tell them apart, exactly like the journal's backfill.
  assert.equal(
    origin.classify('s', record('tool/call', { name: 'shell', callId: 'c1', turn: 1, step: 2 })),
    'foreign',
  );
  assert.equal(
    origin.classify(
      's',
      record('tool/result', { message: { toolCallId: 'c1' }, turn: 1, step: 1 }),
    ),
    'unknown',
  );
  // A sequential reuse after the result completed is not ambiguous.
  assert.equal(
    origin.classify('s', record('tool/call', { name: 'shell', callId: 'c1', turn: 1, step: 3 })),
    'foreign',
  );
  assert.equal(
    origin.classify(
      's',
      record('tool/result', { message: { toolCallId: 'c1' }, turn: 1, step: 3 }),
    ),
    'foreign',
  );
});

test('a live result with a mismatched turn or step defers to the journal rules', () => {
  const origin = new MemoryToolOrigin(['huawei_memory_search']);
  const record = (
    type: string,
    data: Record<string, unknown>,
  ): { type: string; payload: { type: string; data: Record<string, unknown> } } => ({
    type,
    payload: { type, data },
  });
  assert.equal(
    origin.classify('s', record('tool/call', { name: 'shell', callId: 'c2', turn: 2, step: 4 })),
    'foreign',
  );
  // Step mismatch: unresolved locally, the queue's bounded lookup re-judges.
  assert.equal(
    origin.classify(
      's',
      record('tool/result', { message: { toolCallId: 'c2' }, turn: 2, step: 3 }),
    ),
    'unknown',
  );
  // A matching result on a fresh call still resolves locally.
  assert.equal(
    origin.classify('s', record('tool/call', { name: 'shell', callId: 'c3', turn: 3, step: 1 })),
    'foreign',
  );
  assert.equal(
    origin.classify(
      's',
      record('tool/result', { message: { toolCallId: 'c3' }, turn: 3, step: 1 }),
    ),
    'foreign',
  );
  // Missing turn/step on either side never conflicts by itself.
  assert.equal(
    origin.classify('s', record('tool/call', { name: 'shell', callId: 'c4' })),
    'foreign',
  );
  assert.equal(
    origin.classify('s', record('tool/result', { message: { toolCallId: 'c4' }, turn: 9 })),
    'foreign',
  );
});

test('a reused callId stays skipped live, without a restart (S9 live parity)', async (t) => {
  const store = memoryStore({ header });
  const ctx = await mount(t, store, originJournal(store));
  const handle = await ctx.sessionPersistence.create(header);
  // An unfinished memory-tool call at step 1, then the same id reused by a
  // shell call at step 2 — the live table must not let the later call decide.
  ctx.emit('session/event', { id }, toolCall(0, 'huawei_memory_save', 'call-9', '{}', [1, 1]));
  ctx.emit('session/event', { id }, toolCall(1, 'shell', 'call-9', 'ls', [1, 2]));
  ctx.emit('session/event', { id }, toolResult(2, 'call-9', 'plain output', undefined, [1, 1]));
  await handle.flush();
  // Row kept, extraction skipped — the same answer the restart path gives.
  assert.deepEqual(flags(store.line(id)), [true, false, true]);
});

test('a single live result with a mismatched step skips extraction (S9 live parity)', async (t) => {
  const store = memoryStore({ header });
  const ctx = await mount(t, store, originJournal(store));
  const handle = await ctx.sessionPersistence.create(header);
  ctx.emit('session/event', { id }, toolCall(0, 'shell', 'call-8', 'ls', [1, 2]));
  ctx.emit('session/event', { id }, toolResult(1, 'call-8', 'plain output', undefined, [1, 1]));
  await handle.flush();
  assert.deepEqual(flags(store.line(id)), [false, true]);
  // A matching step still extracts — no over-blocking.
  ctx.emit('session/event', { id }, toolCall(2, 'shell', 'call-7', 'pwd', [1, 3]));
  ctx.emit('session/event', { id }, toolResult(3, 'call-7', '/tmp', undefined, [1, 3]));
  await handle.flush();
  assert.deepEqual(flags(store.line(id)).slice(2), [false, false]);
});

test('closing the writer releases the session association table', () => {
  const origin = new MemoryToolOrigin(['huawei_memory_search']);
  const record = (
    type: string,
    data: Record<string, unknown>,
  ): { type: string; payload: { type: string; data: Record<string, unknown> } } => ({
    type,
    payload: { type, data },
  });
  assert.equal(
    origin.classify('s', record('tool/call', { name: 'huawei_memory_search', callId: 'c1' })),
    'memory',
  );
  assert.equal(
    origin.classify('s', record('tool/call', { name: 'shell', callId: 'c2' })),
    'foreign',
  );
  assert.equal(
    origin.classify('s', record('tool/result', { message: { toolCallId: 'c1' } })),
    'memory',
  );
  assert.equal(
    origin.classify('s', record('tool/result', { message: { toolCallId: 'c2' } })),
    'foreign',
  );
  const unknown: OriginVerdict = origin.classify(
    's',
    record('tool/result', { message: { toolCallId: 'c3' } }),
  );
  assert.equal(unknown, 'unknown');
  origin.releaseSession('s');
  assert.equal(
    origin.classify('s', record('tool/result', { message: { toolCallId: 'c1' } })),
    'unknown',
  );
});

test('a reused callId resolves to the most recent unfinished call after a restart (S9)', async (t) => {
  const store = memoryStore({ header });
  // Phase one: shell call c1 with its result, then the id is reused by a
  // memory-tool call that has not finished.
  const first = originJournal(store);
  const ctx1 = await mount(t, store, first);
  const handle1 = await ctx1.sessionPersistence.create(header);
  ctx1.emit('session/event', { id }, toolCall(0, 'shell', 'c1', '{}', [1, 1]));
  ctx1.emit('session/event', { id }, toolResult(1, 'c1', 'shell output', undefined, [1, 1]));
  ctx1.emit(
    'session/event',
    { id },
    toolCall(2, 'huawei_memory_search', 'c1', '{"query":"q"}', [1, 2]),
  );
  await handle1.flush();
  await handle1.close();

  // Phase two: the fresh process has no association — the bounded lookup must
  // match by turn/step and order: the finished shell call no longer counts.
  const journal = originJournal(store);
  const ctx = await mount(t, store, journal);
  const handle = await ctx.sessionPersistence.open(id, 'write');
  ctx.emit('session/event', { id }, toolResult(3, 'c1', 'search result', undefined, [1, 2]));
  await handle.flush();
  assert.deepEqual(flags(store.line(id)), [false, false, true, true]);
  assert.equal(store.line(id).reads > 0, true, 'the restart path consulted the committed tail');
  await handle.close();
});

test('an ambiguous reused callId stays unknown and learns nothing (S9)', async (t) => {
  const store = memoryStore({ header });
  const first = originJournal(store);
  const ctx1 = await mount(t, store, first);
  const handle1 = await ctx1.sessionPersistence.create(header);
  ctx1.emit('session/event', { id }, toolCall(0, 'shell', 'c1', '{}', [1, 1]));
  ctx1.emit(
    'session/event',
    { id },
    toolCall(1, 'huawei_memory_save', 'c1', '{"content":"x"}', [1, 2]),
  );
  await handle1.flush();
  await handle1.close();

  const journal = originJournal(store);
  const ctx = await mount(t, store, journal);
  const handle = await ctx.sessionPersistence.open(id, 'write');
  ctx.emit('session/event', { id }, toolResult(2, 'c1', 'ambiguous result', undefined, [1, 3]));
  await handle.flush();
  // Two unfinished calls disagree on their tool: uncertain → row kept,
  // extraction skipped, and the association table stays empty (a later result
  // for c1 must still be unknown, not resolved by a wrong learned verdict).
  assert.deepEqual(flags(store.line(id)), [false, true, true]);
  assert.equal(
    journal.toolOrigin!.classify(id, {
      type: 'tool/result',
      payload: { type: 'tool/result', data: { message: { toolCallId: 'c1' } } },
    }),
    'unknown',
  );
  await handle.close();
});

test('a result whose every same-id call already finished stays unknown (S9)', async (t) => {
  const store = memoryStore({ header });
  const first = originJournal(store);
  const ctx1 = await mount(t, store, first);
  const handle1 = await ctx1.sessionPersistence.create(header);
  ctx1.emit('session/event', { id }, toolCall(0, 'huawei_memory_search', 'c1', '{}', [1, 1]));
  ctx1.emit('session/event', { id }, toolResult(1, 'c1', 'first result', undefined, [1, 1]));
  await handle1.flush();
  await handle1.close();

  const journal = originJournal(store);
  const ctx = await mount(t, store, journal);
  const handle = await ctx.sessionPersistence.open(id, 'write');
  // No metadata on the second result: it could belong to a call outside the
  // window, so the lookup must not pretend the finished call owns it.
  ctx.emit('session/event', { id }, toolResult(2, 'c1', 'second result', undefined, [1, 2]));
  await handle.flush();
  assert.deepEqual(flags(store.line(id)), [true, true, true]);
  await handle.close();
});

test('queue capacity is reserved at reception, not after the origin lookup (S3)', async (t) => {
  const store = memoryStore({ header });
  const ctx = await mount(t, store, originJournal(store));
  const handle = await ctx.sessionPersistence.create(header);
  // The committed-range read hangs until released: the origin lookup stays
  // pending for as long as the test needs it to.
  let releaseRead!: () => void;
  store.line(id).readHooks.push(
    () =>
      new Promise<void>((resolve) => {
        releaseRead = resolve;
      }),
  );
  ctx.emit('session/event', { id }, toolResult(0, 'call-ghost', 'unknown origin'));
  // A backlog beyond the queue's limits must be refused at reception — under
  // the old serialized chain this append would have waited behind the lookup
  // instead of observing the capacity limits.
  const backlog = Array.from({ length: 2048 }, (_, seq) =>
    userMessage(seq + 1, 'backlog'),
  ) as never[];
  await assert.rejects(handle.append(backlog), /append queue limit exceeded/);
  releaseRead();
  // The latched overflow is the queue's terminal answer for later writers.
  await assert.rejects(handle.close(), /append queue limit exceeded/);
});

test('one batch shares a single bounded origin lookup (S3)', async (t) => {
  const store = memoryStore({ header });
  const ctx = await mount(t, store, originJournal(store));
  const handle = await ctx.sessionPersistence.create(header);
  const before = store.line(id).reads;
  await handle.append([
    { ...toolResult(0, 'call-a', 'first unknown') } as never,
    { ...toolResult(1, 'call-b', 'second unknown') } as never,
  ]);
  await handle.flush();
  // Both unknown callIds resolved through one committed-tail scan.
  assert.equal(store.line(id).reads, before + 1);
  assert.deepEqual(flags(store.line(id)), [true, true]);
  await handle.close();
});

test('an unselected result type never triggers a remote origin lookup (S3)', async (t) => {
  const store = memoryStore({ header });
  const journal = new SessionJournal(store, createDshCodec(), {
    extractEnabled: true,
    extractTypes: ['user/message'],
    appendDebounceMs: 0,
    toolOrigin: new MemoryToolOrigin(['huawei_memory_search', 'huawei_memory_save']),
  });
  const ctx = await mount(t, store, journal);
  const handle = await ctx.sessionPersistence.create(header);
  const before = store.line(id).reads;
  ctx.emit('session/event', { id }, toolResult(0, 'call-ghost', 'unknown origin'));
  await handle.flush();
  assert.equal(store.line(id).reads, before, 'no committed-range read was needed');
  assert.deepEqual(flags(store.line(id)), [true]);
  await handle.close();
});

test('the identity snapshot latches at event reception, not at flush time (S2)', async (t) => {
  const store = memoryStore({ header });
  let bound: { actorId: string } | undefined = { actorId: 'P' };
  const identities = new SessionIdentities({
    mode: 'provider',
    actorId: 'unused',
    assistantId: 'dsh',
    provider: { resolve: async () => bound },
  });
  const journal = new SessionJournal(store, createDshCodec(), {
    extractEnabled: true,
    appendDebounceMs: 0,
    toolOrigin: new MemoryToolOrigin(['huawei_memory_search']),
    identity: identities,
  });
  const ctx = await mount(t, store, journal);
  const handle = await ctx.sessionPersistence.create(header);
  // The provider check must pass before the look-back: wait until the
  // committed-range read has actually been entered, so the ordering below
  // observes a binding that is revoked only after the lookup started.
  let releaseRead!: () => void;
  const readEntered = new Promise<void>((resolve) => {
    store.line(id).readHooks.push(
      () =>
        new Promise<void>((resolveRead) => {
          resolve();
          releaseRead = resolveRead;
        }),
    );
  });
  ctx.emit('session/event', { id }, toolResult(0, 'call-ghost', 'unknown origin'));
  await readEntered;
  // A dialogue row arrives while the binding is revoked: its extraction
  // verdict is snapshotted at reception and must not flip back when the
  // binding returns before the flush.
  bound = undefined;
  ctx.emit('session/event', { id }, userMessage(1, 'written while unbound'));
  bound = { actorId: 'P' };
  releaseRead();
  await handle.flush();
  assert.deepEqual(flags(store.line(id)), [true, true]);
  await handle.close();
});

test('a revoked provider binding starts no look-back read (S2)', async (t) => {
  const store = memoryStore({ header });
  let bound: { actorId: string } | undefined = { actorId: 'P' };
  const identities = new SessionIdentities({
    mode: 'provider',
    actorId: 'unused',
    assistantId: 'dsh',
    provider: { resolve: async () => bound },
  });
  const journal = new SessionJournal(store, createDshCodec(), {
    extractEnabled: true,
    appendDebounceMs: 0,
    toolOrigin: new MemoryToolOrigin(['huawei_memory_search']),
    identity: identities,
  });
  // The writer is created under a matching binding; the binding then points
  // elsewhere before the unknown result arrives.
  const ctx = await mount(t, store, journal);
  const handle = await ctx.sessionPersistence.create(header);
  const before = store.line(id).reads;
  bound = { actorId: 'other' };
  ctx.emit('session/event', { id }, toolResult(0, 'call-ghost', 'unknown origin'));
  await turn();
  await handle.flush();
  assert.equal(
    store.line(id).reads,
    before,
    'a binding the check refused never consults the committed tail',
  );
  assert.deepEqual(flags(store.line(id)), [true], 'the row is kept but not extractable');
  await handle.close();
});

test('concurrent live results share a scan and cannot reuse a consumed origin', async (t) => {
  const store = memoryStore({ header });
  const first = await mount(t, store, originJournal(store));
  const writer = await first.sessionPersistence.create(header);
  first.emit('session/event', { id }, toolCall(0, 'shell', 'c1'));
  first.emit('session/event', { id }, toolCall(1, 'shell', 'c2'));
  await writer.flush();
  await writer.close();

  const ctx = await mount(t, store, originJournal(store));
  const handle = await ctx.sessionPersistence.open(id, 'write');
  const before = store.line(id).reads;
  ctx.emit('session/event', { id }, toolResult(2, 'c1', 'mismatched turn', undefined, [2, 1]));
  ctx.emit('session/event', { id }, toolResult(3, 'c2', 'matching shell'));
  ctx.emit('session/event', { id }, toolResult(4, 'c2', 'reused id'));
  await handle.flush();
  assert.equal(store.line(id).reads - before, 2);
  assert.deepEqual(flags(store.line(id)), [false, false, true, false, true]);
  await handle.close();
});

test('a marked result consumes its in-memory association', () => {
  const origin = new MemoryToolOrigin(['huawei_memory_search']);
  origin.classify(id, { type: 'tool/call', payload: toolCall(0, 'shell', 'c1') });
  assert.equal(
    origin.classify(id, {
      type: 'tool/result',
      payload: toolResult(1, 'c1', 'marked', { agentartsMemory: {} }),
    }),
    'memory',
  );
  assert.equal(
    origin.classify(id, { type: 'tool/result', payload: toolResult(2, 'c1') }),
    'unknown',
  );
});

// ------------------------------------------------ connection-pinned lookup

const connection = (origin: string): PinnedConnection => ({
  target: { endpoint: new URL(origin), space: 'space' },
  authentication: ['ak'],
});

function pinnedStore() {
  const store = memoryStore();
  let live: PinnedConnection;
  const reads: (PinnedConnection | undefined)[] = [];
  return {
    ...store,
    reads,
    captureConnection: () => live,
    switchTo: (conn: PinnedConnection) => { live = conn; },
    listMessages(...args: Parameters<MemoryStore['listMessages']>) {
      if (args[1].recovery) reads.push(args[2]);
      return store.listMessages(...args);
    },
  };
}

test('the look-back pins its committed-tail reads to the connection the events arrived on', async (t) => {
  const store = pinnedStore();
  const A = connection('https://a.example');
  const B = connection('https://b.example');
  store.switchTo(A);
  const journal = originJournal(store);
  const ctx = await mount(t, store, journal);
  const handle = await ctx.sessionPersistence.create(header);
  // An unknown result accepted under A; the live connection moves to B before
  // the flush drives the lookup: the committed tail must still be read from A.
  ctx.emit('session/event', { id }, toolResult(0, 'call-ghost', 'unknown origin'));
  store.switchTo(B);
  await handle.flush();
  assert.deepEqual(store.reads, [A], 'the shared look-back read stayed pinned to A');
  await handle.close();
});

test('appends under different credentials share no look-back read', async (t) => {
  const store = pinnedStore();
  const A = connection('https://a.example');
  // Same target, different credential selection: a distinct pinned connection
  // the queue's namespace guard still lets through.
  const B = { ...A, authentication: ['sk'] };
  store.switchTo(A);
  const journal = originJournal(store);
  const ctx = await mount(t, store, journal);
  const handle = await ctx.sessionPersistence.create(header);
  // One unknown result under A's credential selection and one under B's: the
  // queue's namespace guard lets both through (same origin and space), but
  // they are distinct pinned connections — two look-back reads, never one
  // shared across the switch.
  ctx.emit('session/event', { id }, toolResult(0, 'call-a', 'unknown under A'));
  store.switchTo(B);
  ctx.emit('session/event', { id }, toolResult(1, 'call-b', 'unknown under B'));
  await handle.flush();
  assert.deepEqual(
    store.reads,
    [A, B],
    'each connection got its own committed-tail read, in append order',
  );
  assert.deepEqual(flags(store.line(id)), [true, true], 'both unknown rows stay skipped');
  await handle.close();
});
