import { test } from 'vitest';
import assert from 'node:assert/strict';
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';

import { SessionJournal } from '../../../../packages/dsh-agentarts-memory/src/persistence/journal.js';
import {
  dshCodec,
  type DshEvent,
} from '../../../../packages/dsh-agentarts-memory/src/persistence/message-codec.js';
import { AgentArtsMemoryClient } from '../../../../packages/dsh-agentarts-memory/src/shared/agentarts-memory-client.js';

// Reconcile-path guards over the real HTTP client (undici MockAgent): a lost
// batch receipt followed by a conflict is verified with one serialized range
// read that must reproduce the request's per-row skip_extract booleans.
// Ported from the reviewed session-persistence plugin suite.

const json = { headers: { 'content-type': 'application/json', 'retry-after': '0' } };
const messagesPath = '/v1/core/spaces/space/sessions/session/messages';

const record = (seq: number): DshEvent =>
  ({
    type: 'turn/start',
    payload: { seq, type: 'turn/start', time: 1000, data: { turn: seq } },
  }) as DshEvent;

// A dialogue record whose encoded row is eligible for extraction.
const dialogueRecord = (seq: number): DshEvent =>
  ({
    type: 'user/message',
    payload: {
      type: 'user/message',
      seq,
      time: 1000,
      surfaceOp: 'append',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] },
    },
  }) as DshEvent;
const toolCallRecord = (seq: number): DshEvent =>
  ({
    type: 'tool/call',
    payload: {
      type: 'tool/call',
      seq,
      time: 1000,
      data: { callId: 'c1', name: 'run', arguments: '{"x":1}' },
    },
  }) as DshEvent;

async function withPool(
  t: { onTestFinished(fn: () => unknown): void },
  run: (
    pool: ReturnType<MockAgent['get']>,
    journal: SessionJournal,
    agent: MockAgent,
  ) => Promise<void>,
) {
  const previous = getGlobalDispatcher();
  const agent = new MockAgent();
  agent.disableNetConnect();
  setGlobalDispatcher(agent);
  t.onTestFinished(async () => {
    setGlobalDispatcher(previous);
    await agent.close();
  });
  const pool = agent.get('https://memory.example.test');
  const client = new AgentArtsMemoryClient(new URL('https://memory.example.test'), 'space', {
    getCredentials: async () => ({ authType: 'API_KEY', apiKey: 'fixture' }),
  });
  return run(pool, new SessionJournal(client, dshCodec), agent);
}

test('a lost batch receipt followed by conflict is reconciled before the next POST', async (t) => {
  await withPool(t, async (pool, journal, agent) => {
    const rows = [0, 1, 2].map((seq) => ({
      ...dshCodec.encodeMessage(record(seq)!, seq),
      seq: seq + 1,
    }));
    const bodies: Array<{ prev_seq: number }> = [];
    const post = (status: number, data: unknown) =>
      pool.intercept({ path: messagesPath, method: 'POST' }).reply(
        status,
        ({ body }: { body: string }) => {
          bodies.push(JSON.parse(body));
          return data;
        },
        json,
      );
    post(503, { error_msg: 'receipt unavailable' });
    post(409, { error_msg: 'position already committed' });
    pool
      .intercept({ path: messagesPath + '?sort_by=seq&order=asc&offset=0&limit=2' })
      .reply(200, { offset: 0, total: 2, items: rows.slice(0, 2) }, json);
    post(200, { count: 1, messages: rows.slice(2) });
    const first = await journal.appendMessages('session', [record(0)!, record(1)!], 0, 'first');
    assert.deepEqual(
      first.events.map((entry) => entry.payload),
      [record(0)!.payload, record(1)!.payload],
    );
    await journal.appendMessages('session', [record(2)!], 2, 'second');
    assert.deepEqual(
      bodies.map((body) => body.prev_seq),
      [0, 0, 2],
    );
    agent.assertNoPendingInterceptors();
  });
});

test('a range lookup verifies the original per-row skip_extract booleans', async (t) => {
  await withPool(t, async (pool, journal, agent) => {
    const encoded = [
      dshCodec.encodeMessage(dialogueRecord(0)!, 0),
      dshCodec.encodeMessage(dialogueRecord(1)!, 1, true),
      dshCodec.encodeMessage(toolCallRecord(2)!, 2, true),
    ];
    const stored = encoded.map((message, at) => ({ ...message, seq: at + 1 }));
    assert.equal(stored[0]!.skip_extract, true);
    assert.equal(stored[1]!.skip_extract, false, 'the fixture carries an extractable dialogue row');
    assert.equal(stored[2]!.skip_extract, false, 'and an extractable tool row with its copy');
    pool
      .intercept({ path: messagesPath, method: 'POST' })
      .reply(503, { error_msg: 'receipt unavailable' }, json);
    pool
      .intercept({ path: messagesPath, method: 'POST' })
      .reply(409, { error_msg: 'position already committed' }, json);
    pool
      .intercept({ path: messagesPath + '?sort_by=seq&order=asc&offset=0&limit=3' })
      .reply(200, { offset: 0, total: 3, items: stored }, json);
    const receipt = await journal.appendMessages(
      'session',
      [dialogueRecord(0)!, dialogueRecord(1)!, toolCallRecord(2)!],
      0,
      'first',
      encoded,
    );
    assert.deepEqual(
      receipt.events.map((entry) => entry.payload.seq),
      [0, 1, 2],
    );
    assert.equal(
      (receipt.events[2]!.payload.data as { name?: string }).name,
      'run',
      'the tool event restores losslessly',
    );
    agent.assertNoPendingInterceptors();
  });
});

test('a receipt or stored row that flips skip_extract cannot confirm its batch', async (t) => {
  await withPool(t, async (pool, journal, agent) => {
    const encoded = [dshCodec.encodeMessage(dialogueRecord(0)!, 0, true)];
    const flipped = [{ ...encoded[0]!, seq: 1, skip_extract: true }];
    // The POST "succeeds" but its receipt reports the flag flipped, and the
    // reconciliation lookup finds the same flipped row: neither can confirm.
    pool
      .intercept({ path: messagesPath, method: 'POST' })
      .reply(200, { count: 1, messages: flipped }, json);
    pool
      .intercept({ path: messagesPath + '?sort_by=seq&order=asc&offset=0&limit=1' })
      .reply(200, { offset: 0, total: 1, items: flipped }, json);
    await assert.rejects(
      journal.appendMessages('session', [dialogueRecord(0)!], 0, 'flip', encoded),
      /skip_extract/,
      'neither the POST receipt nor the lookup accepts the flipped flag',
    );
    agent.assertNoPendingInterceptors();
  });
});
