import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  RecallContext,
  renderMemory,
} from '../../../../packages/dsh-agentarts-memory/src/memory/context.js';
import { createRecallMessage } from '../../../../packages/dsh-agentarts-memory/src/memory/recall.js';
import {
  normalizeHit,
  normalizeSearchResponse,
  type MemoryHit,
} from '../../../../packages/dsh-agentarts-memory/src/memory/search-shape.js';
import { makeSession } from './session.js';

const hit = (id: string, version = 1) =>
  normalizeHit({
    id,
    content: 'shared text',
    score: 0.8,
    updated_at: `2026-12-26T00:00:00.00000${version}Z`,
  });
const block = (...hits: MemoryHit[]) =>
  createRecallMessage(['[AgentArts memory]', ...hits.map(renderMemory)].join('\n'), hits);

test('records normalize UTC offsets and preserve microseconds, including flat and camel-case wire shapes', () => {
  const [a, b, c] = normalizeSearchResponse({
    records: [
      { record: { content: 'x', updated_at: '2026-12-26T08:00:00.000001+08:00' } },
      { content: 'y', updatedAt: 'invalid', createdAt: '2026-12-26T00:00:00.000001Z' },
      { content: 'z', created_at: '2026-12-26T00:00:00.000002Z' },
    ],
  });
  assert.equal(a.version, b.version);
  assert.equal(a.version, hit('a').version);
  assert.ok(c.version! > a.version!);
});

test('coalesce by ID, newest version then highest score, without mutating cached hits', async () => {
  const index = new RecallContext();
  const { session, append } = makeSession();
  const a = hit('a'),
    newer = hit('a', 2),
    best = { ...newer, score: 0.83 },
    b = hit('b');
  const hits = [{ ...a, score: 0.99 }, b, best, newer];
  assert.deepEqual(await index.select(session, hits), { total: 2, fresh: [best, b] });
  append('user/message', block(best));
  assert.deepEqual((await index.select(session, hits)).fresh, [b]);
  assert.deepEqual((await index.select(session, [a])).fresh, []);
  assert.equal(hits.length, 4);
});

test('legacy messages do not suppress hits; missing IDs use a distinct normalized text key', async () => {
  const index = new RecallContext();
  const { session, append } = makeSession();
  const anonymous = normalizeHit({ content: ' text \n here ' });
  const identified = normalizeHit({ id: 'abc', content: 'text here' });
  append('user/message', createRecallMessage(renderMemory(identified)));
  assert.equal((await index.select(session, [anonymous, identified])).fresh.length, 2);
  append('user/message', block(anonymous, identified));
  assert.deepEqual(
    (
      await index.select(session, [
        normalizeHit({ content: 'text here' }),
        { ...identified, content: 'other' },
      ])
    ).fresh,
    [],
  );
});

test('single replacements revoke only affected versions; compaction and fork use the surviving surface', async () => {
  const index = new RecallContext();
  const parent = makeSession(),
    child = makeSession();
  const a = hit('a'),
    b = hit('b'),
    newer = hit('a', 2);
  for (const state of [parent, child]) {
    state.append('user/message', block(a));
    state.append('user/message', block(b));
  }
  parent.append('user/message', block(newer));
  assert.deepEqual((await index.select(parent.session, [newer, b])).fresh, []);
  assert.deepEqual((await index.select(child.session, [newer, b])).fresh, [newer]);
  parent.append('user/message', createRecallMessage('pruned'), [2]);
  assert.deepEqual((await index.select(parent.session, [a, b])).fresh, []);
  assert.deepEqual((await index.select(parent.session, [newer, b])).fresh, [newer]);
  assert.deepEqual(parent.readEvents.mock.calls, [
    [0, 3],
    [3, 4],
  ]);
  parent.append('user/message', createRecallMessage('summary'), [0, 1]);
  assert.deepEqual((await index.select(parent.session, [a, b])).fresh, [a, b]);
  assert.deepEqual((await index.select(child.session, [a, b])).fresh, []);
  assert.deepEqual((await new RecallContext().select(parent.session, [a, b])).fresh, [a, b]);
});

test('a content projection invalidates prior references even without a positional replacement', async () => {
  const { session, append, surface } = makeSession();
  const index = new RecallContext(),
    a = hit('a');
  append('user/message', block(a));
  assert.deepEqual((await index.select(session, [a])).fresh, []);
  append('user/message', createRecallMessage('other'));
  surface.contentGeneration++;
  session.deriveEventMessage = () => null;
  assert.deepEqual((await index.select(session, [a])).fresh, [a]);
});

test('concurrent readers share a bounded scan and see messages committed during the read', async () => {
  const { session, append, readEvents } = makeSession();
  const index = new RecallContext(),
    a = hit('a'),
    b = hit('b');
  append('user/message', block(a));
  const pending = Promise.all([index.select(session, [a, b]), index.select(session, [a, b])]);
  append('user/message', block(b));
  for (const result of await pending) assert.deepEqual(result.fresh, []);
  assert.deepEqual(readEvents.mock.calls, [
    [0, 1],
    [1, 2],
  ]);
  await index.select(session, [a, b]);
  assert.equal(readEvents.mock.calls.length, 2);
});

test('a failed read retries from current surface without retaining partial state', async () => {
  const { session, append, readEvents } = makeSession();
  const index = new RecallContext(),
    a = hit('a');
  append('user/message', block(a));
  readEvents.mockRejectedValueOnce(new Error('read failed'));
  await assert.rejects(index.select(session, [a]), /read failed/);
  assert.deepEqual((await index.select(session, [a])).fresh, []);
});

test('long histories read bounded ranges, skip compacted gaps and use only the tail on append', async () => {
  const { session, events, append, readEvents, surface } = makeSession();
  const index = new RecallContext(),
    a = hit('a'),
    b = hit('b');
  append('user/message', block(a));
  const filler = createRecallMessage('other');
  for (let i = 0; i < 10000; i++) append('user/message', filler);
  append('user/message', block(b));
  surface.nodes.splice(1, 8000);
  assert.deepEqual((await index.select(session, [a, b])).fresh, []);
  assert.deepEqual(readEvents.mock.calls, [
    [0, 1],
    [8001, 9025],
    [9025, 10002],
  ]);
  append('user/message', filler);
  await index.select(session, [a]);
  assert.deepEqual(readEvents.mock.calls.at(-1), [events.length - 1, events.length]);
});

test('older hosts with only a synchronous snapshot reader deduplicate the same session', async () => {
  const { session, append, events } = makeSession();
  const index = new RecallContext();
  const a = hit('a');
  append('user/message', block(a));
  Object.assign(session, {
    readEvents: undefined,
    snapshotEvents: (start: number, end: number) => events.slice(start, end),
  });
  assert.deepEqual((await index.select(session, [a])).fresh, []);
});

test('tool errors, log-only records and uncommitted hits never suppress a later response', async () => {
  const { session, append, events, readEvents } = makeSession();
  const index = new RecallContext();
  const a = hit('a');
  const message = block(a);
  const meta = { agentartsMemory: { memories: message.source.memories } };
  assert.deepEqual((await index.select(session, [a])).fresh, [a]);
  events.push({
    type: 'tool/ptc-dispatch',
    seq: 0,
    time: 1000,
    data: { meta, content: message.content },
  } as unknown as (typeof events)[number]);
  append('tool/result', {
    turn: 1,
    step: 1,
    meta,
    message: {
      id: 'failed',
      role: 'tool',
      source: { kind: 'tool', callId: 'c' },
      toolCallId: 'c',
      content: message.content,
      isError: true,
    },
  });
  assert.deepEqual((await index.select(session, [a])).fresh, [a]);
  assert.equal(readEvents.mock.calls.length, 1);
  assert.deepEqual((await new RecallContext().select(session, [a])).fresh, [a]);
});
