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
  assert.equal(config.rerank, true);
  assert.deepEqual(
    { ...config.recall },
    {
      mode: 'tool',
      enabled: true,
      timeoutMs: 1000,
      topK: 5,
      minScore: 0.35,
      tokenBudget: 600,
      cacheMs: 60000,
      minQueryChars: 8,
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
  // Unknown strings fall back to the default (tool), or to the legacy boolean.
  assert.equal(resolveConfig({ recall: { mode: 'bogus' } }, {}).recall.mode, 'tool');
  assert.equal(resolveConfig({ recall: { mode: 'bogus', enabled: false } }, {}).recall.mode, 'off');
  assert.equal(resolveConfig({ recall: { mode: 'bogus', enabled: true } }, {}).recall.mode, 'auto');
  // Legacy booleans: true -> auto (explicit opt-in), false -> off.
  assert.equal(resolveConfig({ recall: { enabled: false } }, {}).recall.mode, 'off');
  assert.equal(resolveConfig({ recall: { enabled: true } }, {}).recall.mode, 'auto');
  // `enabled` stays derived from the mode for older readers.
  assert.equal(resolveConfig({ recall: { mode: 'tool' } }, {}).recall.enabled, true);
  assert.equal(resolveConfig({ recall: { mode: 'off' } }, {}).recall.enabled, false);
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
  const legacy = wrong({
    spaceId: 'old',
    actorId: 'old',
    assistantId: 'old',
    endpoint: 'old',
    rerank: false,
  });
  const config = resolveConfig(legacy, {}, root);
  assert.equal(config.spaceId, root.spaceId);
  assert.equal(config.endpoint, root.endpoint);
  assert.equal(config.actorId, root.actorId);
  assert.equal(config.assistantId, root.assistantId);
  assert.equal(config.rerank, false);
  const hosted = resolveConfig(
    legacy,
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
  assert.equal(resolveRerank({}), true);
  assert.equal(resolveRerank({}, false), false);
  assert.equal(resolveRerank({ [ENV_RERANK]: 'yes' }, false), false);
});

test('resolveConfig keeps explicit switches and clamps numbers', () => {
  const config = resolveConfig(
    {
      enabled: false,
      recall: { enabled: false, topK: 999, minScore: 9, cacheMs: -1, timeoutMs: 1 },
      tools: { enabled: false },
    },
    {},
  );
  assert.equal(config.enabled, false);
  assert.equal(config.recall.enabled, false);
  assert.equal(config.recall.topK, 50);
  assert.equal(config.recall.minScore, 1);
  assert.equal(config.recall.cacheMs, 0);
  assert.equal(config.recall.timeoutMs, 100);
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

test('no absolute machine path is baked into the sources', async () => {
  // The resolver may legitimately *find* a path on this machine; what must not
  // ship is a personal absolute path written into the code.
  const root = new URL('../../../../packages/dsh-agentarts-memory/src/', import.meta.url);
  const files: URL[] = [];
  const walk = async (directory: URL): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const entryUrl = new URL(`${entry.name}${entry.isDirectory() ? '/' : ''}`, directory);
      if (entry.isDirectory()) await walk(entryUrl);
      else if (entry.name.endsWith('.ts')) files.push(entryUrl);
    }
  };
  await walk(root);
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    assert.ok(!text.includes('/Users/'), `${file.pathname} must not contain an absolute home path`);
  }
});

test('the bundle preserves the original row ID and ships the linked documentation', async () => {
  const base = new URL('../../../../packages/dsh-agentarts-memory/', import.meta.url);
  const read = (path: string) => readFile(new URL(path, base), 'utf8');
  const patches = parse(await read('cordis.patch.yml'));
  const disabled = patches
    .filter((patch: { disabled?: boolean }) => patch.disabled)
    .map((patch: { id: string }) => patch.id);
  assert.ok(disabled.includes('dsh-agentarts-memory'));
  const [row] = patches.flatMap((patch: { insert?: unknown[] }) => patch.insert ?? []);
  const manifest = JSON.parse(await read('package.json'));
  assert.equal(row.name, manifest.name);
  assert.equal(row.id, 'dsh-agentarts-memory');
  assert.ok((await read('README.md')).includes('- id: ' + row.id));
  for (const path of ['README.md', 'CODEC.md', 'EXTRACTION.md']) {
    assert.ok(manifest.files.includes(path));
    assert.ok((await read(path)).length);
  }
});
