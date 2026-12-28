import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

// The client half ships as a DSH client-module registration
// (window.__ModuleLoader__.load) compiled by scripts/build-client.mjs. These
// tests run the built artifact through a stub module loader, the same wire
// the browser walks: registration shape, slot injection, rendering paths,
// and the hot save mutation (every field commits without a restart).

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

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
    useId: () => 'settings-test',
    createElement: (
      type: unknown,
      props: Record<string, unknown> | null,
      ...children: unknown[]
    ) => ({ type, props, children }),
    useSyncExternalStore: <S>(_subscribe: unknown, getSnapshot: () => S): S => getSnapshot(),
    useState: <S>(initial: S): [S, (value: S | ((previous: S) => S)) => void] => {
      const slot = hooks[hooksIndex] ?? { value: initial };
      hooks[hooksIndex] = slot;
      hooksIndex += 1;
      const setter = (value: S | ((previous: S) => S)): void => {
        slot.value =
          typeof value === 'function' ? (value as (prev: S) => S)(slot.value as S) : value;
        rerender();
      };
      return [slot.value as S, setter];
    },
  };
  const require = (id: string): unknown => {
    if (id === 'react') return react;
    if (id === '@deepseek-ai/dsh-client-ui-primitives/client')
      return { Button: 'button', Switch: 'switch' };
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
  FIELDS: ReadonlyArray<{ key: string }>;
  buildOps: (
    draft: Record<string, string | boolean | string[]>,
    stored?: Record<string, unknown>,
  ) => Array<{ op: string; path: string[]; value?: unknown }>;
  summaryLine: (value: Record<string, unknown> | undefined, t: (key: string) => string) => string;
};

type Snapshot = {
  status: 'loading' | 'ready' | 'unavailable';
  value: Record<string, unknown> | undefined;
  revision?: number;
  writable: boolean;
};

type Form = {
  getSnapshot: () => Snapshot;
  subscribe: (listener: () => void) => () => void;
  mutate: (ops: ReadonlyArray<unknown>, revision?: number) => Promise<boolean>;
};

type Slot = { name: string; key: string; locale: string; inject: () => Form };
type Component = (
  props: { view: 'summary' | 'page'; t: (key: string) => string } & Form,
) => Element;

function mountComponent(
  snapshot: Snapshot = { status: 'ready', value: {}, revision: 1, writable: true },
  mutate: Form['mutate'] = async () => true,
  savedKey = false,
  options: { listPhase?: string } = {},
) {
  const { registration, require, setRerender, resetHooks } = loadRegistration();
  const clientExports = registration.factory(require) as Exports;
  const registered: Array<{ opts: Slot; comp: Component }> = [];
  const dictionaries: Record<string, Record<string, Record<string, string>>> = {};
  const listeners = new Map<string, (...args: any[]) => void>();
  const cleanups: Array<() => void> = [];
  const refresh = vi.fn(async () => {});
  clientExports.apply({
    effect: (install: () => () => void) => {
      const cleanup = install();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
      return cleanup;
    },
    locale: {
      register: (namespace: string, copy: Record<string, Record<string, string>>) => {
        dictionaries[namespace] = copy;
        return () => {
          delete dictionaries[namespace];
        };
      },
    },
    configForms: {
      describe: () => ({
        getSnapshot: () => ({
          view: {
            namespaces: [
              { ns: 'other', secrets: [{ path: ['apiKey'], set: true }] },
              { ns: 'dsh-agentarts-memory', secrets: [{ path: ['apiKey'], set: savedKey }] },
            ],
          },
        }),
      }),
      get: (namespace: string): Form => {
        assert.equal(namespace, 'dsh-agentarts-memory');
        return { getSnapshot: () => snapshot, subscribe: () => () => {}, mutate };
      },
    },
    sessions: {
      refresh,
      list: { getSnapshot: () => ({ phase: options.listPhase ?? 'pending' }) },
    },
    remote: {
      $on: (event: string, listener: (...args: any[]) => void) => {
        listeners.set(event, listener);
        return () => {
          if (listeners.get(event) === listener) listeners.delete(event);
        };
      },
    },
    slots: {
      inject: (_name: string, register: () => unknown) => {
        registered.push(register() as (typeof registered)[number]);
      },
      register: (opts: Slot, comp: Component) => ({ opts, comp }),
    },
  });
  assert.equal(registered.length, 2, 'bundle.config and row.config both register');
  const row = registered.find((entry) => entry.opts.name === 'plugins.row.config');
  const bundle = registered.find((entry) => entry.opts.name === 'plugins.bundle.config');
  assert.ok(row !== undefined, 'row.config registration present');
  assert.ok(bundle !== undefined, 'bundle.config registration present');
  return {
    renderBundle: (locale = 'zh') =>
      bundle.comp({
        view: 'page',
        t: (key) => dictionaries[bundle.opts.locale]![locale]![key]!,
        ...bundle.opts.inject(),
      }),
    slot: row.opts,
    bundleSlot: bundle.opts,
    setRerender,
    resetHooks,
    refresh,
    emitRemote: (event: string, ...args: unknown[]) => {
      listeners.get(event)?.(...args);
    },
    dispose: () => {
      for (const cleanup of cleanups.reverse()) cleanup();
    },
  };
}

test('the built registration targets this package and both config slots', () => {
  const { registration, require } = loadRegistration();
  assert.equal(registration.id, '@huaweicloud/dsh-agentarts-memory');
  const clientExports = registration.factory(require) as Exports;
  assert.deepEqual([...clientExports.inject], ['slots', 'configForms', 'locale', 'sessions', 'remote']);
  assert.equal(clientExports.ROW_ID, 'dsh-agentarts-memory');
  assert.equal(
    clientExports.ROW_CONFIG_KEY,
    '@huaweicloud/dsh-agentarts-memory#dsh-agentarts-memory',
  );
  assert.equal(clientExports.BUNDLE_CONFIG_KEY, '@huaweicloud/dsh-agentarts-memory');
  const { slot, bundleSlot } = mountComponent();
  assert.equal(bundleSlot.inject(), slot.inject(), 'both views share the same configuration form');
  assert.equal(slot.name, 'plugins.row.config');
  assert.equal(slot.key, '@huaweicloud/dsh-agentarts-memory#dsh-agentarts-memory');
  assert.equal(bundleSlot.name, 'plugins.bundle.config');
  assert.equal(
    bundleSlot.key,
    '@huaweicloud/dsh-agentarts-memory',
    'the bundle.config cell key is the package name (ledger.bundles / openPkg.name)',
  );
});

test('the summary reports the destination without disclosing credentials', () => {
  const { registration, require } = loadRegistration();
  const { summaryLine } = registration.factory(require) as Exports;
  const t = (key: string): string =>
    ({ spaceId: 'Space ID', unconfigured: 'Setup required' })[key]!;
  assert.equal(summaryLine(undefined, t), '');
  assert.equal(summaryLine({}, t), 'Setup required');
  assert.equal(
    summaryLine({ spaceId: 's1', endpoint: 'https://m.example.com', apiKey: 'private-key' }, t),
    'Space ID · s1',
  );
});

test('the bundle page renders all fields using the injected form', () => {
  const { renderBundle } = mountComponent();
  const page = renderBundle();
  assert.equal(page.type, 'form');
  const text = JSON.stringify(page);
  for (const key of [
    '记忆库 ID',
    '接入地址',
    '认证方式',
    '用户身份',
    '用户 ID',
    '助手 ID',
    'API 密钥',
    '凭证引用',
  ]) {
    assert.ok(text.includes(key), `field label ${key}`);
  }
  for (const label of ['记忆提取', '同时从工具调用中提取记忆', '记忆召回', '何时使用记忆']) {
    assert.ok(text.includes(label), `advanced settings section ${label}`);
  }
  assert.equal(
    deepFind(page, (el) => el.type === 'input' && el.props?.type === 'number'),
    undefined,
  );
  assert.equal(
    deepFind(page, (el) => el.type === 'input' && el.props?.type === 'checkbox')?.props?.checked,
    false,
  );
  assert.ok(deepFind(page, (el) => el.type === 'select' && el.props?.name === 'recallChoice'));
  // The restart guidance block is gone: every save is hot.
  assert.doesNotMatch(text, /需通过配置文件修改/);
  assert.doesNotMatch(text, /应用并重启/);
  assert.match(text, /连接记忆库需要记忆库 ID、接入地址和认证信息/);
  assert.ok(deepFind(page, (el) => el.type === 'details'));
});

test('the bundle page explains an unavailable settings namespace', () => {
  const { renderBundle } = mountComponent({
    status: 'unavailable',
    value: undefined,
    writable: false,
  });
  const page = renderBundle();
  const text = JSON.stringify(page);
  assert.match(text, /设置暂不可用/);
  assert.doesNotMatch(text, /cordis\.patch\.yml/);
});

test('the form follows DSH language and does not render the saved key as an input value', () => {
  const { renderBundle } = mountComponent({
    status: 'ready',
    value: { apiKey: 'stored-secret' },
    writable: true,
  });
  const page = renderBundle('en');
  const password = deepFind(page, (el) => el.type === 'input' && el.props?.type === 'password');
  assert.equal(password?.props?.value, '');
  assert.match(String(password?.props?.placeholder), /Saved/);
  assert.match(JSON.stringify(page), /Advanced settings/);
  assert.doesNotMatch(JSON.stringify(page), /stored-secret/);
});

test('required fields are marked visually and for assistive technology', () => {
  const page = mountComponent().renderBundle();
  for (const name of ['spaceId', 'endpoint', 'apiKey', 'actorId', 'assistantId', 'apiKeyEnv']) {
    const required = ['spaceId', 'endpoint', 'apiKey'].includes(name);
    const field = deepFind(page, (el) => el.props?.['data-field'] === name)!;
    assert.equal(
      Boolean(deepFind(field, (el) => el.props?.name === name)?.props?.['aria-required']),
      required,
    );
    const label = deepFind(field, (el) => el.type === 'label');
    assert.equal(
      deepFind(label, (el) => el.props?.className === 'memory-required')?.children[0],
      required ? ' *' : undefined,
    );
  }
});

test('the redacted secret shows a mask on reopen, and only new input can be revealed', async () => {
  vi.stubGlobal('document', { baseURI: 'https://dsh.example/' });
  const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ ok: true }));
  vi.stubGlobal('fetch', send);
  const mutate = vi.fn(async (_ops: readonly unknown[]) => true);
  const { renderBundle, setRerender, resetHooks } = mountComponent(
    {
      status: 'ready',
      value: { spaceId: 'one', endpoint: 'https://memory.example' },
      writable: true,
    },
    mutate,
    true,
  );
  let tree = renderBundle();
  setRerender(() => {
    resetHooks();
    tree = renderBundle();
  });
  const field = (name: string) => deepFind(tree, (el) => el.props?.name === name)!.props!;
  const toggle = () => deepFind(tree, (el) => el.props?.className === 'memory-key-toggle')!.props!;
  const edit = (name: string, value: string) =>
    (field(name).onChange as (e: { currentTarget: { value: string } }) => void)({
      currentTarget: { value },
    });
  const submit = () =>
    (tree.props!.onSubmit as (e: { preventDefault(): void }) => Promise<void>)({
      preventDefault() {},
    });
  assert.match(String(field('apiKey').placeholder), /••••.*已保存/);
  assert.equal(field('apiKey').value, '');
  assert.equal(toggle().disabled, true);
  edit('spaceId', 'two');
  await submit();
  assert.equal(send.mock.calls[0][1].body, JSON.stringify({ spaceId: 'two' }));
  assert.deepEqual(mutate.mock.calls[0][0], [{ op: 'set', path: ['spaceId'], value: 'two' }]);
  edit('apiKey', 'new-test-key');
  assert.equal(field('apiKey').type, 'password');
  assert.equal(toggle().disabled, false);
  assert.equal(toggle().type, 'button');
  (toggle().onClick as () => void)();
  assert.equal(field('apiKey').type, 'text');
  assert.equal(field('apiKey').value, 'new-test-key');
  (toggle().onClick as () => void)();
  assert.equal(field('apiKey').type, 'password');
  (toggle().onClick as () => void)();
  edit('authType', 'IAM');
  edit('authType', 'API_KEY');
  assert.equal(field('apiKey').type, 'password');
  (toggle().onClick as () => void)();
  await submit();
  assert.equal(field('apiKey').type, 'password');
  assert.equal(field('apiKey').value, '');
  assert.match(String(field('apiKey').placeholder), /••••/);
  assert.doesNotMatch(JSON.stringify(tree), /new-test-key/);
  const clear = deepFind(tree, (el) => el.type === 'button' && el.children[0] === '移除密钥')!;
  (clear.props!.onClick as () => void)();
  assert.equal(field('apiKey').placeholder, undefined);
  await submit();
  assert.deepEqual(mutate.mock.calls.at(-1)![0], [{ op: 'unset', path: ['apiKey'] }]);
});

test('client caps the connection check at three seconds and never saves on timeout', async () => {
  vi.stubGlobal('document', { baseURI: 'https://dsh.example/' });
  const controller = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
  vi.stubGlobal('fetch', async () => {
    controller.abort();
    throw new Error('aborted');
  });
  const mutate = vi.fn();
  const { renderBundle, setRerender, resetHooks } = mountComponent(undefined, mutate);
  let tree = renderBundle();
  setRerender(() => {
    resetHooks();
    tree = renderBundle();
  });
  const input = deepFind(tree, (el) => el.props?.name === 'spaceId')!;
  (input.props!.onChange as (e: { currentTarget: { value: string } }) => void)({
    currentTarget: { value: 'space' },
  });
  await (tree.props!.onSubmit as (e: { preventDefault(): void }) => Promise<void>)({
    preventDefault() {},
  });
  assert.equal(timeout.mock.calls[0][0], 3000);
  assert.match(JSON.stringify(tree), /连接验证超时/);
  assert.equal(mutate.mock.calls.length, 0);
});

test('IAM explains its launch requirements and omits API-key inputs', () => {
  const { renderBundle } = mountComponent({
    status: 'ready',
    value: { authType: 'IAM' },
    writable: true,
  });
  const page = renderBundle();
  assert.match(JSON.stringify(page), /接入地址须使用 HTTPS/);
  for (const field of ['apiKey', 'apiKeyEnv']) {
    assert.equal(
      deepFind(page, (el) => el.type === 'input' && el.props?.name === field),
      undefined,
    );
  }
});

test('buildOps emits one ordered set per touched field, nested paths included', () => {
  const { registration, require } = loadRegistration();
  const { buildOps } = registration.factory(require) as Exports;
  assert.deepEqual(buildOps({}), []);
  assert.deepEqual(buildOps({ spaceId: 's1' }), [{ op: 'set', path: ['spaceId'], value: 's1' }]);
  assert.deepEqual(buildOps({ 'identity.mode': 'provider' }), [
    { op: 'set', path: ['identity', 'mode'], value: 'provider' },
  ]);
  assert.deepEqual(
    buildOps({ 'extract.enabled': false, 'extract.types': [], recallChoice: 'off' }),
    [
      { op: 'set', path: ['extract', 'enabled'], value: false },
      { op: 'set', path: ['extract', 'types'], value: [] },
      { op: 'set', path: ['memory', 'enabled'], value: false },
    ],
  );
  // A field cleared back to empty is an explicit set of '' (unset semantics).
  assert.deepEqual(buildOps({ apiKeyEnv: '' }), [{ op: 'set', path: ['apiKeyEnv'], value: '' }]);
  const all = buildOps({ apiKeyEnv: 'REF', apiKey: 'k', spaceId: 's' });
  assert.deepEqual(
    all.map((op) => op.path.join('.')),
    ['spaceId', 'apiKey', 'apiKeyEnv'],
    'field order follows FIELDS',
  );
});

test('existing YAML and environment rules project faithfully and an unrelated edit does not rewrite them', () => {
  const stored = {
    extract: { enabled: false, types: ['assistant/message'] },
    extractionEnvironment: { enabled: true, types: ['tool/result'] },
    memory: { recall: { mode: 'off', topK: 17 }, tools: { enabled: true } },
  };
  const { renderBundle } = mountComponent({ status: 'ready', value: stored, writable: true });
  const page = renderBundle();
  assert.match(JSON.stringify(page), /提取范围由宿主环境变量控制.*工具调用结果/);
  assert.doesNotMatch(JSON.stringify(page), /改用对话提取/);
  const extraction = deepFind(page, (el) => el.type === 'switch');
  assert.equal(extraction?.props?.checked, true);
  assert.equal(extraction?.props?.disabled, true);
  const recall = deepFind(page, (el) => el.type === 'select' && el.props?.name === 'recallChoice');
  assert.equal(recall?.props?.value, 'toolsOnly');

  const { registration, require } = loadRegistration();
  const { buildOps } = registration.factory(require) as Exports;
  assert.deepEqual(buildOps({ spaceId: 's2' }, stored), [
    { op: 'set', path: ['spaceId'], value: 's2' },
  ]);
  assert.deepEqual(buildOps({ recallChoice: 'auto' }, stored), [
    { op: 'set', path: ['memory', 'enabled'], value: true },
    { op: 'set', path: ['memory', 'recall', 'mode'], value: 'auto' },
  ]);
});

test('checking tool extraction writes both tool events together with the dialogue events', async () => {
  vi.stubGlobal('document', { baseURI: 'https://dsh.example/' });
  vi.stubGlobal('fetch', async () => Response.json({ ok: true }));
  const writes: unknown[] = [];
  const { renderBundle, resetHooks, setRerender } = mountComponent(
    { status: 'ready', value: {}, writable: true },
    async (ops) => {
      writes.push(...ops);
      return true;
    },
  );
  let page = renderBundle();
  setRerender(() => {
    resetHooks();
    page = renderBundle();
  });

  const checkbox = deepFind(page, (el) => el.type === 'input' && el.props?.type === 'checkbox');
  assert.ok(checkbox);
  (checkbox.props!.onChange as (event: { currentTarget: { checked: boolean } }) => void)({
    currentTarget: { checked: true },
  });
  await (page.props!.onSubmit as (event: { preventDefault(): void }) => Promise<void>)({
    preventDefault() {},
  });
  assert.deepEqual(writes, [
    {
      op: 'set',
      path: ['extract', 'types'],
      value: ['user/message', 'assistant/message', 'tool/call', 'tool/result'],
    },
  ]);
});

test('a save checks the draft before one revision-fenced mutation', async () => {
  vi.stubGlobal('document', { baseURI: 'https://dsh.example/profile/' });
  const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ ok: true }));
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch: send });
  const mutateCalls: Array<[ReadonlyArray<unknown>, number | undefined]> = [];
  const { renderBundle, setRerender, resetHooks } = mountComponent(
    {
      status: 'ready',
      value: { spaceId: 's1', endpoint: 'https://memory.example' },
      revision: 7,
      writable: true,
    },
    async (ops, revision) => {
      mutateCalls.push([ops, revision]);
      return true;
    },
  );
  let tree = renderBundle();
  setRerender(() => {
    resetHooks();
    tree = renderBundle();
  });

  // Edit the Space ID (the first input) to a new value and save.
  const spaceInput = deepFind(tree, (el) => el.type === 'input');
  assert.ok(spaceInput !== undefined, 'spaceId input rendered');
  (spaceInput.props!.onChange as (event: { currentTarget: { value: string } }) => void)({
    currentTarget: { value: 's2' },
  });
  const button = deepFind(tree, (el) => el.type === 'button' && el.props?.type === 'submit');
  assert.ok(button !== undefined, 'save button rendered');
  assert.equal(button.children[0], '保存设置');
  await (tree.props!.onSubmit as (event: { preventDefault(): void }) => Promise<void>)({
    preventDefault() {},
  });
  assert.equal(send.mock.calls.length, 1);
  assert.equal(send.mock.calls[0][0], 'https://dsh.example/profile/api/dsh-agentarts-memory/check');
  const init = send.mock.calls[0][1];
  assert.equal(init.body, JSON.stringify({ spaceId: 's2' }));
  assert.equal(mutateCalls.length, 1);
  assert.equal(mutateCalls[0]![1], 7, 'revision fenced');
  assert.deepEqual(mutateCalls[0]![0], [{ op: 'set', path: ['spaceId'], value: 's2' }]);
  assert.match(JSON.stringify(tree), /已验证会话列表可读，设置已保存/);
});

test('failed checks keep the draft, never mutate and never display raw errors', async () => {
  vi.stubGlobal('document', { baseURI: 'https://dsh.example/' });
  const send = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ error: 'missingEndpoint' }))
    .mockResolvedValueOnce(Response.json({ error: 'accessDenied' }))
    .mockRejectedValueOnce(new Error('private-detail'));
  vi.stubGlobal('fetch', send);
  const mutate = vi.fn();
  const { renderBundle, setRerender, resetHooks } = mountComponent(undefined, mutate);
  let tree = renderBundle();
  setRerender(() => {
    resetHooks();
    tree = renderBundle();
  });
  const edit = (name: string, value: string) => {
    const input = deepFind(tree, (el) => el.props?.name === name)!;
    (input.props!.onChange as (event: { currentTarget: { value: string } }) => void)({
      currentTarget: { value },
    });
  };
  const submit = async () => {
    await (tree.props!.onSubmit as (event: { preventDefault(): void }) => Promise<void>)({
      preventDefault() {},
    });
  };
  edit('spaceId', 'draft-space');
  edit('apiKey', 'draft-key');
  await submit();
  assert.match(JSON.stringify(tree), /请填写接入地址/);
  edit('endpoint', 'https://test.example');
  await submit();
  assert.match(JSON.stringify(tree), /访问被拒绝/);
  assert.equal(deepFind(tree, (el) => el.props?.name === 'apiKey')?.props?.value, 'draft-key');
  await submit();
  assert.doesNotMatch(JSON.stringify(tree), /private-detail/);
  assert.match(JSON.stringify(tree), /无法连接 DSH/);
  assert.equal(mutate.mock.calls.length, 0);
});

test('a hot-loaded client refreshes a session list that already settled', async () => {
  vi.useFakeTimers();
  const { refresh, dispose } = mountComponent(undefined, undefined, false, { listPhase: 'ready' });
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(refresh.mock.calls.length, 1, 'ready list is reloaded once');
  await vi.advanceTimersByTimeAsync(5_000);
  assert.equal(refresh.mock.calls.length, 1, 'no further refresh without a change event');
  dispose();
});

test('plugin changes and this plugin settings save reload the session list', async () => {
  vi.useFakeTimers();
  const { refresh, emitRemote, dispose } = mountComponent();
  assert.equal(refresh.mock.calls.length, 0, 'pending initial list fetches the current backend');

  emitRemote('settings/document-updated', 'other-plugin', 1);
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(refresh.mock.calls.length, 0, 'another namespace does not reload sessions');

  emitRemote('settings/document-updated', 'dsh-agentarts-memory', 2);
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(refresh.mock.calls.length, 1, 'config save refreshes immediately');
  await vi.advanceTimersByTimeAsync(1_200);
  assert.equal(refresh.mock.calls.length, 2, 'delayed retry covers asynchronous persistence wiring');

  emitRemote('plugin-manager/changed', { reason: 'install' });
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(refresh.mock.calls.length, 3, 'install/enable announces the replacement backend');

  dispose();
  emitRemote('plugin-manager/changed', { reason: 'remove' });
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(refresh.mock.calls.length, 3, 'disposed client stops listening');
});

test('a failed host session-list refresh is contained', async () => {
  vi.useFakeTimers();
  const { refresh, emitRemote, dispose } = mountComponent();
  refresh.mockRejectedValueOnce(new Error('offline'));
  emitRemote('plugin-manager/changed', { reason: 'install' });
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(refresh.mock.calls.length, 1);
  dispose();
});

test('the registration rebuilds reproducibly', () => {
  execFileSync('node', [resolve(root, 'scripts/build-client.mjs')], { stdio: 'pipe' });
  const code = readFileSync(resolve(root, 'dist/client/index.js'), 'utf8');
  assert.match(code, /window\.__ModuleLoader__\.load\(/);
  // No ESM syntax survives into the registration (esbuild's __export helper
  // name is not the keyword).
  assert.doesNotMatch(code, /(?:^|\n)\s*(?:import|export)\s/);
});
