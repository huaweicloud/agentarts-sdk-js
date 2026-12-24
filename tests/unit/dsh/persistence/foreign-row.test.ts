import { test } from 'vitest';
import assert from 'node:assert/strict';

import {
  dshCodec,
  type DshEvent,
} from '../../../../packages/dsh-agentarts-memory/src/persistence/message-codec.js';
import {
  SessionJournal,
  type MemoryStore,
} from '../../../../packages/dsh-agentarts-memory/src/persistence/journal.js';

// A Message row that another writer appended to the same cloud Session must be
// reported as a foreign row. The memory features push plain dialogue rows — no
// harness metadata, no skip_extract — and the runtime codec cannot decode them.

// What the session persistence layer writes.
const runtimeRow = {
  ...dshCodec.encodeMessage(
    {
      type: 'user/message',
      payload: {
        type: 'user/message',
        seq: 0,
        time: 2000,
        surfaceOp: 'append',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] },
      },
    } as DshEvent,
    0,
  ),
  seq: 1,
};

// What the memory features write into the same Space.
const memoryRow = {
  role: 'user',
  parts: [{ type: 'text', text: '你好' }],
  seq: 1,
};

const header = { id: 'fixture-session', createdAt: 1000 };

test('the codec refuses a row that carries no harness metadata', () => {
  assert.throws(() => dshCodec.decodeMessage(memoryRow as never), {
    message: /another writer/,
  });
});

test('a row of another codec is a foreign row too', () => {
  const foreign = { ...runtimeRow, meta: JSON.stringify({ harness: { codec: 'other/v1' } }) };
  assert.throws(() => dshCodec.decodeMessage(foreign as never), { message: /another writer/ });
});

test('the journal reports a foreign row instead of a lost skip_extract flag', async () => {
  const store = {
    async getSession() {
      return {
        id: 'fixture-session',
        meta: {
          harness: { format: 'dsh/v1', storage: 'messages/v1', header, initial_event_count: 0 },
        },
      };
    },
    async listMessages() {
      return { total: 1, offset: 0, items: [memoryRow] };
    },
  };
  const journal = new SessionJournal(store as unknown as MemoryStore, dshCodec);
  await assert.rejects(journal.records('fixture-session', 0, 1), { message: /another writer/ });
});

test('the journal still reads its own rows', async () => {
  const store = {
    async getSession() {
      return {
        id: 'fixture-session',
        meta: {
          harness: { format: 'dsh/v1', storage: 'messages/v1', header, initial_event_count: 0 },
        },
      };
    },
    async listMessages() {
      return { total: 1, offset: 0, items: [runtimeRow] };
    },
  };
  const journal = new SessionJournal(store as unknown as MemoryStore, dshCodec);
  const rows = await journal.records('fixture-session', 0, 1);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].type, 'user/message');
});
