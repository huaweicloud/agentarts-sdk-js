import { test } from 'vitest';
import assert from 'node:assert/strict';

import type { MemoryHit } from '../../../../packages/dsh-agentarts-memory/src/memory/search-shape.js';
import {
  CHARS_PER_TOKEN,
  PREFERENCE_HEADER,
  preferenceConflict,
  recallCandidates,
  renderPreferenceBlock,
  selectPreferences,
} from '../../../../packages/dsh-agentarts-memory/src/memory/preferences.js';
import { memoryBody } from '../../../../packages/dsh-agentarts-memory/src/shared/memory-content.js';

const pref = (content: string, extra: Partial<MemoryHit> = {}): MemoryHit =>
  ({
    content,
    score: 0,
    strategyType: 'user_preference',
    id: '',
    ...extra,
  }) as MemoryHit;

test('language conflict detection reads JSON-wrapped preferences', () => {
  assert.equal(
    preferenceConflict(
      pref(JSON.stringify({ preference: '回复用中文' })),
      pref(JSON.stringify({ preference: '回复用英文' })),
    ),
    'drop-both',
  );
  assert.equal(
    preferenceConflict(pref('回复用中文'), pref(JSON.stringify({ preference: 'reply in english' }))),
    'drop-both',
  );
  assert.equal(
    preferenceConflict(
      pref(JSON.stringify({ preference: '回复用中文' }), { version: '2026-12-01T00:00:00.000000000Z' }),
      pref(JSON.stringify({ preference: '回复用英文' }), { version: '2026-12-02T00:00:00.000000000Z' }),
    ),
    'keep-second',
  );
  assert.equal(
    preferenceConflict(
      pref(JSON.stringify({ preference: '回复用简体中文' })),
      pref(JSON.stringify({ preference: '请用中文回复' })),
    ),
    undefined,
  );
});

test('language conflicts respect applicability conditions such as context', () => {
  const codeReview = (preference: string) =>
    pref(JSON.stringify({ preference, context: '代码审查' }));
  assert.equal(
    preferenceConflict(codeReview('回复用中文'), pref(JSON.stringify({ preference: '回复用英文', context: '文档写作' }))),
    undefined,
  );
  assert.equal(preferenceConflict(codeReview('回复用中文'), codeReview('回复用英文')), 'drop-both');
  // A conditional preference and an unconditional one apply under different conditions.
  assert.equal(preferenceConflict(codeReview('回复用中文'), pref('回复用英文')), undefined);
  // Whitespace-only context is no condition at all.
  assert.equal(
    preferenceConflict(
      pref(JSON.stringify({ preference: '回复用中文', context: '  ' })),
      pref('回复用英文'),
    ),
    'drop-both',
  );
  // Categories are part of the applicability signature too.
  assert.equal(
    preferenceConflict(
      pref(JSON.stringify({ preference: '回复用中文', categories: ['review'] })),
      pref(JSON.stringify({ preference: '回复用英文', categories: ['writing'] })),
    ),
    undefined,
  );
});

test('selectPreferences keeps language preferences scoped to different contexts', () => {
  const selected = selectPreferences([
    pref(JSON.stringify({ preference: '回复用中文', context: '代码审查' }), {
      id: 'a',
      version: '2026-12-01T00:00:00.000000000Z',
    }),
    pref(JSON.stringify({ preference: '回复用英文', context: '文档写作' }), {
      id: 'b',
      version: '2026-12-02T00:00:00.000000000Z',
    }),
    pref(JSON.stringify({ preference: '回复用日文', context: '文档写作' }), {
      id: 'c',
      version: '2026-12-03T00:00:00.000000000Z',
    }),
  ]);
  // b and c share a context and conflict, so the newer c wins; a is untouched.
  assert.deepEqual(selected.map((hit) => hit.id), ['c', 'a']);
});

test('language conflicts without comparable times omit both records conservatively', () => {
  assert.deepEqual(
    selectPreferences([
      pref(JSON.stringify({ preference: '回复用中文' }), { id: 'a' }),
      pref(JSON.stringify({ preference: '回复用英文' }), { id: 'b' }),
      pref('无关偏好', { id: 'c' }),
    ]).map((hit) => hit.content),
    ['无关偏好'],
  );
  assert.equal(
    preferenceConflict(
      pref('回复用中文', { version: '2026-12-01T00:00:00.000000000Z' }),
      pref('回复用英文'),
    ),
    'drop-both',
  );
  const sameTime = { version: '2026-12-01T00:00:00.000000000Z' };
  assert.equal(
    preferenceConflict(
      pref(JSON.stringify({ preference: '回复用中文' }), sameTime),
      pref(JSON.stringify({ preference: '回复用英文' }), sameTime),
    ),
    'drop-both',
  );
});

test('unrecognized preference wrappers do not claim a language conflict', () => {
  assert.equal(
    preferenceConflict(
      pref(JSON.stringify({ preference: '回复用中文', scope: 'project' })),
      pref('回复用英文'),
    ),
    undefined,
  );
});

test('memoryBody renders JSON-wrapped preferences with their conditions', () => {
  const content = JSON.stringify({
    preference: '回复用中文',
    context: '代码审查',
    categories: ['language'],
  });
  assert.equal(
    memoryBody({ content, strategyType: 'user_preference' }),
    '回复用中文\nContext: 代码审查\nCategories: language',
  );
});

test('renderPreferenceBlock never exceeds small positive preference budgets', () => {
  const hits = [pref('回复用中文', { id: 'a' }), pref('代码改动后先跑测试', { id: 'b' })];
  const line = '- 回复用中文';
  const needed = PREFERENCE_HEADER.length + 1 + line.length;
  const fitTokens = Math.ceil(needed / CHARS_PER_TOKEN);
  for (const tokenBudget of [1, 5, 10, fitTokens - 1]) {
    const { block, included, refs } = renderPreferenceBlock(hits, { tokenBudget });
    assert.ok(
      block.length <= tokenBudget * CHARS_PER_TOKEN,
      `${tokenBudget} tokens rendered ${block.length} chars`,
    );
    assert.equal(block, '');
    assert.deepEqual(included, []);
    assert.deepEqual(refs, []);
  }
  const fit = renderPreferenceBlock([hits[0]!], { tokenBudget: fitTokens });
  assert.ok(fit.block.length <= fitTokens * CHARS_PER_TOKEN);
  assert.equal(fit.block.length, needed);
  assert.equal(fit.included.length, 1);
  assert.equal(fit.refs.length, 1);
});

test('task-only recall suppresses contradictory structured language preferences', () => {
  const older = pref(JSON.stringify({ preference: '回复用中文' }), { id: 'zh', version: '2026-01-01' });
  const newer = pref(JSON.stringify({ preference: '回复用英文' }), { id: 'en', version: '2026-02-01' });
  assert.deepEqual(recallCandidates([], false, [older, newer], 0), {
    preferences: [], task: [newer],
  });
  assert.deepEqual(recallCandidates([older], false, [newer], 0).task, [newer]);
});
