import { test } from 'vitest';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';

import {
  createRecallMessage,
} from '../../../../packages/dsh-agentarts-memory/src/memory/recall.js';
import { memoryRef } from '../../../../packages/dsh-agentarts-memory/src/memory/context.js';
import {
  SessionJournal,
} from '../../../../packages/dsh-agentarts-memory/src/persistence/journal.js';
import {
  dshCodec,
  createDshCodec,
  type DshEvent,
} from '../../../../packages/dsh-agentarts-memory/src/persistence/message-codec.js';
import { DshSessionPersistence } from '../../../../packages/dsh-agentarts-memory/src/persistence/session-persistence.js';
import { SessionIdentities } from '../../../../packages/dsh-agentarts-memory/src/shared/identity.js';
import { SessionStoreError } from '../../../../packages/dsh-agentarts-memory/src/shared/session-store-error.js';
import {
  asRecord,
  deferred,
  header,
  id,
  lengths,
  liveToggle,
  liveTypes,
  liveAssistant,
  liveToolCall,
  liveToolResult,
  liveUser,
  memoryStore,
  mount,
  openQueue,
  outcome,
  rowFlags,
  rowIds,
  sent,
  turn,
  unavailable,
  userText,
  type Payload,
  type TestContext,
} from './append-fixture.js';

// Guards for the extraction toggle on the append path: eligibility, the
// whitelist, per-instance isolation, frozen eligibility across live switches
// and retries, provider-mode actor checks, and replay. Split out of the
// append-queue suite; both share the append-fixture store and mount.

const record = (seq: number, data?: Record<string, unknown>): DshEvent =>
  ({
    id: 'dsh:' + seq,
    type: 'turn/start',
    timestamp: new Date(1000 + seq).toISOString(),
    payload: { type: 'turn/start', seq, time: 1000 + seq, data: data ?? { turn: seq } } as Payload,
  }) as DshEvent;
const records = (seq: number): DshEvent => record(seq)!;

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
    rows.slice(0, 2).map((row) => (row.parts as Array<{ type: string }>).map((part) => part.type)),
    [['tool_call', 'data'], ['tool_result', 'data']],
  );
  const events = await new SessionJournal(store, dshCodec).records(id, 0);
  assert.deepEqual(
    events.map((item) => item.payload.type),
    ['tool/call', 'tool/result', 'assistant/message'],
  );
  assert.equal(
    (events[1]!.payload.data.message as { content: Array<{ text: string }> }).content[0]!.text,
    'done',
    'history reads restore the full tool result',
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
  assert.deepEqual(
    (rows[1]!.parts as Array<{ type: string }>).map((part) => part.type),
    ['tool_result', 'data'],
    'unselected tool events retain their native parts',
  );
  await queue.close();
});

test('an empty whitelist keeps every row skipped', async () => {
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

// ------------------------------------------------- frozen eligibility

test('a switch-off after reception tightens the queued rows to skipped', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const toggle = liveToggle();
  // The send is held in flight so the flip lands between enqueue and the
  // second append's acceptance — that append's eligibility is frozen under
  // the switch it sees at reception, and a later switch-on releases nothing.
  const gate = deferred();
  line.hooks.push(() => gate.promise, undefined);
  const queue = await new SessionJournal(store, dshCodec, toggle.options).open(id);
  const pending = queue.append([asRecord(userText(0)), asRecord(liveAssistant(1))], 0);
  await turn();
  toggle.set(false);
  const next = queue.append([asRecord(userText(2))], 2);
  await turn();
  const held = outcome(next);
  assert.deepEqual(lengths(line), [2], 'the second append is held behind the in-flight batch');
  toggle.set(true);
  gate.resolve();
  await Promise.all([pending, next]);
  assert.deepEqual(rowFlags(line), [false, false, true], 'a switch-on mid-flight releases nothing');
  await queue.close();
});

test('a whitelist narrowed after reception tightens only the queued unselected types', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const types = liveTypes();
  const queue = await new SessionJournal(store, dshCodec, types.options).open(id);
  const batch = [asRecord(userText(0)), asRecord(liveToolCall(1)), asRecord(liveToolResult(2))];
  const pending = queue.append(batch, 0);
  // The debounce window is 0 (microtask start), so the flip races the cut only
  // in-tick: enqueue, flip and send in the same turn decides by the flip —
  // which must be able to tighten, never loosen.
  types.set(['user/message']);
  await pending;
  assert.deepEqual(
    rowFlags(line),
    [false, true, true],
    'the narrowed whitelist skips the tool rows that were eligible at enqueue',
  );
  // Restoring the broad whitelist does not retroactively extract them.
  types.set(['user/message', 'assistant/message', 'tool/call', 'tool/result']);
  await queue.append([asRecord(liveToolCall(3)), asRecord(liveToolResult(4))], 3);
  assert.deepEqual(
    rowFlags(line).slice(3),
    [false, false],
    'later appends follow the restored whitelist again',
  );
  await queue.close();
});

test('a retained batch keeps its original eligibility across the retry', async () => {
  const store = memoryStore();
  const line = store.line(id);
  const toggle = liveToggle();
  const queue = await new SessionJournal(store, dshCodec, toggle.options).open(id);
  line.hooks.push(async () => {
    throw unavailable();
  });
  const current = queue.append([asRecord(userText(0))], 0);
  await assert.rejects(
    current,
    (error: SessionStoreError) => error.kind === 'unavailable',
  );
  // The switch goes off, then on again while the batch is retained: the
  // re-drive posts the eligibility of the batch it accepted, not the live one.
  toggle.set(false);
  toggle.set(true);
  await queue.flush();
  assert.deepEqual(
    line.calls.map((call) => call.messages.map((message) => message.skip_extract)),
    [[false], [false]],
    'the retry sends the original extractable flag',
  );
  assert.deepEqual(rowFlags(line), [false]);
  await queue.close();
});

// ---------------------------------------------------- idle batching window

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

test('a binding restored after a refused row never reopens it', async (t) => {
  const store = memoryStore({ header });
  const ctx = new Context();
  t.onTestFinished(() => ctx.fiber.dispose());
  const session = { id };
  // The writer is created while the binding matches (owner); the binding then
  // points elsewhere at the refused row's reception, returns to the owner
  // before the flush, and the master switch dips off in the same flight.
  let actor: string | null = 'owner';
  let enabled = true;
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
      extractEnabled: () => enabled,
      identity: identities,
      appendDebounceMs: 0,
    }),
  );
  const mounted = ctx as unknown as TestContext;
  const handle = await mounted.sessionPersistence.create(header);
  // Reception while the binding points at a different actor: the row's
  // eligibility ceiling latches to "not extractable" there.
  actor = 'different';
  mounted.emit('session/event', session, liveUser(0));
  // The binding and the master switch both return to permissive before the
  // flush: neither can retroactively release the refused row.
  actor = 'owner';
  mounted.emit('session/event', session, liveUser(1));
  // And an append accepted while the switch is off stays skipped even after
  // the switch comes back on in the same flight.
  enabled = false;
  mounted.emit('session/event', session, liveUser(2));
  enabled = true;
  await handle.flush();
  assert.deepEqual(
    rowFlags(store.line(id)),
    [true, false, true],
    'a refused row and an off-switch row stay skipped; only the healthy row extracts',
  );
  await handle.close();
});

test('a recalled block survives live DSH validation and replay without becoming user input', async (t) => {
  const store = memoryStore({ header });
  const ctx = await mount(t, store, { extractEnabled: true });
  const handle = await ctx.sessionPersistence.create(header);
  const prefix = '[AgentArts memory]\n';
  const recalled = createRecallMessage(
    prefix + '- a remembered fact',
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
        prefix.length,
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
  await assert.rejects(writer.append([record(0)!]), { code: 'SESSION_MESSAGE_POSITION_CONFLICT' });
  await assert.rejects(writer.close(), { code: 'SESSION_MESSAGE_POSITION_CONFLICT' });
});
