import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import {
  configuredDesktopStorage,
  desktopStartupConnection,
  desktopStartupStorage,
} from '../../../../packages/dsh-agentarts-memory/src/desktop-startup.js';

const cloud = { spaceId: 'test-space', endpoint: 'https://memory.example', apiKey: 'fixture' };

test('Desktop startup keeps incomplete profiles local and honors an explicit local choice', () => {
  const noEnv = () => undefined;
  assert.equal(configuredDesktopStorage({}, noEnv), 'local');
  assert.equal(configuredDesktopStorage(cloud, noEnv), 'agentarts');
  assert.equal(configuredDesktopStorage({ ...cloud, desktopSessionStorage: 'local' }, noEnv), 'local');
  assert.equal(configuredDesktopStorage({ ...cloud, endpoint: 'https://memory.example/v1' }, noEnv), 'local');
  assert.equal(configuredDesktopStorage({ ...cloud, spaceId: '  ' }, noEnv), 'local');
});

test('Desktop only samples the saved provider while its host is starting', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agentarts-desktop-startup-'));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const boot = join(dir, 'node_modules', '@deepseek-ai', 'dsh-app-boot');
  await mkdir(boot, { recursive: true });
  await writeFile(join(boot, 'index.js'), `
    exports.readProfilePatches = (_name, profile) => profile.patches
    exports.composeEntries = (layers) => layers.flat()
  `);
  const row: { id: string; config: Record<string, unknown> } = { id: 'dsh-agentarts-memory', config: cloud };
  const profile = { name: 'desktop', installAnchor: join(dir, 'package.json'), patches: [row] };
  const context = (started: boolean) => {
    const appReady = {
      onReady(listener: () => void) {
        if (started) listener();
        return () => {};
      },
    };
    return { get: (name: string) => name === 'appReady' ? appReady :
      name === 'profileContext' ? profile : undefined };
  };
  const hot = context(true);
  assert.equal(desktopStartupStorage(hot), 'local');
  const firstBoot = context(false);
  assert.equal(desktopStartupStorage(firstBoot), 'agentarts');
  const initial = {
    ...cloud, authType: 'API_KEY' as const, identityMode: 'static' as const,
    actorId: 'owner', assistantId: 'dsh', apiKeyEnv: 'AGENTARTS_TEST_KEY',
  };
  assert.equal(desktopStartupConnection(firstBoot, initial).spaceId, initial.spaceId);
  assert.equal(
    desktopStartupConnection(firstBoot, { ...initial, spaceId: 'pending-space' }).spaceId,
    initial.spaceId,
  );
  // Editing the next-boot setting cannot change the current mode on HMR.
  row.config = { ...cloud, desktopSessionStorage: 'local' };
  assert.equal(desktopStartupStorage(hot), 'local');
  assert.equal(desktopStartupStorage(firstBoot), 'agentarts');
  assert.equal(desktopStartupStorage(context(false)), 'local');
});
