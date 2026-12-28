import { test } from 'vitest';
import assert from 'node:assert/strict';

import {
  Config,
  extractOptions,
  name as pluginName,
} from '../../../../packages/dsh-agentarts-memory/src/index.js';
import {
  EXTRACT_EVENT_TYPES,
  SessionJournal,
  type MemoryStore,
} from '../../../../packages/dsh-agentarts-memory/src/persistence/journal.js';
import {
  dshCodec,
  type DshEvent,
} from '../../../../packages/dsh-agentarts-memory/src/persistence/message-codec.js';

// Guards for the extraction toggle and the extract.types whitelist: the config
// defaults, the overriding environment variables with their accepted and
// rejected values, per-type selection, and the per-instance isolation. Ported
// from the reviewed session-persistence plugin suite.

const ENV = 'DSH_AGENTARTS_MEMORY_EXTRACT_ENABLED';
const ENV_TYPES = 'DSH_AGENTARTS_MEMORY_EXTRACT_TYPES';

function memoryStore() {
  const rows: Array<Record<string, unknown>> = [];
  const store = {
    rows,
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
            header: { id: sessionId, createdAt: 1000 },
            initial_event_count: 0,
          },
        },
      };
    },
    async listMessages(
      _sessionId: string,
      { offset = 0, limit = 100 }: { offset?: number; limit?: number } = {},
    ) {
      return { total: rows.length, offset, items: rows.slice(offset, offset + limit) };
    },
    async appendMessages(
      _sessionId: string,
      body: { prev_seq: number; messages: Array<Record<string, unknown>> },
    ) {
      const appended = body.messages.map((message, at) => ({
        ...message,
        seq: body.prev_seq + at + 1,
      }));
      rows.push(...appended);
      return { count: appended.length, messages: appended };
    },
  };
  return store;
}

const userText = (seq: number): DshEvent['payload'] =>
  ({
    type: 'user/message',
    seq,
    time: 1000 + seq,
    surfaceOp: 'append',
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] },
  }) as DshEvent['payload'];
const toolCall = (seq: number): DshEvent['payload'] =>
  ({
    type: 'tool/call',
    seq,
    time: 1000 + seq,
    data: { callId: `c${seq}`, name: 'run', arguments: '{}' },
  }) as DshEvent['payload'];
const asRecord = (
  payload: DshEvent['payload'],
): { type: string; payload: DshEvent['payload'] } => ({
  type: payload.type,
  payload,
});

test('extraction defaults to on and an explicit false disables it', () => {
  assert.deepEqual(extractOptions(undefined, {}), {
    extractEnabled: true,
    extractTypes: ['user/message', 'assistant/message'],
  });
  assert.equal(extractOptions(Config({}).extract, {}).extractEnabled, true);
  assert.equal(
    extractOptions(Config({ extract: { enabled: false } }).extract, {}).extractEnabled,
    false,
  );
  assert.equal(extractOptions({ enabled: false }, {}).extractEnabled, false);
});

test('a non-blank environment value overrides the config', () => {
  const config = { enabled: false };
  for (const [value, expected] of [
    ['true', true],
    ['TRUE', true],
    ['1', true],
    [' true ', true],
    ['false', false],
    ['0', false],
    [' FALSE ', false],
  ] as const) {
    assert.equal(
      extractOptions(config, { [ENV]: value }).extractEnabled,
      expected,
      `env ${JSON.stringify(value)}`,
    );
  }
  assert.equal(
    extractOptions({ enabled: true }, { [ENV]: '0' }).extractEnabled,
    false,
    'the environment also overrides an enabled config',
  );
});

test('unknown environment values fail initialization and a blank value defers to the config', () => {
  for (const value of ['yes', '2', 'on', 'enabled ', '0ff']) {
    assert.throws(
      () => extractOptions({ enabled: true }, { [ENV]: value }),
      new RegExp(`${ENV} must be true, false, 1 or 0`),
      `env ${JSON.stringify(value)}`,
    );
  }
  assert.equal(
    extractOptions({ enabled: true }, { [ENV]: '   ' }).extractEnabled,
    true,
    'a blank environment value falls back to the config',
  );
});

test('extract.types defaults to dialogue and an explicit [] skips everything', () => {
  const journal = new SessionJournal(
    memoryStore() as unknown as MemoryStore,
    dshCodec,
    extractOptions({ enabled: true }),
  );
  assert.deepEqual(journal.extractTypes(), ['user/message', 'assistant/message']);
  const none = new SessionJournal(
    memoryStore() as unknown as MemoryStore,
    dshCodec,
    extractOptions({ enabled: true, types: [] }),
  );
  assert.deepEqual(none.extractTypes(), [], 'an explicit empty list selects nothing');
  for (const type of EXTRACT_EVENT_TYPES) {
    assert.equal(none.extractFor(type), false, `no type extracts (${type})`);
  }
});

test('unknown types and malformed config fail initialization', () => {
  for (const types of ['tool/patch', ['user/message', 'nope'], 'user/message', [42]]) {
    assert.throws(
      () => extractOptions({ enabled: true, types: types as never }),
      /extract\.types must be a subset/,
      `config ${JSON.stringify(types)}`,
    );
  }
});

test('the types environment variable overrides the config, trimming and dedupe included', () => {
  const only = extractOptions(
    { enabled: true, types: [] },
    { [ENV_TYPES]: ' tool/call , tool/call , user/message ' },
  );
  assert.deepEqual(
    only.extractTypes,
    ['tool/call', 'user/message'],
    'the environment wins over an explicit [] and is trimmed and deduped',
  );
  for (const value of ['tool/patch', 'user/message,', 'tool/call,,user/message']) {
    assert.throws(
      () => extractOptions({ enabled: true }, { [ENV_TYPES]: value }),
      new RegExp(ENV_TYPES),
      `env ${JSON.stringify(value)}`,
    );
  }
  assert.deepEqual(
    extractOptions({ enabled: true, types: [] }, { [ENV_TYPES]: '   ' }).extractTypes,
    [],
    'a blank environment value defers to the config',
  );
});

test('the plugin is named dsh-agentarts-memory and extraction rides the persistence stream', () => {
  // The rename is part of the merge contract: one plugin, one stream.
  assert.equal(pluginName, 'dsh-agentarts-memory');
});

test('single selection flags mixed batches per type', async () => {
  const store = memoryStore();
  const journal = new SessionJournal(store as unknown as MemoryStore, dshCodec, {
    extractEnabled: true,
    extractTypes: ['assistant/message'],
    appendDebounceMs: 0,
  });
  const queue = await journal.open('shared');
  const assistant = {
    type: 'assistant/message',
    seq: 1,
    time: 1001,
    surfaceOp: 'append',
    data: {
      message: {
        id: 'a1',
        role: 'assistant',
        source: { kind: 'model', provider: 'p', model: 'm' },
        content: [{ type: 'text', text: '回答' }],
      },
    },
  } as DshEvent['payload'];
  await queue.append([asRecord(userText(0)), asRecord(assistant), asRecord(toolCall(2))], 0);
  const rows = store.rows as Array<{ skip_extract: boolean; meta: string }>;
  assert.deepEqual(
    rows.map((row) => row.skip_extract),
    [true, false, true],
    'the selected type extracts inside a mixed batch; others stay skipped',
  );
  assert.equal(
    JSON.parse(rows[2]!.meta).harness.extract,
    undefined,
    'unselected tool events carry no extraction copy',
  );
  await queue.close();
});

test('seeds and fork copies always stay skipped even with extraction on', async () => {
  const store = memoryStore();
  const journal = new SessionJournal(store as unknown as MemoryStore, dshCodec, {
    extractEnabled: true,
    appendDebounceMs: 0,
  });
  const queue = await journal.create(
    'seeded',
    'dsh/v1',
    { id: 'seeded', createdAt: 1000 },
    {
      records: [asRecord(userText(0)), asRecord(toolCall(1))],
      inherited_event_count: 0,
    },
  );
  const rows = store.rows as Array<{ skip_extract: boolean }>;
  assert.deepEqual(
    rows.map((row) => row.skip_extract),
    [true, true],
    'seed history is a copy, not a fresh report: it never extracts',
  );
  await queue.close();
});

test('a differently configured instance reads history written under another whitelist', async () => {
  const store = memoryStore();
  const writer = await new SessionJournal(store as unknown as MemoryStore, dshCodec, {
    extractEnabled: true,
    extractTypes: ['tool/call'],
    appendDebounceMs: 0,
  }).open('shared');
  await writer.append([asRecord(toolCall(0)), asRecord(userText(1))], 0);
  await writer.close();
  // A narrower whitelist does not recompute past flags.
  const reader = new SessionJournal(store as unknown as MemoryStore, dshCodec, {
    extractEnabled: true,
    extractTypes: ['assistant/message'],
  });
  const events = await reader.records('shared', 0);
  assert.deepEqual(
    events.map((item) => [item.seq, item.payload.type]),
    [
      [0, 'tool/call'],
      [1, 'user/message'],
    ],
  );
  assert.equal(events[0]!.payload.data.arguments, '{}', 'replay stays lossless');
});

test('two instances over one store keep their toggles independent', async () => {
  const store = memoryStore();
  const on = await new SessionJournal(store as unknown as MemoryStore, dshCodec, {
    extractEnabled: true,
    extractTypes: ['tool/call'],
    appendDebounceMs: 0,
  }).open('shared');
  await on.append([asRecord(toolCall(0)), asRecord(userText(1))], 0);
  const off = await new SessionJournal(store as unknown as MemoryStore, dshCodec, {
    appendDebounceMs: 0,
  }).open('shared');
  await off.append([asRecord({ ...userText(2), seq: 2 })], 2);
  await Promise.all([on.close(), off.close()]);
  assert.deepEqual(
    (store.rows as Array<{ skip_extract: boolean }>).map((row) => row.skip_extract),
    [false, true, true],
    'the same events are flagged differently per instance',
  );
});

test('the receipt must reproduce the request flags exactly, and a flipped flag fails', async () => {
  const store = memoryStore();
  const journal = new SessionJournal(store as unknown as MemoryStore, dshCodec, {
    extractEnabled: true,
    extractTypes: ['user/message'],
    appendDebounceMs: 0,
  });
  const queue = await journal.open('shared');
  await queue.append([asRecord(userText(0)), asRecord(toolCall(1))], 0);
  await queue.close();
  const rows = store.rows as Array<Record<string, unknown> & { skip_extract: boolean }>;
  assert.deepEqual(
    rows.map((row) => row.skip_extract),
    [false, true],
  );
  // A receipt that flips one flag is refused.
  const flipped = rows.map((row) => ({ ...row, skip_extract: !row.skip_extract }));
  assert.throws(
    () => journal.readReceipt({ count: 2, messages: flipped as never }, 0, 2, [false, true]),
    /did not preserve skip_extract/,
  );
  // Historical reads (no expected) accept both booleans but still validate
  // that a false row qualifies.
  const events = journal.readReceipt({ count: 2, messages: rows as never }, 0, 2);
  assert.equal(events.events.length, 2);
});
