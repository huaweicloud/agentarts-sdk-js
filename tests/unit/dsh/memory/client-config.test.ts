import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

// The client half ships as a DSH client-module registration
// (window.__ModuleLoader__.load) compiled by scripts/build-client.mjs. These
// tests run the built artifact through a stub module loader, the same wire
// the browser walks: registration shape, slot injection, rendering paths,
// and the save mutation.

const root = resolve(import.meta.dirname, '../../../../packages/dsh-agentarts-memory');

function loadRegistration() {
  const code = readFileSync(resolve(root, 'dist/client/index.js'), 'utf8');
  const loaded: Array<{ id: string; factory: (require: (id: string) => unknown) => unknown }> = [];
  (globalThis as Record<string, unknown>).window = {
    __ModuleLoader__: { load: (reg: (typeof loaded)[number]) => void loaded.push(reg) },
  };
  const react = {
    createElement: (
      type: unknown,
      props: Record<string, unknown> | null,
      ...children: unknown[]
    ) => ({ type, props, children }),
    useState: <S>(initial: S): [S, (value: S) => void] => [initial, () => {}],
  };
  const require = (id: string): unknown => {
    if (id === 'react') return react;
    throw new Error(`unexpected module-table word: ${id}`);
  };
  new Function('require', code)(require);
  assert.equal(loaded.length, 1, 'one registration');
  return { registration: loaded[0]!, require };
}

type Exports = {
  inject: readonly string[];
  apply: (ctx: unknown) => void;
  ROW_ID: string;
  ROW_CONFIG_KEY: string;
  BUNDLE_CONFIG_KEY: string;
  FIELDS: ReadonlyArray<{ key: string; type?: string }>;
  buildOps: (draft: Record<string, string>) => Array<{ op: string; path: string[]; value: string }>;
  summaryLine: (value: Record<string, unknown> | undefined) => string;
};

type Component = (props: {
  view: 'summary' | 'page';
  form?: {
    state: {
      status: string;
      value: Record<string, unknown> | undefined;
      revision?: number;
      writable: boolean;
    };
    mutate: (ops: ReadonlyArray<unknown>, revision?: number) => Promise<boolean>;
  };
}) => { type: unknown; props: Record<string, unknown> | null; children: unknown[] };

function mountComponent(): {
  component: Component;
  slot: { name: string; key: string };
  bundleSlot: { name: string; key: string };
} {
  const { registration, require } = loadRegistration();
  const clientExports = registration.factory(require) as Exports;
  const registered: Array<{ opts: { name: string; key: string }; comp: Component }> = [];
  clientExports.apply({
    slots: {
      inject: (name: string, register: () => unknown) => {
        registered.push(register() as (typeof registered)[number]);
      },
      register: (opts: { name: string; key: string }, comp: Component) => ({ opts, comp }),
    },
  });
  assert.equal(registered.length, 2, 'bundle.config and row.config both register');
  const row = registered.find(entry => entry.opts.name === 'plugins.row.config');
  const bundle = registered.find(entry => entry.opts.name === 'plugins.bundle.config');
  assert.ok(row !== undefined, 'row.config registration present');
  assert.ok(bundle !== undefined, 'bundle.config registration present');
  return { component: row.comp, slot: row.opts, bundleSlot: bundle.opts };
}

test('the built registration targets this package and both config slots', () => {
  const { registration, require } = loadRegistration();
  assert.equal(registration.id, '@huaweicloud/dsh-agentarts-memory');
  const clientExports = registration.factory(require) as Exports;
  assert.deepEqual(
    [...clientExports.inject].sort(),
    ['slots'],
    'the Loader entry must inject the slots service or ctx.slots is undefined',
  );
  assert.equal(clientExports.ROW_ID, 'dsh-agentarts-memory');
  assert.equal(
    clientExports.ROW_CONFIG_KEY,
    '@huaweicloud/dsh-agentarts-memory#dsh-agentarts-memory',
  );
  assert.equal(clientExports.BUNDLE_CONFIG_KEY, '@huaweicloud/dsh-agentarts-memory');
  const { slot, bundleSlot } = mountComponent();
  assert.equal(slot.name, 'plugins.row.config');
  assert.equal(slot.key, '@huaweicloud/dsh-agentarts-memory#dsh-agentarts-memory');
  assert.equal(bundleSlot.name, 'plugins.bundle.config');
  assert.equal(
    bundleSlot.key,
    '@huaweicloud/dsh-agentarts-memory',
    'the bundle.config cell key is the package name (ledger.bundles / openPkg.name)',
  );
});

test('the summary line reports pending and configured states', () => {
  const { registration, require } = loadRegistration();
  const { summaryLine } = registration.factory(require) as Exports;
  assert.equal(summaryLine(undefined), '');
  assert.match(summaryLine({}), /未配置/);
  assert.equal(
    summaryLine({ spaceId: 's1', endpoint: 'https://m.example.com' }),
    '密钥未配置（待配置状态：会话等待持久化服务）',
    'restart-scoped coordinates do not appear in the volatile projection',
  );
  assert.equal(summaryLine({ apiKey: 'k' }), 'API 密钥已配置');
  assert.equal(summaryLine({ apiKeyEnv: 'MY_KEY' }), '凭证引用 MY_KEY');
});

test('the page renders the live fields, the restart-scoped block and the pending hint', () => {
  const { component } = mountComponent();
  const page = component({
    view: 'page',
    form: {
      state: { status: 'ready', value: {}, revision: 1, writable: true },
      mutate: async () => true,
    },
  });
  assert.equal(page.type, 'div');
  const text = JSON.stringify(page);
  // Live fields only: the form edits the volatile key fields.
  for (const key of ['API Key', '凭证引用']) {
    assert.ok(text.includes(key), `live field label ${key}`);
  }
  // Inputs exist only for the two live fields, never for restart-scoped keys.
  assert.equal((text.match(/"type":"input"/g) ?? []).length, 2);
  assert.doesNotMatch(text, /"type":"select"/);
  // Restart-scoped coordinates render as the guidance block, not inputs.
  for (const key of ['Space ID', 'Endpoint', '认证方式', '用户 ID', '助手 ID']) {
    assert.ok(text.includes(key), `restart field label ${key}`);
  }
  assert.match(text, /需通过配置文件修改/);
  assert.match(text, /数据范围/);
  assert.match(text, /记忆按用户隔离/);
  assert.match(text, /尚无可用密钥/);
});

test('without a form the page explains the bootstrap path instead of an empty page', () => {
  const { component } = mountComponent();
  const page = component({ view: 'page', form: undefined });
  assert.match(JSON.stringify(page), /配置暂不可用/);
  assert.match(JSON.stringify(page), /cordis\.patch\.yml/);
});

test('buildOps emits one ordered set per touched live field', () => {
  const { registration, require } = loadRegistration();
  const { buildOps } = registration.factory(require) as Exports;
  assert.deepEqual(buildOps({}), []);
  // Restart-scoped keys are not form fields: they never produce operations.
  assert.deepEqual(buildOps({ spaceId: 's1' }), []);
  assert.deepEqual(buildOps({ apiKey: 'k' }), [{ op: 'set', path: ['apiKey'], value: 'k' }]);
  // A field cleared back to empty is an explicit set of '' (unset semantics).
  assert.deepEqual(buildOps({ apiKeyEnv: '' }), [{ op: 'set', path: ['apiKeyEnv'], value: '' }]);
  const both = buildOps({ apiKeyEnv: 'REF', apiKey: 'k' });
  assert.deepEqual(
    both.map((op) => op.path[0]),
    ['apiKey', 'apiKeyEnv'],
    'field order follows FIELDS',
  );
});

test('the registration rebuilds reproducibly', () => {
  execFileSync('node', [resolve(root, 'scripts/build-client.mjs')], { stdio: 'pipe' });
  const code = readFileSync(resolve(root, 'dist/client/index.js'), 'utf8');
  assert.match(code, /window\.__ModuleLoader__\.load\(/);
  // No ESM syntax survives into the registration (esbuild's __export helper
  // name is not the keyword).
  assert.doesNotMatch(code, /(?:^|\n)\s*(?:import|export)\s/);
});
