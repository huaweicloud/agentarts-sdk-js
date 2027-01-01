/**
 * The disk/wire-compatible reference presentation metadata (RFC 0001 refs):
 * the hit's canonical record times as epoch ms, and each ref's pointer to
 * where the memory body sits inside its rendered fragment. Narrowly scoped —
 * only the shapes here, nothing about rendering policy or callers.
 */

import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  RecallContext,
  memoryRef,
  offsetRefs,
  renderFragments,
  renderMemory,
  type MemoryRef,
} from '../../../../packages/dsh-agentarts-memory/src/memory/context.js';
import { createRecallMessage } from '../../../../packages/dsh-agentarts-memory/src/memory/recall.js';
import { normalizeHit } from '../../../../packages/dsh-agentarts-memory/src/memory/search-shape.js';
import { makeSession } from './session.js';

/** Epoch ms of a UTC instant, for asserting the truncated-millisecond fields. */
const epoch = (iso: string) => Date.parse(iso);

test('normalized hits carry epoch-ms record times from both wire spellings', () => {
  const both = normalizeHit({
    id: 'r1',
    content: '正文',
    score: 0.9,
    strategy_type: 'semantic',
    // The offset canonicalizes to UTC; the epoch must follow the canonical
    // value, not the raw local-time wire string.
    updated_at: '2026-12-26T08:00:00.000001+08:00',
    created_at: '2026-12-25T16:00:00.000002Z',
  });
  assert.equal(both.version, '2026-12-26T00:00:00.000001000Z');
  assert.equal(both.updatedAt, epoch('2026-12-26T00:00:00Z'));
  assert.equal(both.createdAt, epoch('2026-12-25T16:00:00Z'));

  // camelCase wire spelling reads identically.
  const camel = normalizeHit({
    id: 'r2',
    content: '正文',
    updatedAt: '2026-12-26T00:00:00.000003Z',
    createdAt: '2026-12-25T00:00:00.000004Z',
  });
  assert.equal(camel.updatedAt, epoch('2026-12-26T00:00:00Z'));
  assert.equal(camel.createdAt, epoch('2026-12-25T00:00:00Z'));

  // Sub-millisecond digits order the canonical version but never move the
  // epoch: .000999 stays within the same millisecond.
  const subms = normalizeHit({
    id: 'r3',
    content: '正文',
    updated_at: '2026-12-26T00:00:00.000999Z',
  });
  assert.equal(subms.version, '2026-12-26T00:00:00.000999000Z');
  assert.equal(subms.updatedAt, epoch('2026-12-26T00:00:00Z'));
});

test('the version keeps its updated-over-created choice; epochs report their own field', () => {
  // Only a creation time: the version falls back to it, and the update epoch
  // is absent rather than mislabelled with the creation value.
  const createdOnly = normalizeHit({
    id: 'c1',
    content: '正文',
    created_at: '2026-12-26T00:00:00.000001Z',
  });
  assert.equal(createdOnly.version, '2026-12-26T00:00:00.000001000Z');
  assert.equal(createdOnly.createdAt, epoch('2026-12-26T00:00:00Z'));
  assert.equal('updatedAt' in createdOnly, false);

  // An invalid update time loses to a valid creation time, exactly as before.
  const invalidUpdated = normalizeHit({
    id: 'c2',
    content: '正文',
    updated_at: 'not a time',
    created_at: '2026-12-26T00:00:00.000002Z',
  });
  assert.equal(invalidUpdated.version, '2026-12-26T00:00:00.000002000Z');
  assert.equal(invalidUpdated.createdAt, epoch('2026-12-26T00:00:00Z'));
  assert.equal('updatedAt' in invalidUpdated, false);

  // Non-string junk never becomes an epoch, and the shape stays as it was.
  assert.deepEqual(normalizeHit({ id: 'j', content: 'x', updated_at: 1790000000000 }), {
    id: 'j',
    content: 'x',
    score: 0,
    strategyType: '',
  });
});

test('refs point at the content suffix with type and times (multi-line, astral)', () => {
  const hit = normalizeHit({
    id: 'multi',
    // Multi-line body plus astral characters: every offset below is UTF-16
    // code units, which is what slice() and the ref positions operate on.
    content: '构建插件😀\n先在仓库根目录构建 SDK🚀\n进入插件目录执行 pnpm pack𝕏',
    score: 0.9,
    strategy_type: 'procedural',
    updated_at: '2026-12-26T08:00:00.000001+08:00',
    created_at: '2026-12-25T16:00:00.000002Z',
  });
  const rendered = renderMemory(hit);
  const { text, refs } = renderFragments('[AgentArts memory]', [{ text: rendered, hit }]);
  const ref = refs[0]!;
  assert.deepEqual(ref.presentation, {
    contentOffset: rendered.length - hit.content.length,
    strategyType: 'procedural',
    createdAt: epoch('2026-12-25T16:00:00Z'),
    updatedAt: epoch('2026-12-26T00:00:00Z'),
  });
  // The digest range and the content pointer both resolve against the block.
  assert.equal(text.slice(ref.start, ref.end), rendered);
  assert.equal(text.slice(ref.start + ref.presentation!.contentOffset, ref.end), hit.content);
  // UTF-16 units: the pointer lands on the first code unit of the content,
  // and the astral 😀 begins 4 units in (构建插件) with its high surrogate.
  assert.equal(text.charCodeAt(ref.start + ref.presentation!.contentOffset), '构'.charCodeAt(0));
  assert.equal(text.charCodeAt(ref.start + ref.presentation!.contentOffset + 4), 0xd83d);

  assert.deepEqual(memoryRef(hit, 0, ref.start), ref);
});

test('model rendering decodes known wrappers without rewriting details or unknown fields', () => {
  const cases = [
    {
      strategy: 'semantic',
      wire: JSON.stringify({ fact: 'Never deploy on Fridays.\nException: a confirmed P0.' }),
      body: 'Never deploy on Fridays.\nException: a confirmed P0.',
      label: '',
    },
    {
      strategy: 'semantic',
      wire: '{"fact":"Deploy Fridays.","status":"proposal"}',
      body: '{"fact":"Deploy Fridays.","status":"proposal"}',
      label: '',
    },
    {
      strategy: 'summary',
      wire: '<global_summary>上限 &lt; 24；等待确认。</global_summary>' +
        '<delta_detailed_summary><topic name="队列">不要自动重试。</topic>' +
        '<topic name="保留期">待定。</topic></delta_detailed_summary>',
      body: '上限 < 24；等待确认。\n\nNew details:\n队列:\n不要自动重试。\n\n保留期:\n待定。',
      label: 'Summary: ',
    },
    {
      strategy: 'summary',
      wire: '<global_summary>Partial summary',
      body: '<global_summary>Partial summary',
      label: 'Summary: ',
    },
  ];
  for (const { strategy, wire, body, label } of cases) {
    const hit = normalizeHit({ strategy_type: strategy, content: wire });
    const fragment = renderMemory(hit);
    const { text, refs: [ref] } = renderFragments('', [{ text: fragment, hit }]);
    assert.equal(text, `- ${label}${body}`);
    assert.equal(text.slice(ref!.start + ref!.presentation!.contentOffset, ref!.end), body);
    assert.equal(hit.content, wire);
  }
});

test('presentation is recorded only where the content suffix is provable', () => {
  // Blank content: the fragment "ends" with it vacuously, so the nonblank
  // guard keeps the offset from being recorded at all.
  const blank = normalizeHit({ id: 'b', content: '   ' });
  assert.equal(memoryRef(blank, 0, 0).presentation, undefined);

  // A fragment with trailing text of its own does not end with the content,
  // so no offset is guessed for it.
  const hit = normalizeHit({ id: 'd', content: '正文', score: 1 });
  const decorated = renderFragments('', [{ text: `${renderMemory(hit)}（已注入）`, hit }]);
  assert.equal(decorated.refs[0]!.presentation, undefined);

  // No strategy type and no wire times: the offset is recorded, and nothing
  // else rides along — the metadata adds no content body of its own.
  const bareHit = normalizeHit({ id: 'x', content: '只正文', score: 0.5 });
  const bare = memoryRef(bareHit, 0, 5);
  assert.deepEqual(bare.presentation, {
    contentOffset: renderMemory(bareHit).length - bareHit.content.length,
  });
  assert.equal(bare.start, 5);
});

test('offsetRefs shifts positions and keeps the content offset relative', () => {
  const hit = normalizeHit({
    id: 's',
    content: '多行正文😀\n第二行',
    score: 0.9,
    updated_at: '2026-12-26T00:00:00.000001Z',
  });
  const { text, refs } = renderFragments('', [{ text: renderMemory(hit), hit }]);
  const prefix = '前缀行\n';
  const [ref] = offsetRefs(refs, prefix.length);
  const embedded = prefix + text;
  assert.equal(ref.start, refs[0]!.start + prefix.length);
  assert.equal(ref.end, refs[0]!.end + prefix.length);
  // The offset is relative to start: embedding shifts the ref, not it.
  assert.equal(ref.presentation!.contentOffset, refs[0]!.presentation!.contentOffset);
  assert.equal(embedded.slice(ref.start, ref.end), renderMemory(hit));
  assert.equal(embedded.slice(ref.start + ref.presentation!.contentOffset, ref.end), hit.content);
});

test('historical refs without presentation verify and suppress exactly as before', async () => {
  const index = new RecallContext();
  const { session, append } = makeSession();
  const hit = normalizeHit({
    id: 'h1',
    content: '历史引用正文',
    score: 0.9,
    updated_at: '2026-12-26T00:00:00.000001Z',
  });
  const { text, refs } = renderFragments('[AgentArts memory]', [{ text: renderMemory(hit), hit }]);
  assert.ok(refs[0]!.presentation, 'the new build records presentation');
  // An older build's ref: identical except for the absent nested field.
  const { presentation: _absent, ...legacy } = refs[0]!;
  const legacyRef = legacy as MemoryRef;
  append('user/message', createRecallMessage(text, [legacyRef]));
  assert.deepEqual((await index.select(session, [hit])).fresh, []);
  // The presentation-carrying ref suppresses through the very same path —
  // the nested field is additive, never consulted by verification.
  append('user/message', createRecallMessage(text, refs));
  assert.deepEqual((await new RecallContext().select(session, [hit])).fresh, []);
});
