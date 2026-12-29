import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { MEMORY_API_KEY_ENV } from '../../../../packages/dsh-agentarts-memory/src/shared/credential-provider.js';
import {
  desktopStartupConnection,
  desktopStartupStorage,
  resolveDesktopStorage,
} from '../../../../packages/dsh-agentarts-memory/src/desktop-startup.js';

const cloud = { spaceId: 'test-space', endpoint: 'https://memory.example', apiKey: 'fixture' };

/** Old-profile shape: endpoint and space only, the key nowhere on the row. */
const legacy = { spaceId: 'test-space', endpoint: 'https://memory.example' };

test('Desktop startup keeps incomplete profiles local and honors an explicit local choice', () => {
  const noEnv = () => undefined;
  assert.equal(resolveDesktopStorage({}, noEnv), 'local');
  assert.equal(resolveDesktopStorage(cloud, noEnv), 'agentarts');
  assert.equal(resolveDesktopStorage({ ...cloud, desktopSessionStorage: 'local' }, noEnv), 'local');
  assert.equal(resolveDesktopStorage({ ...cloud, endpoint: 'https://memory.example/v1' }, noEnv), 'local');
  assert.equal(resolveDesktopStorage({ ...cloud, spaceId: '  ' }, noEnv), 'local');
});

/**
 * Boot-shaped harness: one fake host tree whose `dsh-app-boot` composes the
 * plugin row, whose `dsh-credentials-local` parses documents the way the real
 * host package does, and a harness home holding the credentials document.
 */
async function bootHarness(rows: unknown[], credentialsDocument?: string) {
  const dir = await mkdtemp(join(tmpdir(), 'agentarts-desktop-startup-'));
  const home = join(dir, 'home');
  const boot = join(dir, 'node_modules', '@deepseek-ai', 'dsh-app-boot');
  const credentialsLocal = join(dir, 'node_modules', '@deepseek-ai', 'dsh-credentials-local');
  await mkdir(boot, { recursive: true });
  await mkdir(credentialsLocal, { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(join(boot, 'index.js'), `
    exports.readProfilePatches = (_name, profile) => profile.patches
    exports.composeEntries = (layers) => layers.flat()
  `);
  // The real host parser rejects flat documents and empty values; mirror just
  // enough of the `refs` semantics for the startup selector to consume.
  await writeFile(join(credentialsLocal, 'index.js'), `
    exports.parseCredentialsDocument = (text) => {
      const refs = new Map()
      let inRefs = false
      for (const line of text.split('\\n')) {
        if (line === 'version: 1') continue
        if (line === 'refs:') { inRefs = true; continue }
        if (!inRefs || line.startsWith('#') || line.trim() === '') continue
        const match = /^  ([A-Za-z_][A-Za-z0-9_]*): (.*)$/.exec(line)
        if (match) refs.set(match[1], match[2])
      }
      return { refs, records: new Map(), ignoredKeys: [] }
    }
  `);
  if (credentialsDocument !== undefined) {
    await writeFile(join(home, '.credentials.yaml'), credentialsDocument);
  }
  const context = (config: Record<string, unknown>, started: boolean) => {
    const profile = {
      name: 'desktop',
      installAnchor: join(dir, 'package.json'),
      home,
      patches: [{ id: 'dsh-agentarts-memory', config }],
    };
    const appReady = {
      onReady(listener: () => void) {
        if (started) listener();
        return () => {};
      },
    };
    const env = new Map<string, string>();
    return {
      env,
      ctx: {
        get: (name: string) => name === 'appReady' ? appReady :
          name === 'profileContext' ? profile :
          name === 'launchEnvironment' ? { get: (key: string) => {
            const value = env.get(key);
            return value === undefined ? undefined : { value };
          } } : undefined,
      },
    };
  };
  return { dir, context };
}

test('a legacy profile upgrades when only the credentials service holds the default key', async (t) => {
  const { dir, context } = await bootHarness(
    [legacy],
    `version: 1\nrefs:\n  ${MEMORY_API_KEY_ENV}: stored-fixture-key\n`,
  );
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  // The document is the only place the key exists: no literal, no reference
  // on the row, no environment value. Boot must still pick AgentArts.
  assert.equal(desktopStartupStorage(context(legacy, false).ctx), 'agentarts');
});

test('a legacy profile stays local when no key is configured anywhere', async (t) => {
  const { dir, context } = await bootHarness(
    [legacy],
    `version: 1\nrefs:\n  UNRELATED_OTHER_KEY: some-value\n`,
  );
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  assert.equal(desktopStartupStorage(context(legacy, false).ctx), 'local');
});

test('a legacy profile with no credentials document stays local', async (t) => {
  const { dir, context } = await bootHarness([legacy]);
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  assert.equal(desktopStartupStorage(context(legacy, false).ctx), 'local');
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

/**
 * The reverse verification for the fix: with the credentials-document probe
 * removed (the pre-fix behavior — `resolveDesktopStorage` collapsing
 * `unresolved` straight to local), the legacy-upgrade scenario must fail.
 */
test('the legacy upgrade depends on the credentials document probe', async (t) => {
  const { dir, context } = await bootHarness(
    [legacy],
    `version: 1\nrefs:\n  ${MEMORY_API_KEY_ENV}: stored-fixture-key\n`,
  );
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const { ctx } = context(legacy, false);
  // Simulate the host parser being unavailable: the probe degrades to the
  // pre-fix conservative local choice.
  const missingAnchor = { ...ctx.get('profileContext') as object, installAnchor: undefined };
  const probeless = { get: (name: string) => name === 'profileContext' ? missingAnchor :
    name === 'appReady' ? ctx.get('appReady') :
    name === 'launchEnvironment' ? ctx.get('launchEnvironment') : undefined };
  assert.equal(desktopStartupStorage(probeless as typeof ctx), 'local');
});
