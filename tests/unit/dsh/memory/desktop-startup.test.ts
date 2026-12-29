import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { apply, Config, type DshConfig } from '../../../../packages/dsh-agentarts-memory/src/index.js';
import { makeCtx } from './plugin-fixture.js';
import { MEMORY_API_KEY_ENV } from '../../../../packages/dsh-agentarts-memory/src/shared/credential-provider.js';
import {
  classifiedDesktopStorage,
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
 * plugin row, whose `dsh-credentials-local` parses documents and resolves the
 * document location the way the real host package does, whose
 * `cordis-plugin-loader` evaluates `!!js` nodes the way the real loader does,
 * and a harness home holding the credentials document.
 */
async function bootHarness(
  rows: unknown[],
  credentialsDocument?: string,
) {
  const dir = await mkdtemp(join(tmpdir(), 'agentarts-desktop-startup-'));
  const home = join(dir, 'home');
  const boot = join(dir, 'node_modules', '@deepseek-ai', 'dsh-app-boot');
  const credentialsLocal = join(dir, 'node_modules', '@deepseek-ai', 'dsh-credentials-local');
  const pluginLoader = join(dir, 'node_modules', '@deepseek-ai', 'cordis-plugin-loader');
  await mkdir(boot, { recursive: true });
  await mkdir(credentialsLocal, { recursive: true });
  await mkdir(pluginLoader, { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(join(boot, 'index.js'), `
    exports.readProfilePatches = (_name, profile) => profile.patches
    exports.composeEntries = (layers) => layers.flat()
  `);
  // The real host parser rejects flat documents and empty values; mirror just
  // enough of the `refs` semantics for the startup selector to consume, and
  // enough of resolveSpec's precedence for the probe to land on the file the
  // mounted provider will read. Relative paths resolve against the module's
  // own directory so the test tree is self-contained.
  await writeFile(join(credentialsLocal, 'index.js'), `
    const nodePath = require('node:path')
    const here = __dirname
    exports.resolveSpec = (config) => ({
      filename: nodePath.resolve(here, config.path
        ?? nodePath.join(config.dshHome ?? nodePath.join(require('node:os').homedir(), '.dsh'), '.credentials.yaml')),
      watch: config.watch ?? true,
      debounceMs: config.debounceMs ?? 100,
    })
    exports.reads = []
    exports.parseCredentialsDocument = (text, filename) => {
      exports.reads.push(filename)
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
  // The real loader keeps raw `!!js` nodes in entry options and evaluates them
  // on mount through `evaluate`; mirror that exact evaluation so the probe's
  // own interpolation resolves the same values the host would.
  await writeFile(join(pluginLoader, 'index.js'), `
    const evaluate = new Function('ctx', 'expr', 'with (ctx) { return eval(expr) }')
    exports.interpolate = (ctx, value) => {
      if (value && typeof value === 'object' && typeof value.__jsExpr === 'string') {
        return evaluate(ctx, value.__jsExpr)
      }
      return value
    }
  `);
  // Same guard as the integration harness: a generated stub that fails to
  // parse would collapse into the probe's catch and quietly fake "local".
  execFileSync(process.execPath, ['--check', join(credentialsLocal, 'index.js')]);
  execFileSync(process.execPath, ['--check', join(pluginLoader, 'index.js')]);
  const patches = rows.map(r => (r as { id?: string }).id === undefined
    ? { id: 'dsh-agentarts-memory', config: r } : r);
  if (credentialsDocument !== undefined) {
    await writeFile(join(home, '.credentials.yaml'), credentialsDocument);
  }
  const context = (config: Record<string, unknown>, started: boolean) => {
    const profile = {
      name: 'desktop',
      installAnchor: join(dir, 'package.json'),
      home,
      patches,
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
  return { dir, home, context };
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

test('a schema-filled default reference alone does not activate the cloud', () => {
  const noEnv = () => undefined;
  // What the settings page sees when the user never touched apiKeyEnv: the
  // schema fills in the default reference. That alone must stay unresolved
  // (the credential store decides), not read as an explicit activation.
  assert.equal(
    classifiedDesktopStorage({ ...legacy, apiKeyEnv: MEMORY_API_KEY_ENV }, noEnv),
    'unresolved',
  );
  // A reference that differs from the default was written deliberately.
  assert.equal(
    classifiedDesktopStorage({ ...legacy, apiKeyEnv: 'CUSTOM_AGENTARTS_KEY' }, noEnv),
    'agentarts',
  );
});

test('a stale invalid reference stays inert beside IAM or a literal key', () => {
  const noEnv = () => undefined;
  // The effective key source decides, mirroring the settings semantics: IAM
  // never consults the reference, and a literal key authenticates by itself.
  assert.equal(
    classifiedDesktopStorage({ ...legacy, authType: 'IAM', apiKeyEnv: 'not a ref' }, noEnv),
    'agentarts',
  );
  assert.equal(
    classifiedDesktopStorage({ ...legacy, apiKey: 'literal-stub-key' }, noEnv),
    'agentarts',
  );
  // Without a shadowing source the malformed name cannot reach a credential
  // store: the profile stays local instead of disabling JSONL against a key
  // it can never read.
  assert.equal(
    classifiedDesktopStorage({ ...legacy, apiKeyEnv: 'not a ref' }, noEnv),
    'local',
  );
});

test('a host-custom credentials path decides, not the default document', async (t) => {
  const defaultDoc = `version: 1\nrefs:\n  ${MEMORY_API_KEY_ENV}: default-file-{{SECRET_7sn9yc7x}}key\n`;
  const customDoc = `version: 1\nrefs:\n  UNRELATED_KEY: other-{{SECRET_7sn9yc7x}}value\n`;
  const { dir, context } = await bootHarness(
    [{ id: 'credentials', config: { path: '../../../custom-credentials.yaml' } }, legacy],
    defaultDoc,
  );
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'custom-credentials.yaml'), customDoc);
  const { ctx } = context(legacy, false);
  // The default document holds the key but the provider reads the custom
  // file, which does not: the selector must agree with the provider and
  // stay local instead of disabling JSONL with no usable key.
  assert.equal(desktopStartupStorage(ctx), 'local');
});

test('a key stored only in the host-custom credentials path upgrades to cloud', async (t) => {
  const customDoc = `version: 1\nrefs:\n  ${MEMORY_API_KEY_ENV}: custom-file-{{SECRET_j2dw4qnb}}key\n`;
  const { dir, context } = await bootHarness(
    [{ id: 'credentials', config: { path: '../../../custom-credentials.yaml' } }, legacy],
  );
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'custom-credentials.yaml'), customDoc);
  const { ctx } = context(legacy, false);
  // No default document exists at all; only the custom path holds the key.
  assert.equal(desktopStartupStorage(ctx), 'agentarts');
});

test('a custom dshHome decides the document location', async (t) => {
  const customDoc = `version: 1\nrefs:\n  ${MEMORY_API_KEY_ENV}: other-home-{{SECRET_k5vrm3hq}}key\n`;
  const { dir, context } = await bootHarness(
    [{ id: 'credentials', config: { dshHome: '../../../custom-home' } }, legacy],
  );
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'custom-home'), { recursive: true });
  await writeFile(join(dir, 'custom-home', '.credentials.yaml'), customDoc);
  const { ctx } = context(legacy, false);
  assert.equal(desktopStartupStorage(ctx), 'agentarts');
});

test('a credentials entry nested in an enabled group decides, not the default document', async (t) => {
  const defaultDoc = `version: 1\nrefs:\n  ${MEMORY_API_KEY_ENV}: default-file-{{SECRET_m4xr8wq1}}key\n`;
  const groupDoc = `version: 1\nrefs:\n  UNRELATED_KEY: grouped-{{SECRET_m4xr8wq1}}value\n`;
  const { dir, context } = await bootHarness(
    [{
      id: 'session-services',
      group: true,
      config: [
        { id: 'credentials', config: { path: '../../../group-credentials.yaml' } },
        { id: 'session-persistence-jsonl', config: {} },
      ],
    }, legacy],
    defaultDoc,
  );
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'group-credentials.yaml'), groupDoc);
  const { ctx } = context(legacy, false);
  // The group's credentials entry points at a keyless file while the default
  // document holds the key: the selector must follow the entry that actually
  // mounts and stay local, not disable JSONL against a key it cannot read.
  assert.equal(desktopStartupStorage(ctx), 'local');
});

test('a key stored only in a grouped credentials entry upgrades to cloud', async (t) => {
  const groupDoc = `version: 1\nrefs:\n  ${MEMORY_API_KEY_ENV}: grouped-{{SECRET_n6ys2vpk}}key\n`;
  const { dir, context } = await bootHarness(
    [{
      id: 'session-services',
      group: true,
      config: [{ id: 'credentials', config: { path: '../../../group-credentials.yaml' } }],
    }, legacy],
  );
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'group-credentials.yaml'), groupDoc);
  const { ctx } = context(legacy, false);
  // No default document exists; only the grouped entry's file holds the key.
  assert.equal(desktopStartupStorage(ctx), 'agentarts');
});

test('a credentials entry inside a disabled group is ignored', async (t) => {
  const defaultDoc = `version: 1\nrefs:\n  ${MEMORY_API_KEY_ENV}: default-file-{{SECRET_p8zt3rql}}key\n`;
  const groupDoc = `version: 1\nrefs:\n  UNRELATED_KEY: grouped-{{SECRET_p8zt3rql}}value\n`;
  const { dir, context } = await bootHarness(
    [{
      id: 'session-services',
      group: true,
      disabled: true,
      config: [{ id: 'credentials', config: { path: '../../../group-credentials.yaml' } }],
    }, legacy],
    defaultDoc,
  );
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'group-credentials.yaml'), groupDoc);
  const { ctx } = context(legacy, false);
  // A disabled group mounts nothing, so its credentials entry cannot relocate
  // the document: the default file decides and the profile upgrades.
  assert.equal(desktopStartupStorage(ctx), 'agentarts');
});

test('a !!js path expression decides the document location', async (t) => {
  const defaultDoc = `version: 1\nrefs:\n  ${MEMORY_API_KEY_ENV}: default-file-{{SECRET_q1au6wsm}}key\n`;
  const altDoc = `version: 1\nrefs:\n  UNRELATED_KEY: alt-{{SECRET_q1au6wsm}}value\n`;
  const { dir, home, context } = await bootHarness(
    [{
      id: 'credentials',
      config: { path: { __jsExpr: 'ctx.get("profileContext").home + "/alt-credentials.yaml"' } },
    }, legacy],
    defaultDoc,
  );
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(home, 'alt-credentials.yaml'), altDoc);
  const { ctx } = context(legacy, false);
  // The raw row keeps the expression node; the probe must evaluate it through
  // the host's interpolate and read the alt file (keyless) rather than the
  // default document (keyed).
  assert.equal(desktopStartupStorage(ctx), 'local');
});

test('a key stored only behind a !!js path expression upgrades to cloud', async (t) => {
  const altDoc = `version: 1\nrefs:\n  ${MEMORY_API_KEY_ENV}: alt-{{SECRET_r3bv7xtn}}key\n`;
  const { dir, home, context } = await bootHarness(
    [{
      id: 'credentials',
      config: { path: { __jsExpr: 'ctx.get("profileContext").home + "/alt-credentials.yaml"' } },
    }, legacy],
  );
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(home, 'alt-credentials.yaml'), altDoc);
  const { ctx } = context(legacy, false);
  // No default document exists; only the expression-resolved file holds the key.
  assert.equal(desktopStartupStorage(ctx), 'agentarts');
});

test('Desktop only samples the saved provider while its host is starting', async (t) => {
  const row: { id: string; config: Record<string, unknown> } = { id: 'dsh-agentarts-memory', config: cloud };
  const boot = await bootHarness([row]);
  t.onTestFinished(() => rm(boot.dir, { recursive: true, force: true }));
  const context = (started: boolean) => boot.context(row.config, started).ctx;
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


test.each([
  ['missing', undefined],
  ['unrelated', 'version: 1\nrefs:\n  UNRELATED_KEY: value\n'],
  ['configured', 'version: 1\nrefs:\n  ' + MEMORY_API_KEY_ENV + ': value\n'],
] as const)('startup and the settings mirror agree for a %s credential document', async (kind, doc) => {
  const boot = await bootHarness([legacy], doc);
  try {
    const expected = kind === 'configured' ? 'agentarts' : 'local';
    for (const started of [false, true]) {
      const services = boot.context(legacy, started).ctx;
      const { ctx, log } = makeCtx({
        profileContext: services.get('profileContext'),
        appReady: services.get('appReady'),
      });
      const config = Config(legacy) as DshConfig;
      let status: unknown;
      Object.assign(config, { desktopStorageStatus: {
        get: () => status,
        [Symbol.for('cosmokit.volatile.write')]: (value: unknown) => { status = value; },
      } });
      await apply(ctx, config);
      const current = started ? 'local' : expected;
      assert.deepEqual(status, { current, restartRequired: current !== expected });
      assert.equal(Boolean(log.journal), current === 'agentarts');
    }
    if (doc) {
      const local = createRequire(join(boot.dir, 'package.json'))('@deepseek-ai/dsh-credentials-local');
      assert.ok(local.reads.length >= 3);
      assert.ok(local.reads.every((file: string) => file === join(boot.home, '.credentials.yaml')));
    }
  } finally {
    await rm(boot.dir, { recursive: true, force: true });
  }
});
