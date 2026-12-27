import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

// The client half ships as a DSH client-module registration
// (window.__ModuleLoader__.load) compiled by scripts/build-client.mjs. These
// tests run the built artifact through a stub module loader, the same wire
// the browser walks: registration shape, slot injection, rendering paths,
// and the hot save mutation (every field commits without a restart).

const root = resolve(import.meta.dirname, '../../../../packages/dsh-agentarts-memory');

type Element = {
  type: unknown;
  props: Record<string, unknown> | null;
  children: unknown[];
};

/** Deep-search an element tree for the first node matching `predicate`. */
function deepFind(node: unknown, predicate: (el: Element) => boolean): Element | undefined {
  if (node === null || typeof node !== 'object') return undefined;
  if (typeof (node as Element).type !== 'undefined' && 'props' in (node as object)) {
    const el = node as Element;
    if (predicate(el)) return el;
  }
  const children = (node as Element).children;
  if (!Array.isArray(children)) return undefined;
  for (const child of children) {
    const hit = deepFind(child, predicate);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function loadRegistration() {
  const code = readFileSync(resolve(root, 'dist/client/index.js'), 'utf8');
  const loaded: Array<{ id: string; factory: (require: (id: string) => unknown) => unknown }> = [];
  (globalThis as Record<string, unknown>).window = {
    __ModuleLoader__: { load: (reg: (typeof loaded)[number]) => void loaded.push(reg) },
  };
  // A minimal stateful useState so the save flow (draft edits, async mutate)
  // can be driven end-to-end: identity is the call order, and a setter
  // synchronously re-renders through the installed rerender hook.
  const hooks: Array<{ value: unknown }> = [];
  let hooksIndex = 0;
  let rerender: () => void = () => {};
  const react = {
    createElement: (
      type: unknown,
      props: Record<string, unknown> | null,
      ...children: unknown[]
    ) => ({ type, props, children }),
    useState: <S>(initial: S): [S, (value: S) => void] => {
      const slot = hooks[hooksIndex] ?? { value: initial };
      hooks[hooksIndex] = slot;
      hooksIndex += 1;
      const setter = (value: S): void => {
        slot.value = typeof value === 'function' ? (value as (prev: S) => S)(slot.value) : value;
        rerender();
      };
      return [slot.value as S, setter];
    },
  };
  const require = (id: string): unknown => {
    if (id === 'react') return react;
    throw new Error(`unexpected module-table word: ${id}`);
  };
  new Function('require', code)(require);
  assert.equal(loaded.length, 1, 'one registration');
  return {
    registration: loaded[0]!,
    require,
    setRerender: (fn: () => void): void => {
      rerender = fn;
    },
    resetHooks: (): void => {
      hooksIndex = 0;
    },
  };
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

type Form = {
  state: {
    status: string;
    value: Record<string, unknown> | undefined;
    revision?: number;
    writable: boolean;
  };
  mutate: (ops: ReadonlyArray<unknown>, revision?: number) => Promise<boolean>;
};

type Component = (props: { view: 'summary' | 'page'; form?: Form }) => Element;

function mountComponent(): {
  component: Component;
  slot: { name: string; key: string };
  bundleSlot: { name: string; key: string };
  setRerender: (fn: () => void) => void;
  resetHooks: () => void;
} {
  const { registration, require, setRerender, resetHooks } = loadRegistration();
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
  return {
    component: row.comp,
    slot: row.opts,
    bundleSlot: bundle.opts,
    setRerender,
    resetHooks,
  };
}

test('the built registration targets this package and both config slots', () => {
  const { registration, require } = loadRegistration();
  assert.equal(registration.id, '@huaweicloud/dsh-agentarts-memory');
  const clientExports = registration.factory(require) as Exports;
  assert.deepEqual(
    [...clientExports.inject],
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
    'Space s1 · 密钥未配置',
    'all fields are volatile now, so the projection carries the coordinates',
  );
  assert.equal(
    summaryLine({ spaceId: 's1', endpoint: 'https://m.example.com', apiKey: 'k' }),
    'Space s1 · API 密钥已配置',
  );
  assert.equal(
    summaryLine({ spaceId: 's1', endpoint: 'https://m.example.com', apiKeyEnv: 'MY_KEY' }),
    'Space s1 · 凭证引用 MY_KEY',
  );
});

test('the page renders every editable field', () => {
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
  for (const key of [
    'Space ID',
    '接入点',
    '认证方式',
    '身份模式',
    '用户 ID',
    '助手 ID',
    'API Key',
    '凭证引用',
  ]) {
    assert.ok(text.includes(key), `field label ${key}`);
  }
  // Six text/password inputs and two selects (authType, identity.mode).
  assert.equal((text.match(/"type":"input"/g) ?? []).length, 6);
  assert.equal((text.match(/"type":"select"/g) ?? []).length, 2);
  // The restart guidance block is gone: every save is hot.
  assert.doesNotMatch(text, /需通过配置文件修改/);
  assert.doesNotMatch(text, /应用并重启/);
  assert.match(text, /插件尚未完成配置/);
  assert.match(text, /无需重启/);
});

test('without a form the page explains the state instead of an empty page', () => {
  const { component } = mountComponent();
  const page = component({ view: 'page', form: undefined });
  const text = JSON.stringify(page);
  assert.match(text, /配置暂不可用/);
  assert.doesNotMatch(text, /cordis\.patch\.yml/);
});

test('buildOps emits one ordered set per touched field, nested paths included', () => {
  const { registration, require } = loadRegistration();
  const { buildOps } = registration.factory(require) as Exports;
  assert.deepEqual(buildOps({}), []);
  assert.deepEqual(buildOps({ spaceId: 's1' }), [{ op: 'set', path: ['spaceId'], value: 's1' }]);
  assert.deepEqual(buildOps({ 'identity.mode': 'provider' }), [
    { op: 'set', path: ['identity', 'mode'], value: 'provider' },
  ]);
  // A field cleared back to empty is an explicit set of '' (unset semantics).
  assert.deepEqual(buildOps({ apiKeyEnv: '' }), [{ op: 'set', path: ['apiKeyEnv'], value: '' }]);
  const all = buildOps({ apiKeyEnv: 'REF', apiKey: 'k', spaceId: 's' });
  assert.deepEqual(
    all.map((op) => op.path.join('.')),
    ['spaceId', 'apiKey', 'apiKeyEnv'],
    'field order follows FIELDS',
  );
});

test('a save is one hot mutation, no restart anywhere', async () => {
  const { component, setRerender, resetHooks } = mountComponent();
  const mutateCalls: Array<[ReadonlyArray<unknown>, number | undefined]> = [];
  const form: Form = {
    state: { status: 'ready', value: { spaceId: 's1' }, revision: 7, writable: true },
    mutate: async (ops, revision) => {
      mutateCalls.push([ops, revision]);
      return true;
    },
  };
  let tree: Element;
  const render = (): Element => {
    resetHooks();
    tree = component({ view: 'page', form });
    return tree;
  };
  setRerender(render);
  render();

  // Edit the Space ID (the first input) to a new value and save.
  const spaceInput = deepFind(tree, el => el.type === 'input');
  assert.ok(spaceInput !== undefined, 'spaceId input rendered');
  (spaceInput.props!.onChange as (event: { target: { value: string } }) => void)({
    target: { value: 's2' },
  });
  const button = deepFind(tree, el => el.type === 'button');
  assert.ok(button !== undefined, 'save button rendered');
  assert.equal(button.children[0], '保存配置', 'one hot save button, no restart label');
  (button.props!.onClick as () => void)();

  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(mutateCalls.length, 1);
  assert.equal(mutateCalls[0]![1], 7, 'revision fenced');
  assert.deepEqual(mutateCalls[0]![0], [{ op: 'set', path: ['spaceId'], value: 's2' }]);
  assert.match(JSON.stringify(tree), /立即生效/);
});

test('the registration rebuilds reproducibly', () => {
  execFileSync('node', [resolve(root, 'scripts/build-client.mjs')], { stdio: 'pipe' });
  const code = readFileSync(resolve(root, 'dist/client/index.js'), 'utf8');
  assert.match(code, /window\.__ModuleLoader__\.load\(/);
  // No ESM syntax survives into the registration (esbuild's __export helper
  // name is not the keyword).
  assert.doesNotMatch(code, /(?:^|\n)\s*(?:import|export)\s/);
});
