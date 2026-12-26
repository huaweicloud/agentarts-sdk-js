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
): Payload => ({
  type: 'tool/call',
  seq,
  time: 1000 + seq,
  data: { callId, name, arguments: args },
});

const toolResult = (
  seq: number,
  callId = 'c' + (seq - 1),
  text = '- [0.91] (semantic) a fact',
  meta?: Record<string, unknown>,
): Payload => ({
  type: 'tool/result',
  seq,
  time: 1000 + seq,
  surfaceOp: 'append',
  data: {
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
}

function memoryStore({ header: stored }: { header?: Record<string, unknown> } = {}): MemoryStore & {
  line(sessionId: string): StoreLine;
} {
  const lines = new Map<string, StoreLine>();
  const line = (sessionId: string): StoreLine => {
    if (!lines.has(sessionId))
      lines.set(sessionId, { rows: [], calls: [], readHooks: [], hooks: [] });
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
      const { rows } = line(sessionId);
      return { total: rows.length, offset, items: rows.slice(offset, offset + limit) };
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
const copies = (line: StoreLine): number[] =>
  line.rows.map((row) => {
    const meta = JSON.parse(String(row.meta)).harness as { extract?: string };
    return meta.extract !== undefined ? 1 : 0;
  });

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
  // Only foreign tool rows carry a marked extraction copy; dialogue rows own
  // their native text, memory-tool rows carry none at all.
  assert.deepEqual(copies(store.line(id)), [0, 0, 0, 1, 1, 0, 0]);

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
  assert.deepEqual(copies(store.line(id)), [0]);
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
