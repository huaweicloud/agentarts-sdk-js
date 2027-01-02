import { test } from 'vitest';
import { parse } from 'yaml';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';

import {
  ENV_ENDPOINT,
  ENV_RERANK,
  ENV_SPACE_ID,
  ENV_USER_ID,
  resolveConfig,
  resolveRerank,
  STRATEGY_TYPES,
  type RawMemoryConfig,
} from '../../../../packages/dsh-agentarts-memory/src/memory/memory-config.js';

const wrong = (value: unknown): RawMemoryConfig => value as RawMemoryConfig;

test('resolveConfig fills every default', () => {
  const config = resolveConfig(undefined, {});
  assert.equal(config.enabled, true);
  assert.equal(config.spaceId, '');
  assert.equal(config.actorId, 'dsh-user');
  assert.equal(config.endpoint, '');
  assert.equal(config.rerank, false);
  assert.deepEqual(
    { ...config.recall },
    {
      mode: 'tool',
      timeoutMs: 1000,
      topK: 5,
      minScore: 0.35,
      tokenBudget: 600,
      cacheMs: 60000,
      minQueryChars: 8,
      preferenceTokenBudget: 150,
    },
  );
  assert.equal(config.tools.enabled, true);
  assert.equal(config.assistantId, 'dsh');
});

test('recall.mode selects the recall strategy and defaults to tool', () => {
  assert.equal(resolveConfig({}, {}).recall.mode, 'tool');
  assert.equal(resolveConfig({ recall: { mode: 'auto' } }, {}).recall.mode, 'auto');
  assert.equal(resolveConfig({ recall: { mode: 'tool' } }, {}).recall.mode, 'tool');
  assert.equal(resolveConfig({ recall: { mode: ' OFF ' } }, {}).recall.mode, 'off');
  // Unknown strings fall back to the default (tool).
  assert.equal(resolveConfig({ recall: { mode: 'bogus' } }, {}).recall.mode, 'tool');
  // The mode is the only recall switch; an unknown key changes nothing.
  assert.equal(resolveConfig(wrong({ recall: { enabled: false } }), {}).recall.mode, 'tool');
});

test('resolveConfig reads deployment coordinates from the environment', () => {
  const config = resolveConfig(
    {},
    {
      [ENV_SPACE_ID]: '  env-space  ',
      [ENV_ENDPOINT]: 'https://memory.internal.example',
      [ENV_USER_ID]: 'env-user',
      [ENV_RERANK]: 'false',
    },
  );
  assert.equal(config.spaceId, 'env-space');
  assert.equal(config.endpoint, 'https://memory.internal.example');
  assert.equal(config.actorId, 'env-user');
  assert.equal(config.rerank, false);
});

test('only the root row supplies coordinates and identity, with environment taking precedence', () => {
  const root = {
    spaceId: 'row-space',
    endpoint: 'https://row.example',
    actorId: 'row-user',
    assistantId: 'row-bot',
  };
  const memory = wrong({
    spaceId: 'nested',
    actorId: 'nested',
    assistantId: 'nested',
    endpoint: 'nested',
    rerank: false,
  });
  const config = resolveConfig(memory, {}, root);
  assert.equal(config.spaceId, root.spaceId);
  assert.equal(config.endpoint, root.endpoint);
  assert.equal(config.actorId, root.actorId);
  assert.equal(config.assistantId, root.assistantId);
  assert.equal(config.rerank, false);
  const hosted = resolveConfig(
    memory,
    {
      [ENV_SPACE_ID]: 'env-space',
      [ENV_ENDPOINT]: 'https://env.example',
      [ENV_USER_ID]: 'env-user',
      [ENV_RERANK]: '1',
    },
    root,
  );
  assert.equal(hosted.spaceId, 'env-space');
  assert.equal(hosted.endpoint, 'https://env.example');
  assert.equal(hosted.actorId, 'env-user');
  assert.equal(hosted.assistantId, root.assistantId);
  assert.equal(hosted.rerank, true);
});

test('resolveRerank accepts only the documented boolean spellings', () => {
  assert.equal(resolveRerank({ [ENV_RERANK]: '1' }), true);
  assert.equal(resolveRerank({ [ENV_RERANK]: 'TRUE' }), true);
  assert.equal(resolveRerank({ [ENV_RERANK]: '0' }), false);
  assert.equal(resolveRerank({ [ENV_RERANK]: 'False' }), false);
  // The built-in default is off since the review; the env spellings still win.
  assert.equal(resolveRerank({}), false);
  assert.equal(resolveRerank({}, true), true);
  assert.equal(resolveRerank({}, false), false);
  assert.equal(resolveRerank({ [ENV_RERANK]: 'yes' }, false), false);
});

test('rerank defaults to off while an explicit row or environment still wins', () => {
  assert.equal(resolveConfig({}, {}).rerank, false);
  assert.equal(resolveConfig({ rerank: true }, {}).rerank, true);
  assert.equal(resolveConfig({ rerank: true }, { [ENV_RERANK]: '0' }).rerank, false);
  assert.equal(resolveConfig({ rerank: false }, { [ENV_RERANK]: '1' }).rerank, true);
});

test('resolveConfig keeps explicit switches and clamps numbers', () => {
  const config = resolveConfig(
    {
      enabled: false,
      recall: { mode: 'off', topK: 999, minScore: 9, cacheMs: -1, timeoutMs: 1, tokenBudget: 1 },
      tools: { enabled: false },
    },
    {},
  );
  assert.equal(config.enabled, false);
  assert.equal(config.recall.mode, 'off');
  assert.equal(config.recall.topK, 50);
  assert.equal(config.recall.minScore, 1);
  assert.equal(config.recall.cacheMs, 0);
  assert.equal(config.recall.timeoutMs, 100);
  // 120 is the floor: the recall header (~185 chars) must fit inside the
  // budget with room left for at least one short hit.
  assert.equal(config.recall.tokenBudget, 120);
  assert.equal(config.tools.enabled, false);
});

test('resolveConfig ignores wrong types instead of throwing', () => {
  const config = resolveConfig(
    wrong({ enabled: 'yes', timeoutMs: 'soon', recall: { topK: 'many' } }),
    {},
  );
  assert.equal(config.enabled, true);
  assert.equal(config.timeoutMs, 5000);
  assert.equal(config.recall.topK, 5);
});

test('strategy types match the backend vocabulary', () => {
  assert.deepEqual(STRATEGY_TYPES, [
    'semantic',
    'episodic',
    'user_preference',
    'summary',
    'procedural',
  ]);
});

test('plugin sources, docs, examples and tests are free of local environment references', async () => {
  const root = new URL('../../../../', import.meta.url);
  const privateProject = ['memory', 'design'].join('-');
  const homePath = /(?:\/(?:home|Users)\/|[A-Za-z]:[\\/]+Users[\\/]+)[^\s"'\/\\]+[\\/]/i;
  const check = async (path: string): Promise<void> => {
    const content = await readFile(new URL(path, root), 'utf8');
    if (content.includes(privateProject) || homePath.test(content)) {
      assert.fail(`Local environment reference in ${path}`);
    }
  };
  const walk = async (path: string): Promise<void> => {
    const entries = await readdir(new URL(path, root), { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.') || ['node_modules', 'dist'].includes(entry.name)) continue;
      if (entry.isDirectory()) await walk(path + entry.name + '/');
      else if (entry.isFile() && !entry.name.endsWith('.tgz')) await check(path + entry.name);
    }
  };
  await walk('packages/dsh-agentarts-memory/');
  await walk('tests/unit/dsh/');
  await check('tests/smoke/dsh-memory-http.test.mjs');
});

test('the bundle selects persistence through its Loader expression and ships the linked documentation', async () => {
  const base = new URL('../../../../packages/dsh-agentarts-memory/', import.meta.url);
  const read = (path: string) => readFile(new URL(path, base), 'utf8');
  const patches = parse(await read('cordis.patch.yml'), {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => ({ expression: value }) }],
  });
  const disabled = patches
    .filter((patch: { disabled?: boolean }) => patch.disabled)
    .map((patch: { id: string }) => patch.id);
  // The cloud store replaces the local JSONL persistence; no other row is touched.
  assert.deepEqual(disabled, ['session-persistence-jsonl']);
  assert.match(patches[0].disabled.expression, /desktopStartupStorage/);
  const [row] = patches.flatMap((patch: { insert?: unknown[] }) => patch.insert ?? []);
  const manifest = JSON.parse(await read('package.json'));
  assert.equal(row.name, manifest.name);
  assert.equal(row.id, 'dsh-agentarts-memory');
  assert.equal(row.config.extract.enabled, true);
  for (const path of ['README.md', 'CODEC.md', 'EXTRACTION.md']) {
    assert.ok(manifest.files.includes(path));
    assert.ok((await read(path)).length);
  }
});
