import { test } from 'vitest';
import assert from 'node:assert/strict';

import {
  composeQuery,
  isExplicitFollowUp,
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

test('composeQuery redacts precisely: assignments, headers and key blocks (S5)', () => {
  // Ordinary task text that merely mentions the keywords must survive.
  assert.equal(composeQuery('优化 token 消耗并测量'), '优化 token 消耗并测量');
  assert.equal(composeQuery('请检查 auth 模块报错'), '请检查 auth 模块报错');
  assert.equal(
    composeQuery('帮我看看 authorization 逻辑哪里有坑'),
    '帮我看看 authorization 逻辑哪里有坑',
  );
  assert.equal(
    composeQuery('加上 token 刷新和 credential 轮换'),
    '加上 token 刷新和 credential 轮换',
  );
  // Actual credential shapes never become a query.
  assert.equal(composeQuery('token=eyJhbGciOi.abc.def'), '');
  assert.equal(composeQuery('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9'), '');
  assert.equal(composeQuery('-----BEGIN RSA PRIVATE KEY-----'), '');
  assert.equal(composeQuery('-----BEGIN OPENSSH PRIVATE KEY-----'), '');
  assert.equal(composeQuery('密码: hunter2'), '');
  // The mixed case: safe task lines survive next to a dropped secret line.
  assert.equal(
    composeQuery('排查登录失败\nSECRET=eyJhbGciOi\n看服务端日志'),
    '排查登录失败\n看服务端日志',
  );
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

test('only explicit follow-up cues count as follow-ups (S4)', () => {
  for (const cue of [
    '继续',
    '请继续',
    '继续吧',
    '接着做',
    '再来一次',
    '再试试',
    '还是不行',
    '不行',
    '不对',
    '还是报错',
    '没效果',
    'Still not working',
    'try again',
    'CONTINUE',
  ]) {
    assert.equal(isExplicitFollowUp(cue), true, cue);
  }
  // Short new tasks with their own object never inherit the previous query.
  for (const task of [
    '改个标题',
    '修一下',
    '写个新脚本',
    '打开 README',
    '帮我看看构建',
    '继续修复登录页面的鉴权逻辑并补充单测',
    '优化 token 消耗',
  ]) {
    assert.equal(isExplicitFollowUp(task), false, task);
  }
});

test('short private-key fragments and assigned credentials never become queries', () => {
  assert.equal(
    composeQuery(
      '定位证书问题\n-----BEGIN PRIVATE KEY-----\nshortdummyexample\n-----END PRIVATE KEY-----\n定位权限问题',
    ),
    '定位证书问题\n定位权限问题',
  );
  assert.equal(composeQuery('-----BEGIN RSA PRIVATE KEY-----\nshortdummyexample'), '');
  assert.equal(
    composeQuery('检查 auth 模块\nAPP_TOKEN=fake\n"api_key": "dummy"'),
    '检查 auth 模块',
  );
});

test('composeQuery drops Huawei Cloud IAM credential assignments entirely', () => {
  // The two variables this repo's SDK reads as IAM credentials: an assignment
  // line is never task text, whatever the value looks like.
  const mixed =
    '帮我排查网关签名问题\nHUAWEICLOUD_SDK_AK=EXAMPLEAK0123456789\nHUAWEICLOUD_SDK_SK=ExampleSK0123456789abcdef\nAGENTARTS_MEMORY_API_KEY=example-key-12345';
  assert.equal(composeQuery(mixed), '帮我排查网关签名问题');
  // export-prefixed, spaced and JSON-style assignment shapes drop too.
  assert.equal(composeQuery('export HUAWEICLOUD_SDK_AK = EXAMPLEAK0123456789'), '');
  assert.equal(composeQuery('"HUAWEICLOUD_SDK_SK": "ExampleSK0123456789"'), '');
  // Credentials only: nothing safe remains, so no task query is issued.
  assert.equal(
    composeQuery('HUAWEICLOUD_SDK_AK=EXAMPLEAK0123456789\nHUAWEICLOUD_SDK_SK=ExampleSK0123456789'),
    '',
  );
});

test('a long sequence of diagnostic lines leaves room for the final user constraint', () => {
  const logs = Array.from({ length: 150 }, (_, i) => 'Error in /src/modules/' + i).join('\n');
  const query = composeQuery('检查构建\n' + logs + '\n仅修改插件配置');
  assert.ok(query.length <= MAX_QUERY_CHARS && query.isWellFormed());
  assert.match(query, /仅修改插件配置$/);
});
