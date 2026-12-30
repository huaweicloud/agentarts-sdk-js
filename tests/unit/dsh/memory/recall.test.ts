import { test } from 'vitest';
import assert from 'node:assert/strict';

import type { MemoryHit } from '../../../../packages/dsh-agentarts-memory/src/memory/search-shape.js';
import {
  CHARS_PER_TOKEN,
  createRecallMessage,
  extractQuery,
  renderRecallBlock,
} from '../../../../packages/dsh-agentarts-memory/src/memory/recall.js';
import {
  preferenceConflict,
  renderPreferenceBlock,
  selectPreferences,
} from '../../../../packages/dsh-agentarts-memory/src/memory/preferences.js';

const LIMITS = { tokenBudget: 600, minScore: 0.35 };

test('extractQuery joins text blocks and ignores non-text blocks', () => {
  const messages = [
    {
      content: [
        { type: 'text', text: '第一段' },
        { type: 'image', url: 'x' },
      ],
    },
    { content: [{ type: 'text', text: 'second   part' }] },
  ];
  // Raw joining preserves line structure; composeQuery does the cleaning.
  assert.equal(extractQuery(messages), '第一段\nsecond   part');
});

test('extractQuery tolerates a bare string and junk input', () => {
  assert.equal(extractQuery([{ content: 'hello' }]), 'hello');
  assert.equal(extractQuery(undefined), '');
  assert.equal(extractQuery([{ content: null }]), '');
});

test('renderRecallBlock drops hits under minScore and orders by score', () => {
  const { block, included } = renderRecallBlock(
    [
      { content: 'low', score: 0.1, strategyType: 'semantic' },
      { content: 'high', score: 0.9, strategyType: 'user_preference' },
      { content: 'mid', score: 0.5, strategyType: 'episodic' },
    ],
    LIMITS,
  );
  const lines = block.split('\n');
  assert.match(lines[0]!, /AgentArts memory/);
  // Scoreless render: the strategy tag stays, the bracketed number is gone.
  assert.match(lines[1]!, /- \(user_preference\) high/);
  assert.doesNotMatch(lines[1]!, /\[/);
  assert.match(lines[2]!, /- \(episodic\) mid/);
  assert.equal(lines.length, 3, 'low-score hit must be dropped');
  assert.deepEqual(
    included.map((hit) => hit.content),
    ['high', 'mid'],
  );
});

test('renderRecallBlock returns empty text when nothing qualifies', () => {
  assert.deepEqual(renderRecallBlock([], LIMITS), { block: '', included: [], refs: [] });
  assert.deepEqual(renderRecallBlock([{ content: 'x', score: 0.01 }], LIMITS), {
    block: '',
    included: [],
    refs: [],
  });
  assert.deepEqual(renderRecallBlock([{ content: '', score: 0.9 }], LIMITS), {
    block: '',
    included: [],
    refs: [],
  });
});

test('renderRecallBlock respects the token budget', () => {
  const hits = Array.from({ length: 40 }, (_, i) => ({
    content: `memory-${i}-` + 'x'.repeat(80),
    score: 0.9 - i * 0.01,
  }));
  const budget = { tokenBudget: 100, minScore: 0 };
  const { block, included } = renderRecallBlock(hits, budget);
  // The budget caps the WHOLE block (RFC 0009: header deducted first), so
  // the rendered text — scaffolding included — stays within budgetChars.
  assert.ok(
    block.length <= 100 * CHARS_PER_TOKEN,
    `whole block ${block.length} chars exceeds budget`,
  );
  const kept = block.split('\n').length - 1;
  assert.ok(kept > 0 && kept < hits.length, `expected truncation, kept ${kept}`);
  // Only the emitted hits may be marked as injected; the rest stay eligible.
  assert.equal(included.length, kept);
  assert.ok(included.every((hit) => block.includes(hit.content)));
});

test('a minimal budget still recalls a typical short hit — the header never consumes it', () => {
  const hits = [
    { content: 'a'.repeat(300), score: 0.91 },
    { content: 'a typical short memory fact', score: 0.5 },
  ];
  // 120 tokens is the configured minimum: 360 chars for the whole block.
  // The header (185 chars) is deducted first, leaving ~174 chars of content —
  // enough for the typical short hit, while the 300-char hit stays out. (An
  // earlier version let the header ride ON TOP of the budget, so a 50-token
  // minimum injected a 324-char block: 2.2x the configured limit.)
  const { block, included, refs } = renderRecallBlock(hits, {
    tokenBudget: 120,
    minScore: 0,
  });
  assert.match(block, /a typical short memory fact/, 'the short hit is recalled');
  assert.doesNotMatch(block, /a{300}/, 'the over-budget hit stays out');
  assert.equal(included.length, 1);
  assert.equal(refs.length, 1);
  // The reviewer's invariant: the whole block never exceeds tokenBudget×3
  // characters (the chars-per-token estimate).
  assert.ok(
    block.length <= 120 * CHARS_PER_TOKEN,
    `whole block ${block.length} chars exceeds the budget`,
  );
});

test('renderRecallBlock returns positioned refs matching the emitted text (RFC 0001)', () => {
  const hits = [
    { content: 'multi\nline fact', score: 0.9, strategyType: 'semantic' },
    { content: 'second', score: 0.8, strategyType: 'episodic' },
  ];
  const { block, included, refs } = renderRecallBlock(hits, LIMITS);
  assert.equal(included.length, 2);
  assert.equal(refs.length, 2);
  const text = block;
  for (const ref of refs) {
    assert.equal(ref.block, 0);
    assert.ok(ref.start >= 0 && ref.end <= text.length && ref.start < ref.end);
    assert.ok(text.slice(ref.start, ref.end).startsWith('- ('));
  }
  assert.ok(text.slice(refs[0]!.start, refs[0]!.end).includes('multi\nline fact'));
  assert.equal(refs[0]!.end + 1, refs[1]!.start, 'fragments are contiguous lines');
});

test('createRecallMessage builds a frozen, identified user message', () => {
  const message = createRecallMessage('ctx');
  assert.equal(message.role, 'user');
  assert.equal(typeof message.id, 'string');
  assert.ok(message.id.length >= 32);
  assert.deepEqual(message.source, { kind: 'agentarts-memory', form: 'recall' });
  assert.equal(message.content[0]!.type, 'text');
  assert.equal(message.content[0]!.text, 'ctx');
  assert.ok(Object.isFrozen(message));
  assert.ok(Object.isFrozen(message.content));
  assert.throws(() => {
    message.content.push({ type: 'text', text: 'nope' });
  });
  assert.notEqual(createRecallMessage('ctx').id, message.id);
});

test('createRecallMessage ids are unique across many calls', () => {
  const ids = new Set(Array.from({ length: 200 }, () => createRecallMessage('x').id));
  assert.equal(ids.size, 200);
});

test('a first hit over budget does not block shorter later hits', () => {
  // The exact review scenario: a 0.9-scored 1800-char memory and a 0.8-scored
  // short one. The long hit cannot fit the 600-token budget, but the short
  // one must still be injected.
  const { block, included } = renderRecallBlock(
    [
      { content: 'x'.repeat(1800), score: 0.9, strategyType: 'semantic' },
      { content: 'short fact', score: 0.8, strategyType: 'semantic' },
    ],
    { tokenBudget: 600, minScore: 0.35 },
  );
  assert.match(block, /short fact/);
  assert.doesNotMatch(block, /xxxxxxxxxx/);
  assert.deepEqual(
    included.map((hit) => hit.content),
    ['short fact'],
  );
});

test('an over-budget hit stays eligible but never counts as injected', () => {
  const longHit = { content: 'y'.repeat(1800), score: 0.95, strategyType: 'semantic' };
  const { block, included } = renderRecallBlock([longHit], {
    tokenBudget: 600,
    minScore: 0.35,
  });
  assert.equal(block, '');
  assert.deepEqual(included, [], 'an unfitting hit is not injected');
});

test('the search-tool hint is omitted when the tool is not registered', () => {
  const { block } = renderRecallBlock(
    [{ content: 'a fact', score: 0.9, strategyType: 'semantic' }],
    { tokenBudget: 600, minScore: 0.35, searchToolAvailable: false },
  );
  assert.doesNotMatch(block, /huawei_memory_search/);
  assert.match(block, /AgentArts memory/);
  // With the tool available the hint is kept.
  const withTool = renderRecallBlock(
    [{ content: 'a fact', score: 0.9, strategyType: 'semantic' }],
    { tokenBudget: 600, minScore: 0.35, searchToolAvailable: true },
  );
  assert.match(withTool.block, /huawei_memory_search/);
  // Tools are enabled by default.
  const unspecified = renderRecallBlock(
    [{ content: 'a fact', score: 0.9, strategyType: 'semantic' }],
    { tokenBudget: 600, minScore: 0.35 },
  );
  assert.match(unspecified.block, /huawei_memory_search/);
});

test('selectPreferences resolves language conflicts by trusted time and keeps unknown pairs apart', () => {
  const pref = (content: string, extra: Partial<MemoryHit> = {}): MemoryHit =>
    ({
      content,
      score: 0,
      strategyType: 'user_preference',
      id: '',
      ...extra,
    }) as MemoryHit;
  // S6/S7: only structurally exclusive slots conflict — the reply language.
  // Both carry a trusted time: the newer one wins; the older is dropped.
  assert.equal(
    preferenceConflict(
      pref('回复用中文', { version: '2026-12-01T00:00:00.000000000Z' }),
      pref('回复用英文', { version: '2026-12-02T00:00:00.000000000Z' }),
    ),
    'keep-second',
  );
  // No trusted time to order by: the conflicting pair is omitted entirely.
  assert.equal(preferenceConflict(pref('回复用中文'), pref('回复用英文')), 'drop-both');
  assert.equal(preferenceConflict(pref('用中文'), pref('用英文')), 'drop-both');
  const sameTime = { version: '2026-12-01T00:00:00.000000000Z' };
  assert.equal(
    preferenceConflict(pref('默认使用中文回复。', sameTime), pref('默认使用英文回复', sameTime)),
    'drop-both',
  );
  assert.equal(preferenceConflict(pref('回复用中文'), pref('回复用 English')), 'drop-both');
  assert.equal(preferenceConflict(pref('输出用 Markdown'), pref('输出用 markdown')), undefined);
  assert.equal(preferenceConflict(pref('回复用中文'), pref('代码改动后先跑测试再汇报')), undefined);

  const selected = selectPreferences([
    pref('回复用中文', { id: 'a', version: '2026-12-01T00:00:00.000000000Z' }),
    pref('回复用英文', { id: 'b', version: '2026-12-02T00:00:00.000000000Z' }),
    pref('输出用 Markdown'),
    pref('输出用 markdown'),
    pref('无关偏好', { id: 'c' }),
  ]);
  // The corrected language wins; the case-variant formatting pair is not a
  // provable conflict and both survive (conservative rule, S6/S7).
  assert.deepEqual(
    selected.map((hit) => hit.content),
    ['回复用英文', '输出用 Markdown', '输出用 markdown', '无关偏好'],
  );
});

test('selectPreferences drops a no-time language conflict entirely', () => {
  const pref = (content: string) => ({
    content,
    score: 0,
    strategyType: 'user_preference',
  });
  const selected = selectPreferences([pref('回复用中文'), pref('回复用英文'), pref('无关偏好')]);
  assert.deepEqual(
    selected.map((hit) => hit.content),
    ['无关偏好'],
  );
});

test('selectPreferences treats zh aliases as the same language, not a conflict', () => {
  const pref = (content: string, extra: Partial<MemoryHit> = {}): MemoryHit =>
    ({
      content,
      score: 0,
      strategyType: 'user_preference',
      id: '',
      ...extra,
    }) as MemoryHit;
  assert.equal(preferenceConflict(pref('回复用简体中文'), pref('reply in english')), 'drop-both');
  assert.equal(preferenceConflict(pref('回复用简体中文'), pref('请用中文回复')), undefined);
  assert.equal(preferenceConflict(pref('回复用简体中文'), pref('回复用繁體中文')), 'drop-both');
  assert.equal(preferenceConflict(pref('回复用繁体中文'), pref('回复用繁體中文')), undefined);
});

test('selectPreferences dedupes by id and ignores non-preference strategies', () => {
  const selected = selectPreferences([
    { content: 'a', score: 0, strategyType: 'semantic', id: 'x' },
    {
      content: 'newer',
      score: 0,
      strategyType: 'user_preference',
      id: 'x',
      version: '2026-12-02T00:00:00.000000000Z',
    },
    {
      content: 'older',
      score: 0,
      strategyType: '',
      id: 'x',
      version: '2026-12-01T00:00:00.000000000Z',
    },
  ]);
  assert.deepEqual(
    selected.map((hit) => hit.content),
    ['newer'],
  );
});

test('renderPreferenceBlock omits score prefixes and fits the token budget', () => {
  const verbs = ['检查', '记录', '复用', '跳过', '整理', '标注', '拆分', '合并', '缓存', '核对'];
  const objects = ['构建脚本', '测试输出', '依赖清单', '错误日志', '会话记录', '工具结果'];
  const tails = [
    '并在完成后复查一次。',
    '失败时保留现场再排查。',
    '涉及删除操作必须先确认。',
    '结果以简短清单汇报。',
    '不要展开无关背景。',
  ];
  const many = Array.from({ length: 40 }, (_, i) => ({
    content: `${verbs[i % 10]}${objects[i % 6]}时${tails[i % 5]}`,
    score: 0.9,
    strategyType: 'user_preference',
    id: `p${i}`,
  }));
  const { block, included, refs } = renderPreferenceBlock(many, { tokenBudget: 150 });
  // The budget caps the whole section (header deducted first), so the block
  // — header included — stays within budgetChars.
  assert.ok(
    block.length <= 150 * CHARS_PER_TOKEN,
    `whole section ${block.length} chars exceeds budget`,
  );
  // Bare lines under the preferences header: no per-line strategy label
  // (the header says what these are), no score.
  assert.match(block.split('\n')[1]!, /^- [^[(]/);
  assert.doesNotMatch(block, /\[0\.90\]/);
  assert.ok(included.length > 1 && included.length < many.length, 'expected truncation');
  assert.equal(included.length, refs.length);
  // The strategy tag still rides the refs' presentation metadata.
  assert.equal(refs[0]!.presentation!.strategyType, 'user_preference');
});
