import { test } from 'vitest';
import assert from 'node:assert/strict';

import {
  composeQuery,
  MAX_QUERY_CHARS,
  truncateByCodePoints,
} from '../../../../packages/dsh-agentarts-memory/src/memory/query.js';

test('truncateByCodePoints caps UTF-16 units without splitting surrogate pairs', () => {
  assert.equal(truncateByCodePoints('x'.repeat(2500)).length, MAX_QUERY_CHARS);
  // An emoji right at the boundary: the high surrogate must not be orphaned.
  const emoji = '🎉'; // U+1F389, surrogate pair, length 2
  const padded = 'a'.repeat(MAX_QUERY_CHARS - 1) + emoji + 'b';
  const truncated = truncateByCodePoints(padded);
  assert.equal(truncated.length, MAX_QUERY_CHARS - 1);
  assert.ok(truncated.isWellFormed());
  // Cutting inside the pair is avoided by dropping the whole emoji.
  const inside = 'a'.repeat(MAX_QUERY_CHARS - 1) + emoji;
  const cut = truncateByCodePoints(inside);
  assert.equal(cut.length, MAX_QUERY_CHARS - 1);
  assert.ok(cut.isWellFormed());
});

test('composeQuery merges whitespace, drops blank and duplicate lines', () => {
  assert.equal(composeQuery('修一下  构建\n\n修一下  构建\n\n\n插件打包'), '修一下 构建\n插件打包');
});

test('composeQuery drops credential-like and blob lines entirely', () => {
  assert.equal(
    composeQuery('部署网关\nAPI_KEY=AKIDabcdef123456\nBearer eyJhbGciOi\n部署后端'),
    '部署网关\n部署后端',
  );
  // Nothing safe remains: the caller must skip the search, not widen it.
  assert.equal(composeQuery('password=hunter2'), '');
  assert.equal(composeQuery('   \n\t\n'), '');
});

test('composeQuery keeps goal, tail constraints, paths and error codes from long logs', () => {
  const install = Array.from(
    { length: 400 },
    (_, i) => `⠋ building module ${i} ${i}m1.0s compiling done ${i}% |██     | 5/10`,
  ).join('\n');
  const stack = Array.from(
    { length: 300 },
    (_, i) => `  at Module.load (/app/dist/chunk-${i}.js:1:1)`,
  ).join('\n');
  const input = [
    '只修插件的构建，别的先不要动',
    install,
    stack,
    'ERROR in packages/dsh-agentarts-memory/src/memory/tools.ts',
    'TS2322: Type "number" is not assignable to type "string"',
    '最后请跑一遍 pnpm -r test 再汇报',
  ].join('\n');
  const composed = composeQuery(input);
  assert.ok(composed.length <= MAX_QUERY_CHARS);
  assert.match(composed, /只修插件的构建/);
  assert.match(composed, /TS2322/);
  assert.match(composed, /tools\.ts/);
  assert.match(composed, /pnpm -r test/);
  assert.doesNotMatch(composed, /building module/);
  assert.doesNotMatch(composed, /chunk-\d+\.js/);
});

test('case is preserved — two filenames differing only in case stay distinct', () => {
  const a = composeQuery('打开 README.md 看看');
  const b = composeQuery('打开 readme.md 看看');
  assert.notEqual(a, b);
});

test('a long clean input is reduced to head, tail and signal lines', () => {
  const filler = Array.from({ length: 600 }, (_, i) => `普通描述第${i}行，这里只是背景说明`);
  const input = [
    '目标：修复插件构建失败',
    ...filler,
    '错误 EACCES: permission denied /var/build/cache',
    '请在结束时汇报改动文件列表',
  ].join('\n');
  const composed = composeQuery(input);
  assert.ok(composed.length < input.length);
  assert.match(composed, /修复插件构建失败/);
  assert.match(composed, /EACCES/);
  assert.match(composed, /汇报改动文件列表/);
  assert.doesNotMatch(composed, /普通描述第10行/);
});
