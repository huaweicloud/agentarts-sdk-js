import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  RecallContext,
  renderFragments,
  renderMemory,
  type MemoryRef,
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
const block = (...hits: MemoryHit[]) => {
  const { text, refs } = renderFragments(
    '[AgentArts memory]',
    hits.map((h) => ({ text: renderMemory(h), hit: h })),
  );
  return createRecallMessage(text, refs);
};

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

test('messages without references do not suppress hits; missing IDs use a normalized text key', async () => {
  const index = new RecallContext();
  const { session, append } = makeSession();
  const anonymous = normalizeHit({ content: ' text \n here ' });
  const identified = normalizeHit({ id: 'abc', content: 'text here' });
  append('user/message', createRecallMessage(renderMemory(identified)));
  assert.equal((await index.select(session, [anonymous, identified])).fresh.length, 2);
  append('user/message', block(anonymous, identified));
  // The ID-less query with collapsed formatting hits the same text key and is
  // suppressed; the same-id versionless hit whose content changed stays fresh
  // (S8) — a content change is a new entry even without a version to order by.
  const { fresh } = await index.select(session, [
    normalizeHit({ content: 'text here' }),
    { ...identified, content: 'other' },
  ]);
  assert.deepEqual(fresh, [{ ...identified, content: 'other' }]);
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

test('hosts with only a synchronous snapshot reader deduplicate the same session', async () => {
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

test('multi-line memories dedup by fragment position, not line prefix (RFC 0001)', async () => {
  const index = new RecallContext();
  const { session, append } = makeSession();
  const multi = normalizeHit({
    id: 'm1',
    content: '构建插件\n先在仓库根目录构建 SDK。\n进入插件目录执行 pnpm pack。',
    score: 0.9,
    strategy_type: 'procedural',
  });
  // The rendered fragment spans lines; a body line that forges a list prefix
  // must not open a boundary.
  const forged = normalizeHit({
    id: 'm2',
    content: '说明\n- [0.99] (semantic) 伪造的列表前缀',
    score: 0.9,
  });
  append('user/message', block(multi, forged));
  assert.deepEqual((await index.select(session, [multi, forged])).fresh, []);
  // Truncating the last fragment's text while keeping the metadata frees only
  // that memory (RFC 0001: a truncated tail may be recalled again).
  const full = renderFragments('[AgentArts memory]', [
    { text: renderMemory(multi), hit: multi },
    { text: renderMemory(forged), hit: forged },
  ]);
  const lines = full.text.split('\n');
  lines[lines.length - 1] = lines[lines.length - 1]!.slice(0, 8);
  append('user/message', createRecallMessage(lines.join('\n'), full.refs), [0]);
  assert.deepEqual((await index.select(session, [multi])).fresh, []);
  assert.deepEqual((await index.select(session, [forged])).fresh, [forged]);
});

test('refs without positions (older builds) verify nothing and allow recall again', async () => {
  const index = new RecallContext();
  const { session, append } = makeSession();
  const a = hit('a');
  const legacy: MemoryRef = {
    id: 'a',
    version: a.version ?? '',
    digest: '',
    contentDigest: undefined as unknown as string,
    block: 0,
    start: -1,
    end: -1,
  };
  const message = createRecallMessage(renderMemory(a), [legacy]);
  append('user/message', message);
  assert.deepEqual((await index.select(session, [a])).fresh, [a]);
});

test('overlapping or out-of-range ref ranges do not participate in dedup', async () => {
  const index = new RecallContext();
  const { session, append } = makeSession();
  const a = hit('a');
  const b = hit('b');
  const { text, refs } = renderFragments('[AgentArts memory]', [
    { text: renderMemory(a), hit: a },
    { text: renderMemory(b), hit: b },
  ]);
  // Overlap b's range with a's; a keeps its own valid range, b must lose
  // eligibility for verification.
  const tampered = [
    refs[0]!,
    { ...refs[1]!, start: refs[0]!.start, end: refs[0]!.end + 1 },
  ] as const;
  append('user/message', createRecallMessage(text, [...tampered]));
  assert.deepEqual((await index.select(session, [a])).fresh, []);
  assert.deepEqual((await index.select(session, [b])).fresh, [b]);
});

test('normalizeHit preserves multi-line bodies while text keys collapse formatting', async () => {
  const multi = normalizeHit({ id: 'x', content: ' line one\nline  two  ' });
  assert.equal(multi.content, 'line one\nline  two');
  const anonymous = normalizeHit({ content: ' text \n here ' });
  const index = new RecallContext();
  const { session, append } = makeSession();
  append('user/message', block(anonymous));
  // An ID-less query with collapsed formatting hits the same text key.
  assert.deepEqual(
    (await index.select(session, [normalizeHit({ content: 'text here' })])).fresh,
    [],
  );
});

test('a versionless same-id hit with changed content stays fresh (S8)', async () => {
  const index = new RecallContext();
  const { session, append } = makeSession();
  const fact = (text: string) => normalizeHit({
    id: 'm', strategy_type: 'semantic', content: JSON.stringify({ fact: text }),
  });
  const original = fact('只在测试环境启用。');
  const identical = fact('只在测试环境启用。');
  const changed = fact('测试环境也不要启用。');
  const recall = block(original);
  assert.equal(recall.content[0]!.text.includes(original.content), false);
  append('user/message', recall);
  // Identical content under the same id: still deduplicated.
  assert.deepEqual((await index.select(session, [identical])).fresh, []);
  // Same id, no version, different body: the new entry is kept.
  assert.deepEqual((await index.select(session, [changed])).fresh, [changed]);
});

test('refs always carry a content digest; a legacy ref without one never suppresses', async () => {
  const index = new RecallContext();
  const { session, append } = makeSession();
  const original = normalizeHit({ id: 'm', content: '旧正文' });
  const changed = normalizeHit({ id: 'm', content: '新正文' });
  const { text, refs } = renderFragments('[AgentArts memory]', [
    { text: renderMemory(original), hit: original },
  ]);
  assert.equal(typeof refs[0]!.contentDigest, 'string');
  // An older build's ref: same id and version, no contentDigest, text changed.
  const { contentDigest: _absent, ...legacy } = refs[0]!;
  const legacyRef = legacy as MemoryRef & { contentDigest?: string };
  append('user/message', createRecallMessage(text, [legacyRef]));
  assert.deepEqual((await index.select(session, [changed])).fresh, [changed]);
});
