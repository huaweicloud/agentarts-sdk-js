import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import {
  CLIENT_TIMEOUT_MS,
  CHECK_TIMEOUT_MS,
} from '../../../../packages/dsh-agentarts-memory/src/shared/connection-check.js';

// The client half ships as a DSH client-module registration
// (window.__ModuleLoader__.load) compiled by scripts/build-client.mjs. These
// tests run the built artifact through a stub module loader, the same wire
// the browser walks: registration shape, slot injection, rendering paths,
// and the settings save mutation.

const mountedClients = new Set<() => void>();

afterEach(() => {
  for (const dispose of mountedClients) dispose();
  vi.restoreAllMocks();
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
    useMemo: <S>(factory: () => S): S => factory(),
    useSyncExternalStore: <S>(_subscribe: unknown, getSnapshot: () => S): S => getSnapshot(),
    useRef: <S>(initial: S) => ({ current: initial }),
    useEffect: (_effect: () => unknown) => {}, // eslint-disable-line @typescript-eslint/no-empty-function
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
    if (id === 'react-dom') return { createPortal: (node: unknown) => node };
    if (id === '@deepseek-ai/dsh-client-ui-primitives/client')
      return {
        Button: 'button',
        Switch: 'switch',
        MarkdownText: 'markdown-text',
        IconWarningOutlineRegular: 'warning-icon',
        // A Tooltip stand-in shaped like the rc.1 primitive's contract: a
        // callable component (the layer probes typeof === 'function'), with
        // a `$$tooltip` marker so tree assertions can find the element the
        // test react's createElement produced (the real primitive is a
        // function component; createElement stores it as the element type
        // and never calls it here).
        Tooltip: Object.assign(
          (tooltipProps: { label: string; openOnClick?: boolean; portal?: boolean }) => ({
            type: 'tooltip',
            props: {
              label: tooltipProps.label,
              openOnClick: tooltipProps.openOnClick,
              portal: tooltipProps.portal,
            },
          }),
          { $$tooltip: true },
        ),
      };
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
  apply: (ctx: unknown, config?: { desktopStorageStatus?: { get(): unknown } }) => void;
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
  options: {
    /** When set, replaces the plain refresh spy with a DSH-shaped manager. */
    sessions?: { refresh: () => Promise<void> };
  } = {},
) {
  const { registration, require, setRerender, resetHooks } = loadRegistration();
  const clientExports = registration.factory(require) as Exports;
  const registered: Array<{ opts: Slot; comp: Component }> = [];
  const dictionaries: Record<string, Record<string, Record<string, string>>> = {};
  const subscribers = new Set<() => void>();
  const listeners = new Map<string, (...args: any[]) => void>();
  const cleanups: Array<() => void> = [];
  const dispose = () => {
    mountedClients.delete(dispose);
    while (cleanups.length > 0) cleanups.pop()!();
  };
  mountedClients.add(dispose);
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
        return {
          getSnapshot: () => snapshot,
          subscribe(listener) {
            subscribers.add(listener);
            return () => subscribers.delete(listener);
          },
          mutate,
        };
      },
    },
    sessions: options.sessions ?? { refresh },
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
  assert.equal(registered.length, 3, 'bundle.config, row.config and the sidebar warning register');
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
    storageFault: registered.find((entry) => entry.opts.name === 'sidebar.session.action') as
      | {
          opts: { name: string; id?: string };
          comp: (props: { wide?: boolean; children?: unknown }) => Element | null;
        }
      | undefined,
    update(value: Record<string, unknown>) {
      snapshot.value = { ...snapshot.value, ...value };
      for (const listener of subscribers) listener();
    },
    emitRemote: (event: string, ...args: unknown[]) => {
      listeners.get(event)?.(...args);
    },
    dispose,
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
  for (const label of ['记忆提取', '允许从工具调用中提取记忆', '记忆召回', '何时使用记忆', '会话身份']) {
    assert.ok(text.includes(label), `advanced settings section ${label}`);
  }
  const connectionRows = page.children.filter((el) => ['spaceId', 'endpoint'].includes(
    String((el as Element | null)?.props?.['data-field']),
  )) as Element[];
  assert.deepEqual(connectionRows.map((el) => el.props?.['data-field']), ['spaceId', 'endpoint']);
  const authentication = deepFind(page, (el) => el.props?.role === 'group' && el.props?.['aria-label'] === '认证');
  assert.deepEqual(
    (authentication?.children as Element[] | undefined)?.map((el) => el.props?.['data-field']),
    ['authType', 'apiKey', 'apiKeyEnv'],
  );
  assert.doesNotMatch(text, /记忆库连接|凭证与会话身份/);
  assert.equal(
    deepFind(page, (el) => el.type === 'input' && el.props?.type === 'number'),
    undefined,
  );
  assert.equal(
    deepFind(page, (el) => el.type === 'input' && el.props?.type === 'checkbox'),
    undefined,
  );
  const toolsSwitch = deepFind(page, (el) => el.type === 'switch' && el.props?.label === '允许从工具调用中提取记忆');
  assert.equal(toolsSwitch?.props?.checked, false);
  assert.ok(deepFind(page, (el) => el.type === 'select' && el.props?.name === 'recallChoice'));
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
      deepFind(label, (el) => el.type === 'span' && el.props?.['aria-hidden'] === true)?.children[0],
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
  const toggle = () => deepFind(tree, (el) =>
    el.type === 'button' && el.props?.['aria-controls'] === field('apiKey').id,
  );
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
  assert.equal(toggle()?.props?.disabled, true);
  edit('spaceId', 'two');
  await submit();
  // The effect's readiness probe may also use this transport; the save's
  // check call is the one carrying the draft body.
  const checkCall = send.mock.calls.find((call) =>
    String(call[0]).endsWith('/api/dsh-agentarts-memory/check'),
  )!;
  assert.ok(checkCall, 'the save sent one connection check');
  assert.equal(checkCall[1].body, JSON.stringify({ spaceId: 'two' }));
  assert.deepEqual(mutate.mock.calls[0][0], [{ op: 'set', path: ['spaceId'], value: 'two' }]);
  edit('apiKey', 'new-test-key');
  assert.equal(field('apiKey').type, 'password');
  assert.equal(toggle()?.props?.disabled, false);
  assert.equal(toggle()?.props?.type, 'button');
  (toggle()!.props!.onClick as () => void)();
  assert.equal(field('apiKey').type, 'text');
  assert.equal(field('apiKey').value, 'new-test-key');
  (toggle()!.props!.onClick as () => void)();
  assert.equal(field('apiKey').type, 'password');
  (toggle()!.props!.onClick as () => void)();
  edit('authType', 'IAM');
  edit('authType', 'API_KEY');
  assert.equal(field('apiKey').type, 'password');
  (toggle()!.props!.onClick as () => void)();
  await submit();
  assert.equal(field('apiKey').type, 'password');
  assert.equal(field('apiKey').value, '');
  assert.match(String(field('apiKey').placeholder), /••••/);
  assert.doesNotMatch(JSON.stringify(tree), /new-test-key/);
  edit('apiKey', 'discarded-test-key');
  edit('apiKey', '');
  assert.match(String(field('apiKey').placeholder), /••••.*已保存/);
  assert.equal(deepFind(tree, (el) => el.props?.type === 'submit')?.props?.disabled, true);
  const click = (label: string) => {
    const button = deepFind(tree, (el) => el.type === 'button' && el.children[0] === label)!;
    (button.props!.onClick as () => void)();
  };
  click('移除密钥');
  assert.equal(field('apiKey').placeholder, undefined);
  assert.match(JSON.stringify(tree), /保存后将移除已存储的密钥/);
  click('撤销移除');
  assert.match(String(field('apiKey').placeholder), /••••.*已保存/);
  const saveButton = deepFind(tree, (el) => el.props?.type === 'submit')!;
  assert.equal(saveButton.props?.disabled, true);
  click('移除密钥');
  await submit();
  assert.deepEqual(mutate.mock.calls.at(-1)![0], [{ op: 'unset', path: ['apiKey'] }]);
});

test('the client outlives the server budget so a late result never dangles', async () => {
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
  // The client budget (CHECK_TIMEOUT_MS + cleanup window) must strictly exceed
  // the server's, so the host can always answer or clean up inside our signal.
  assert.ok(
    timeout.mock.calls.some((call) => call[0] === CLIENT_TIMEOUT_MS),
    'the check uses the client-side budget',
  );
  assert.ok(CLIENT_TIMEOUT_MS > CHECK_TIMEOUT_MS, 'client budget exceeds the server budget');
  assert.match(JSON.stringify(tree), /连接验证超时/);
  assert.equal(mutate.mock.calls.length, 0);
});

test('Desktop stages cloud activation in the validated settings save and prompts to restart', async () => {
  vi.stubGlobal('dshDesktop', { protocolVersion: 1 });
  vi.stubGlobal('document', { baseURI: 'https://dsh.example/' });
  const check = vi.fn(async (url: string, _init: RequestInit) =>
    String(url).endsWith('/api/dsh-agentarts-memory/status')
      ? Response.json({ ok: true, ready: true })
      : Response.json({ ok: true }),
  );
  vi.stubGlobal('fetch', check);
  const snapshot: Snapshot = {
    status: 'ready',
    value: { desktopStorageStatus: { current: 'local', restartRequired: false } },
    revision: 7,
    writable: true,
  };
  const mutate = vi.fn(async () => {
    snapshot.revision = 8;
    snapshot.value = { desktopStorageStatus: { current: 'local', restartRequired: true } };
    return true;
  });
  const { renderBundle, setRerender, resetHooks, refresh, emitRemote, dispose } = mountComponent(
    snapshot,
    mutate,
  );
  let tree = renderBundle();
  setRerender(() => {
    resetHooks();
    tree = renderBundle();
  });
  const edit = (name: string, value: string) => {
    const field = deepFind(tree, el => el.props?.name === name)!;
    (field.props!.onChange as (event: { currentTarget: { value: string } }) => void)({
      currentTarget: { value },
    });
  };
  const submit = () => (tree.props!.onSubmit as (event: { preventDefault(): void }) => Promise<void>)({
    preventDefault() {},
  });
  const restartNotice = () => deepFind(tree, el => el.props?.['data-restart-pending'] === '');
  assert.equal(restartNotice(), undefined);
  assert.doesNotMatch(JSON.stringify(tree), /当前仍使用|重启后的存储方式/);
  edit('spaceId', 'test-space');
  edit('endpoint', 'https://memory.example');
  edit('apiKey', 'fixture');
  assert.equal(restartNotice(), undefined);
  await submit();
  // The storage-fault watch reads the status route too; count only check calls.
  const checkCalls = check.mock.calls.filter(
    (call) => !String(call[0]).endsWith('/api/dsh-agentarts-memory/status'),
  );
  assert.equal(checkCalls.length, 1);
  assert.deepEqual(mutate.mock.calls[0], [[
    { op: 'set', path: ['spaceId'], value: 'test-space' },
    { op: 'set', path: ['endpoint'], value: 'https://memory.example' },
    { op: 'set', path: ['apiKey'], value: 'fixture' },
    { op: 'set', path: ['desktopSessionStorage'], value: 'agentarts' },
  ], 7]);
  assert.deepEqual(JSON.parse(String(checkCalls[0]![1].body)), {
    spaceId: 'test-space', endpoint: 'https://memory.example', apiKey: 'fixture', desktopSessionStorage: 'agentarts',
  });
  const notice = restartNotice();
  assert.equal(notice?.props?.role, 'status');
  assert.ok(deepFind(notice, el => el.type === 'warning-icon'));
  assert.match(JSON.stringify(notice), /当前仍使用本地存储。请完全退出并重新打开 DSH Desktop/);
  const storage = deepFind(tree, el => el.props?.name === 'desktopSessionStorage');
  assert.equal(storage?.props?.['aria-describedby'], notice?.props?.id);
  assert.equal(JSON.stringify(tree).match(/完全退出并重新打开 DSH Desktop/g)?.length, 1);
  emitRemote('settings/document-updated', 'dsh-agentarts-memory', 8);
  assert.equal(refresh.mock.calls.length, 0);
  snapshot.revision = 9;
  snapshot.value = { desktopStorageStatus: { current: 'agentarts', restartRequired: false } };
  resetHooks();
  tree = renderBundle();
  assert.equal(restartNotice(), undefined);
  assert.doesNotMatch(JSON.stringify(tree), /当前仍使用|完全退出并重新打开 DSH Desktop/);
  dispose();
});

test('Desktop shows one localized restart notice when reopening settings with changes pending', () => {
  const { renderBundle } = mountComponent({
    status: 'ready',
    value: {
      desktopSessionStorage: 'local',
      desktopStorageStatus: { current: 'agentarts', restartRequired: true },
    },
    writable: true,
  });
  const page = renderBundle('en');
  const notice = deepFind(page, el => el.props?.['data-restart-pending'] === '');
  assert.match(JSON.stringify(notice), /AgentArts is still in use. Fully quit and reopen DSH Desktop/);
  const label = deepFind(page, el => el.type === 'label' && el.children[0] === 'Session storage method');
  assert.ok(label);
  assert.doesNotMatch(JSON.stringify(page), /Storage after restart|Currently using/);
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

test('dynamic session identity explains its dependency and links to the GitHub project', () => {
  const { renderBundle, resetHooks, setRerender } = mountComponent();
  let page = renderBundle();
  setRerender(() => {
    resetHooks();
    page = renderBundle();
  });
  const field = (name: string) => deepFind(page, (el) => el.props?.name === name);
  const reference = () => deepFind(page, (el) => el.type === 'a');
  const changeIdentity = (value: string) => {
    (field('identity.mode')?.props?.onChange as (event: { currentTarget: { value: string } }) => void)({
      currentTarget: { value },
    });
  };

  assert.ok(field('actorId'));
  assert.equal(reference(), undefined);
  changeIdentity('provider');
  assert.equal(field('actorId'), undefined);
  assert.ok(field('assistantId'));
  const hintId = field('identity.mode')?.props?.['aria-describedby'];
  assert.ok(hintId);
  const hint = deepFind(page, (el) => el.props?.id === hintId);
  assert.match(JSON.stringify(hint), /依赖 memoryIdentity 服务，请参考/);
  assert.equal(reference()?.props?.href, 'https://github.com/huaweicloud/agentarts-sdk-js');
  assert.match(JSON.stringify(field('identity.mode')), /动态解析/);
  changeIdentity('static');
  assert.ok(field('actorId'));
  assert.equal(reference(), undefined);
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
  // Clearing an unset reference back to empty is a no-op, not an explicit ''.
  assert.deepEqual(buildOps({ apiKeyEnv: '' }), []);
  // Clearing a SET reference to empty is an explicit '' (unset semantics).
  assert.deepEqual(buildOps({ apiKeyEnv: '' }, { apiKeyEnv: 'REF' }), [
    { op: 'set', path: ['apiKeyEnv'], value: '' },
  ]);
  // Re-typing the stored value is a no-op: the save must not rewrite it.
  assert.deepEqual(buildOps({ spaceId: 'same', endpoint: 'https://e.example' }, {
    spaceId: 'same', endpoint: 'https://e.example',
  }), []);
  const all = buildOps({ apiKeyEnv: 'REF', apiKey: 'k', spaceId: 's' });
  assert.deepEqual(
    all.map((op) => op.path.join('.')),
    ['spaceId', 'apiKey', 'apiKeyEnv'],
    'field order follows FIELDS',
  );
});

// A control hidden by the final authType or identity mode never submits: its
// draft (or staged removal) waits until the user makes it visible again.
test('buildOps drops drafts of fields hidden by the final authType or identity mode', () => {
  const { registration, require } = loadRegistration();
  const { buildOps } = registration.factory(require) as Exports;
  // Typing a key, then switching to IAM: the hidden draft is not submitted.
  assert.deepEqual(buildOps({ apiKey: 'typed-secret', authType: 'IAM' }), [
    { op: 'set', path: ['authType'], value: 'IAM' },
  ]);
  // A staged key removal under IAM is not submitted either: an unset would
  // drop the stored key while its control is hidden.
  assert.deepEqual(buildOps({ apiKey: '', authType: 'IAM' }, { apiKey: 'stored' }), [
    { op: 'set', path: ['authType'], value: 'IAM' },
  ]);
  // The same for a credential reference draft and a hidden actorId.
  assert.deepEqual(buildOps({ apiKeyEnv: 'REF', authType: 'IAM' }), [
    { op: 'set', path: ['authType'], value: 'IAM' },
  ]);
  assert.deepEqual(buildOps({ actorId: 'someone', 'identity.mode': 'provider' }), [
    { op: 'set', path: ['identity', 'mode'], value: 'provider' },
  ]);
  // Switching back to API_KEY restores the hidden drafts for submission.
  assert.deepEqual(
    buildOps({ apiKey: 'typed-secret', authType: 'API_KEY' }, { authType: 'IAM' }),
    [
      { op: 'set', path: ['authType'], value: 'API_KEY' },
      { op: 'set', path: ['apiKey'], value: 'typed-secret' },
    ],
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

test('enabling the tool extraction switch writes both tool events together with the dialogue events', async () => {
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

  const toolsSwitch = deepFind(page, (el) => el.type === 'switch' && el.props?.label === '允许从工具调用中提取记忆');
  assert.ok(toolsSwitch);
  assert.ok(deepFind(page, (el) => el.type === 'label' && el.children.includes(toolsSwitch)));
  (toolsSwitch.props!.onChange as (checked: boolean) => void)(true);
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
  const checkCalls = send.mock.calls.filter((call) =>
    String(call[0]).endsWith('/api/dsh-agentarts-memory/check'),
  );
  assert.equal(checkCalls.length, 1);
  assert.equal(checkCalls[0]![0], 'https://dsh.example/profile/api/dsh-agentarts-memory/check');
  const init = checkCalls[0]![1];
  assert.equal(init.body, JSON.stringify({ spaceId: 's2' }));
  assert.equal(mutateCalls.length, 1);
  assert.equal(mutateCalls[0]![1], 7, 'revision fenced');
  assert.deepEqual(mutateCalls[0]![0], [{ op: 'set', path: ['spaceId'], value: 's2' }]);
  assert.match(JSON.stringify(tree), /设置已保存/);
});

test('failed checks keep the draft, never mutate and never display raw errors', async () => {
  vi.stubGlobal('document', { baseURI: 'https://dsh.example/' });
  const send = vi
    .fn()
    // The effect's mount-time readiness probe and the storage-fault watch's
    // first status read consume the first two calls.
    .mockResolvedValueOnce(Response.json({ ok: true, ready: true }))
    .mockResolvedValueOnce(Response.json({ ok: true, ready: true }))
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
  const refresh = vi.fn(async () => {});
  const { dispose } = mountComponent(undefined, undefined, false, { sessions: { refresh } });
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(refresh.mock.calls.length, 1, 'ready list is reloaded once');
  await vi.advanceTimersByTimeAsync(5_000);
  assert.equal(refresh.mock.calls.length, 1, 'no further refresh without a change event');
  dispose();
});

test('only installation starts a handoff watch, saved settings do not remount the service', async () => {
  vi.useFakeTimers();
  const { refresh, emitRemote, dispose } = mountComponent();
  emitRemote('settings/document-updated', 'dsh-agentarts-memory', 2);
  await vi.advanceTimersByTimeAsync(1500);
  assert.equal(refresh.mock.calls.length, 1);
  emitRemote('plugin-manager/changed', { reason: 'install' });
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(refresh.mock.calls.length, 2);
  dispose();
  emitRemote('plugin-manager/changed', { reason: 'remove' });
  assert.equal(refresh.mock.calls.length, 2);
});

test('a failed host session-list refresh is contained', async () => {
  vi.useFakeTimers();
  const { refresh, emitRemote, dispose } = mountComponent();
  refresh.mockRejectedValueOnce(new Error('offline'));
  emitRemote('plugin-manager/changed', { reason: 'install' });
  await vi.advanceTimersByTimeAsync(0);
  // The mount pull, then the install-triggered pull after the readiness probe
  // resolves (both with the one rejected refresh contained).
  await vi.advanceTimersByTimeAsync(500);
  assert.equal(refresh.mock.calls.length, 2);
  dispose();
});

/** A DSH-shaped session manager: refresh() merges concurrent callers into one
 * in-flight pull that answers with the backend live when that pull started.
 * That is the real merge semantics the client's reload loop must survive. */
function singleFlightManager(delayMs: number) {
  const state = {
    backend: 'A',
    sessions: [] as string[],
    started: 0,
    inflight: null as Promise<void> | null,
  };
  const manager = {
    refresh: (): Promise<void> => {
      if (state.inflight !== null) return state.inflight;
      const backend = state.backend;
      state.started += 1;
      state.inflight = new Promise<void>((resolve) => {
        setTimeout(() => {
          state.sessions = backend === 'A' ? ['a-session'] : backend === 'B' ? ['b-session'] : ['c-session'];
          state.inflight = null;
          resolve();
        }, delayMs);
      });
      return state.inflight;
    },
  };
  return { state, manager };
}

test.each(['web', 'desktop'])('a credential change during a pending %s list pulls the new scope once', async host => {
  vi.useFakeTimers();
  if (host === 'desktop') vi.stubGlobal('dshDesktop', {});
  const { state, manager } = singleFlightManager(1800);
  void manager.refresh();
  const { update } = mountComponent(undefined, undefined, false, { sessions: manager });
  state.backend = 'B';
  update({ authenticationGeneration: 1 });
  // Web's mount pull merges into the stale one; its settle is the barrier.
  // Desktop has no mount pull: the change's own barrier call merges into it.
  // Either way exactly one fresh pull follows (merging in-flight is proven
  // by the total: the manager only starts one pull per settle).
  await vi.advanceTimersByTimeAsync(1800 * 3);
  assert.equal(state.started, 2);
  assert.deepEqual(state.sessions, ['b-session']);
  // A same-generation save (restartPending flip) triggers no further pull.
  update({ authenticationGeneration: 1, restartRequired: true });
  await vi.advanceTimersByTimeAsync(1800 * 3);
  assert.equal(state.started, 2);
});

// The DSH manager merges callers even while list.phase reports 'ready': an
// external refresh() started before the generation change (with the old
// backend), the plugin loop was idle when it started, and the plugin's own
// first refresh() merges into it and resolves with the old backend's result.
// The loop's barrier merges into that stale pull; the fresh pull after it
// settled is the one that serves the new backend.
test.each(['web', 'desktop'])('a %s generation change over an external pull on a ready list still reloads', async host => {
  vi.useFakeTimers();
  if (host === 'desktop') vi.stubGlobal('dshDesktop', {});
  const { state, manager } = singleFlightManager(1800);
  // External pull with the old backend, over a list that already reports ready.
  void manager.refresh();
  const { update } = mountComponent(undefined, undefined, false, { sessions: manager });
  assert.equal(state.started, 1, 'the mount reload merged into the external pull');
  state.backend = 'B';
  update({ authenticationGeneration: 1 });
  await vi.advanceTimersByTimeAsync(1800 * 3);
  assert.equal(state.started, 2, 'the merged stale pull plus exactly one new pull');
  assert.deepEqual(state.sessions, ['b-session']);
});

test('a generation bump while the reload pull itself runs still lands one newer pull', async () => {
  vi.useFakeTimers();
  const { state, manager } = singleFlightManager(1800);
  const { update } = mountComponent(undefined, undefined, false, { sessions: manager });
  state.backend = 'B';
  update({ authenticationGeneration: 1 });
  state.backend = 'C';
  update({ authenticationGeneration: 2 });
  await vi.advanceTimersByTimeAsync(1800 * 4);
  assert.deepEqual(state.sessions, ['c-session']);
  // Both concurrent changes coalesce into the single fresh pull that starts
  // after them; the loop does not repeat the barrier for the second one.
  assert.equal(state.started, 2);
});

// Independent generation changes, each arriving after the previous drain
// finished: an idle change costs its barrier plus fresh pull, and the fresh
// pull always serves the backend switched before it began.
test('successive independent generation changes each cost exactly one pull', async () => {
  vi.useFakeTimers();
  const { state, manager } = singleFlightManager(1800);
  const { update } = mountComponent(undefined, undefined, false, { sessions: manager });
  state.backend = 'B';
  update({ authenticationGeneration: 1 });
  await vi.advanceTimersByTimeAsync(1800 * 2);
  // The mount pull absorbed the first change; one fresh pull followed it.
  assert.equal(state.started, 2);
  assert.deepEqual(state.sessions, ['b-session']);
  state.backend = 'C';
  update({ authenticationGeneration: 2 });
  await vi.advanceTimersByTimeAsync(1800 * 2);
  // From idle the change runs a barrier (nothing in flight) plus a fresh pull.
  assert.equal(state.started, 4);
  assert.deepEqual(state.sessions, ['c-session']);
  state.backend = 'A';
  update({ authenticationGeneration: 3 });
  await vi.advanceTimersByTimeAsync(1800 * 2);
  assert.equal(state.started, 6);
  assert.deepEqual(state.sessions, ['a-session']);
});

// DSH's ClientSessions.refresh() delegates through `this` (service.ts:
// `refresh() { return this.manager.refreshList() }`), so the loop must keep
// the receiver when it borrows the method.
test('the loop keeps the receiver of a this-dependent host refresh', async () => {
  vi.useFakeTimers();
  const manager = {
    pulls: 0,
    inflight: null as Promise<void> | null,
    sessions: [] as string[],
    async refresh(): Promise<void> {
      if (this.inflight !== null) return this.inflight;
      // Losing the receiver makes this undefined and the counter NaN.
      this.pulls += 1;
      this.inflight = new Promise<void>((resolve) => {
        setTimeout(() => {
          this.sessions = this.pulls > 1 ? ['new-backend'] : ['old-backend'];
          this.inflight = null;
          resolve();
        }, 100);
      });
      return this.inflight;
    },
  };
  const { update } = mountComponent(undefined, undefined, false, { sessions: manager });
  update({ authenticationGeneration: 1 });
  await vi.advanceTimersByTimeAsync(500);
  // The running mount pull absorbs the request; one fresh pull follows it.
  assert.equal(manager.pulls, 2);
  assert.deepEqual(manager.sessions, ['new-backend'], 'refresh ran with its manager as receiver');
});

test('a hot load over a pending stale pull reloads once the plugin reports ready', async () => {
  vi.useFakeTimers();
  const { state, manager } = singleFlightManager(1_800);
  void manager.refresh();
  vi.stubGlobal('document', { baseURI: 'https://dsh.example/' });
  vi.stubGlobal('fetch', async (url: string) =>
    String(url).endsWith('/api/dsh-agentarts-memory/status')
      ? Response.json({ ok: true, ready: true })
      : new Response(null, { status: 404 }),
  );
  const { dispose } = mountComponent(undefined, undefined, false, { sessions: manager });
  // The plugin's persistence mounted while the old-backend pull is pending.
  state.backend = 'B';
  await vi.advanceTimersByTimeAsync(1_800 + 1_800 + 12_000);
  assert.equal(state.started, 2, 'the joined stale pull is followed by exactly one reload');
  assert.deepEqual(state.sessions, ['b-session'], 'the final list holds only the new backend');
  dispose();
});

test.each([1600, 9900, 11000])('install handoff at %i ms is bounded by the last readiness probe', async delay => {
  vi.useFakeTimers();
  const start = Date.now();
  const status = vi.fn(async () => Response.json({ ready: Date.now() - start >= delay }));
  vi.stubGlobal('document', { baseURI: 'https://dsh.example/' });
  vi.stubGlobal('fetch', status);
  const { refresh, emitRemote } = mountComponent();
  await vi.advanceTimersByTimeAsync(5000);
  emitRemote('settings/document-updated', 'dsh-agentarts-memory', 1);
  await vi.advanceTimersByTimeAsync(10000);
  assert.equal(refresh.mock.calls.length, delay <= 10000 ? 2 : 1);
  // 41 bounds the handoff watch alone (250ms over ~10s); the storage-fault
  // watch adds up to one read per 4s on the same route (~4 over 10s).
  assert.ok(status.mock.calls.length <= 41 + 4);
});

test('Web shows the saved restart state until the operator restores the active target', () => {
  const snapshot: Snapshot = { status: 'ready', value: { restartRequired: true }, writable: true };
  const { renderBundle, resetHooks, update } = mountComponent(snapshot);
  assert.match(JSON.stringify(renderBundle()), /重启 DSH 后生效/);
  update({ restartRequired: false });
  resetHooks();
  assert.doesNotMatch(JSON.stringify(renderBundle()), /重启 DSH 后生效/);
});

function settingsPage(value: Record<string, unknown>, savedKey = false) {
  vi.stubGlobal('dshDesktop', {});
  vi.stubGlobal('document', { baseURI: 'https://dsh.example/' });
  // The storage-fault watch also reads the status route; answer it so the
  // legacy send counts below observe only the check route.
  const send = vi.fn(async (url: string, _init: RequestInit) =>
    String(url).endsWith('/api/dsh-agentarts-memory/status')
      ? Response.json({ ok: true, ready: true })
      : Response.json({ ok: true }),
  );
  vi.stubGlobal('fetch', send);
  const mutate = vi.fn<Form['mutate']>(async () => true);
  const { renderBundle, setRerender, resetHooks } = mountComponent(
    { status: 'ready', value, revision: 2, writable: true }, mutate, savedKey,
  );
  let tree = renderBundle();
  setRerender(() => {
    resetHooks();
    tree = renderBundle();
  });
  return {
    send, mutate, tree: () => tree,
    field: (predicate: (el: Element) => boolean) => deepFind(tree, predicate)!.props!,
    edit: (name: string, value: string) => {
      const input = deepFind(tree, el => el.props?.name === name)!;
      (input.props!.onChange as (event: { currentTarget: { value: string } }) => void)({
        currentTarget: { value },
      });
    },
    submit: () => (tree.props!.onSubmit as (event: { preventDefault(): void }) => Promise<void>)({ preventDefault() {} }),
  };
}

test('the storage disclosure follows the selected target independently of recall and extraction', () => {
  const page = settingsPage({
    desktopSessionStorage: 'local',
    desktopStorageStatus: { current: 'local', restartRequired: false },
    memory: { enabled: false },
    extract: { enabled: false },
  });
  assert.doesNotMatch(JSON.stringify(page.tree()), /工具参数和结果/);
  page.edit('desktopSessionStorage', 'agentarts');
  assert.match(JSON.stringify(page.tree()), /工具参数和结果.*关闭记忆提取或召回后仍会保存/);
  page.edit('desktopSessionStorage', 'local');
  assert.doesNotMatch(JSON.stringify(page.tree()), /工具参数和结果/);
});

test.each(['agentarts', undefined])('a policy save skips validation and storage selection (storage %s)', async storage => {
  const page = settingsPage({
    desktopSessionStorage: storage,
    desktopStorageStatus: { current: 'agentarts', restartRequired: false },
  });
  const toolsSwitch = page.field(el => el.type === 'switch' && el.props?.label === '允许从工具调用中提取记忆');
  (toolsSwitch.onChange as (checked: boolean) => void)(true);
  await page.submit();
  // Only check-route sends count; the storage-fault watch reads /status.
  assert.equal(page.send.mock.calls.filter((call) => !String(call[0]).endsWith('/status')).length, 0);
  assert.deepEqual(page.mutate.mock.calls[0]![0], [
    { op: 'set', path: ['extract', 'types'], value: ['user/message', 'assistant/message', 'tool/call', 'tool/result'] },
  ]);
});

test.each([
  // Editing authentication fields on a local-storage target saves them to the
  // profile only: local storage never uses them, so neither the validated-live
  // nor the "immediate" claim may appear.
  ['an authentication edit on a local target explains local staging', { apiKey: 'new-key' }, /本地存储不使用这些认证设置/, /立即生效/],
  ['a policy save on a local target stays a local-policy hint', { 'extract.enabled': false }, /已保存到本地配置/, /立即生效/],
] as const)('%s', (_name, draft, must, mustNot) => {
  const page = settingsPage({
    desktopSessionStorage: 'local',
    desktopStorageStatus: { current: 'local', restartRequired: false },
    spaceId: 's1',
    endpoint: 'https://memory.example',
  }, true);
  for (const [key, value] of Object.entries(draft)) {
    // `extract.enabled` is the Switch control; the rest are text inputs.
    if (key === 'extract.enabled') {
      const control = page.field(el => el.type === 'switch');
      (control.onChange as (checked: boolean) => void)(value as boolean);
      continue;
    }
    const input = page.field(el => el.props?.name === key);
    (input.onChange as (event: { currentTarget: { value: string } }) => void)({
      currentTarget: { value: value as string },
    });
  }
  const text = JSON.stringify(page.tree());
  assert.match(text, must);
  assert.doesNotMatch(text, mustNot);
});

test('an identity-mode switch on local storage warns about the restart, not immediate effects', () => {
  const page = settingsPage({
    desktopSessionStorage: 'local',
    desktopStorageStatus: { current: 'local', restartRequired: false },
  });
  const select = page.field(el => el.props?.name === 'identity.mode');
  (select.onChange as (event: { currentTarget: { value: string } }) => void)({ currentTarget: { value: 'provider' } });
  const text = JSON.stringify(page.tree());
  assert.match(text, /重启 DSH 后生效/);
  assert.doesNotMatch(text, /立即生效/);
});

test('an unset apiKey crosses the check wire as an explicit empty clear', async () => {
  const page = settingsPage({ spaceId: 's1', endpoint: 'https://memory.example' }, true);
  const remove = page.field(el => el.type === 'button' && el.children[0] === '移除密钥');
  (remove.onClick as () => void)();
  await page.submit();
  // The storage-fault watch reads the status route; find the check call.
  const clearCall = page.send.mock.calls.find((call) =>
    String(call[0]).endsWith('/api/dsh-agentarts-memory/check'),
  )!;
  assert.equal(clearCall[1].body, JSON.stringify({ apiKey: '' }));
  assert.deepEqual(page.mutate.mock.calls[0]![0], [{ op: 'unset', path: ['apiKey'] }]);
});

test('a hidden key draft never reaches the check wire or the settings document', async () => {
  // Type a key, then switch to IAM before saving: the hidden draft must not
  // cross the owner-only check route nor be written by the mutation.
  const page = settingsPage({ spaceId: 's1', endpoint: 'https://memory.example' }, true);
  page.edit('apiKey', 'hidden-secret');
  page.edit('authType', 'IAM');
  await page.submit();
  const checkCall = page.send.mock.calls.find((call) =>
    String(call[0]).endsWith('/api/dsh-agentarts-memory/check'),
  )!;
  assert.ok(checkCall, 'the save checked the (authType-only) changes');
  assert.doesNotMatch(String(checkCall[1].body), /hidden-secret/);
  assert.deepEqual(page.mutate.mock.calls[0]![0], [{ op: 'set', path: ['authType'], value: 'IAM' }]);
});

test('switching to local storage can be saved offline', async () => {
  const page = settingsPage({
    desktopSessionStorage: 'agentarts',
    desktopStorageStatus: { current: 'agentarts', restartRequired: false },
  });
  const select = page.field(el => el.props?.name === 'desktopSessionStorage');
  (select.onChange as (event: { currentTarget: { value: string } }) => void)({ currentTarget: { value: 'local' } });
  await page.submit();
  // Only check-route sends count; the storage-fault watch reads /status.
  assert.equal(page.send.mock.calls.filter((call) => !String(call[0]).endsWith('/status')).length, 0);
  assert.deepEqual(page.mutate.mock.calls[0]![0], [
    { op: 'set', path: ['desktopSessionStorage'], value: 'local' },
  ]);
});

test('cleanupFailed shows the verified probe id and hides an arbitrary server string', async () => {
  vi.stubGlobal('document', { baseURI: 'https://dsh.example/' });
  const send = vi
    .fn()
    // The storage-fault watch reads the status route once on mount first.
    .mockResolvedValueOnce(Response.json({ ok: true, ready: true }))
    .mockResolvedValueOnce(Response.json({ ok: true, ready: true }))
    .mockResolvedValueOnce(
      Response.json({
        error: 'cleanupFailed',
        sessionId: 'dsh-check-123e4567-e89b-12d3-a456-426614174000',
      }),
    )
    .mockResolvedValueOnce(
      Response.json({ error: 'cleanupFailed', sessionId: '<script>alert(1)</script>' }),
    );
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
  const submit = () =>
    (tree.props!.onSubmit as (event: { preventDefault(): void }) => Promise<void>)({
      preventDefault() {},
    });
  edit('spaceId', 'space');
  edit('endpoint', 'https://memory.example');
  await submit();
  assert.match(JSON.stringify(tree), /无法确认临时会话已删除/);
  assert.match(JSON.stringify(tree), /dsh-check-123e4567-e89b-12d3-a456-426614174000/);
  // The draft survives a failed validation.
  assert.equal(mutate.mock.calls.length, 0);
  edit('endpoint', 'https://other.example');
  await submit();
  assert.match(JSON.stringify(tree), /无法确认临时会话已删除/);
  assert.doesNotMatch(JSON.stringify(tree), /<script>/);
  assert.doesNotMatch(JSON.stringify(tree), /alert\(1\)/);
});

test('disposing the client cancels the readiness watch', async () => {
  vi.useFakeTimers();
  let pulls = 0;
  const manager = {
    refresh: (): Promise<void> => {
      pulls += 1;
      return Promise.resolve();
    },
  };
  const statusProbes: number[] = [];
  vi.stubGlobal('document', { baseURI: 'https://dsh.example/' });
  vi.stubGlobal('fetch', async (url: string) => {
    if (!String(url).endsWith('/api/dsh-agentarts-memory/status'))
      return new Response(null, { status: 404 });
    statusProbes.push(Date.now());
    return Response.json({ ok: true, ready: false });
  });
  const { dispose } = mountComponent(undefined, undefined, false, { sessions: manager });
  await vi.advanceTimersByTimeAsync(10);
  dispose();
  const pullsAtDispose = pulls;
  const probesAtDispose = statusProbes.length;
  await vi.advanceTimersByTimeAsync(10_000);
  assert.equal(pulls, pullsAtDispose, 'no reload after disposal');
  assert.equal(statusProbes.length, probesAtDispose, 'no readiness probe after disposal');
});

test('the registration rebuilds reproducibly', () => {
  execFileSync('node', [resolve(root, 'scripts/build-client.mjs')], { stdio: 'pipe' });
  const code = readFileSync(resolve(root, 'dist/client/index.js'), 'utf8');
  assert.match(code, /window\.__ModuleLoader__\.load\(/);
  // No ESM syntax survives into the registration (esbuild's __export helper
  // name is not the keyword).
  assert.doesNotMatch(code, /(?:^|\n)\s*(?:import|export)\s/);
});

test('the packaged client connects a memory search and the completed-turn footer to DSH slots', () => {
  vi.stubGlobal('dshDesktop', {});
  const { registration, require } = loadRegistration();
  const client = registration.factory(require) as Exports;
  const entries = new Map<string, (props: unknown) => Element | null>();
  const definitions = new Set<unknown>();
  const memory = { key: 'one', content: 'Preserve the original Space binding.' };
  let groups: readonly (readonly (typeof memory)[])[] = [[memory]];
  const turnDataSource = vi.fn(() => ({
    getSnapshot: () => groups,
    subscribe: () => () => {},
  }));
  const binding = vi.fn((id: string) => ({ id }));
  client.apply({
    effect: (install: () => unknown) => install(),
    inject(services: readonly string[], install: (scope: unknown) => unknown) {
      assert.deepEqual(services, ['uiConversation']);
      return install(this);
    },
    locale: { register: () => () => {}, getSnapshot: () => ({ active: 'zh' }) },
    configForms: {
      get: () => ({
        getSnapshot: () => ({ value: {} }),
        subscribe: () => () => {},
        mutate: () => {},
      }),
    },
    sessions: { binding },
    uiConversation: {
      events: {
        register: (definition: unknown) => {
          definitions.add(definition);
          return () => {};
        },
      },
      binding: () => ({ target: () => ({ getSnapshot: () => ({ nodes: { turnDataSource } }) }) }),
    },
    slots: {
      inject(_name: string, register: () => unknown) {
        const effect = register();
        if (effect && Symbol.iterator in Object(effect)) Array.from(effect as Iterable<unknown>);
        return () => {};
      },
      register(options: { name: string; key?: string }, view: (props: unknown) => Element | null) {
        entries.set(options.key ?? options.name, view);
        return () => {};
      },
    },
  });
  const footer = entries.get('conversation.chat.turnTail');
  const referenceAction = entries.get('conversation.chat.assistant-actions');
  const recall = entries.get('agentarts-memory-recall-progress');
  assert.ok(footer && referenceAction && recall);
  assert.equal(entries.has('agentarts-memory-search-progress'), false);
  assert.equal(definitions.size, 3);
  const progress = [...definitions].find(definition =>
    (definition as { kind: string }).kind === 'agentarts-memory-recall-progress') as {
      buildViewNode(context: unknown): {
        key: string;
        visibility: string;
        data: { autoOpen: boolean; ended: boolean };
      };
      update(context: unknown, match: unknown): { autoOpen: boolean; ended: boolean };
      match: Record<string, (event: unknown) => unknown>;
    };
  assert.ok(progress);
  assert.equal(progress.match['step/start'], undefined);
  const firstStep = { turn: 3, step: 1 };
  const update = { id: '3', role: 'update' };
  const matchChunk = progress.match['assistant/live-chunk']!;
  assert.equal(matchChunk({ data: { ...firstStep, chunk: { type: 'usage' } } }), null);
  assert.equal(matchChunk({ data: { ...firstStep, chunk: { type: 'text-delta' } } }), null);
  assert.deepEqual(matchChunk({ data: { ...firstStep, chunk: { type: 'block-start' } } }), update);
  for (const event of ['assistant/message', 'tool/call', 'step/end']) {
    assert.deepEqual(progress.match[event]!({ data: firstStep }), update);
  }
  const seat = {
    key: 'recall:3', id: '3',
    start: {
      event: { seq: 4, data: { turn: 3 } },
      location: { kind: 'turn', turn: { status: 'open' } },
    },
  };
  for (const [autoOpen, expected] of [[true, true], [false, false]] as const) {
    const state = { autoOpen, ended: false };
    const node = progress.buildViewNode({ ...seat, state });
    assert.equal(node.key, seat.key);
    assert.equal(node.visibility, 'visible');
    assert.equal(node.data.autoOpen, expected);
    assert.equal(node.data.ended, false);
  }
  const updated = progress.update(
    { state: { autoOpen: true, ended: false } },
    { event: { type: 'assistant/message' } },
  );
  assert.deepEqual(updated, { autoOpen: false, ended: false });
  assert.deepEqual(
    progress.update({ state: updated }, { event: { type: 'turn/end' } }),
    { autoOpen: false, ended: true },
  );
  assert.equal(
    progress.buildViewNode({ ...seat, state: { autoOpen: false, ended: true } }).data.ended,
    true,
  );
  assert.equal(
    progress.buildViewNode({
      ...seat,
      state: { autoOpen: true },
      start: {
        event: { seq: 4, data: { turn: 3 } },
        location: { kind: 'turn', turn: { status: 'closed' } },
      },
    }).visibility,
    'visible',
  );

  const owner = { turn: { turn: 3 }, sessionId: 'session-one' };
  assert.deepEqual((footer(owner)?.children[0] as Element)?.props, { memories: [memory], locale: 'zh' });
  assert.deepEqual(binding.mock.calls[0], ['session-one']);
  assert.deepEqual(turnDataSource.mock.calls[0], [3, 'agentarts-memory-references']);
  const snapshot = {
    nodes: {
      turnDataSource,
      values: () => [
        {
          kind: 'turn-tail',
          data: { turn: 3, closing: { finalNode: { messageId: 'message-one' } } },
        },
      ],
    },
  };
  const useChat = <Value,>(select: (value: typeof snapshot) => Value): Value => select(snapshot);
  const action = referenceAction({ messageId: 'message-one', useChat });
  assert.deepEqual((action as Element)?.props, {
    memories: [memory],
    locale: 'zh',
    variant: 'action',
  });
  const closingTurn = {
    turn: {
      turn: 3,
      data: {
        get: (key: string) =>
          key === 'turn-tail'
            ? { closing: { finalNode: { messageId: 'message-one' } } }
            : undefined,
      },
    },
    sessionId: 'session-one',
  };
  assert.equal(footer(closingTurn), null);
  const partialTurn = {
    turn: {
      turn: 3,
      data: {
        get: (key: string) =>
          key === 'turn-tail' ? { closing: { finalNode: {} } } : undefined,
      },
    },
    sessionId: 'session-one',
  };
  assert.deepEqual((footer(partialTurn)?.children[0] as Element)?.props, {
    memories: [memory],
    locale: 'zh',
  });
  groups = [];
  assert.equal(footer(owner), null);
  assert.equal(referenceAction({ messageId: 'message-one', useChat }), null);
});
// Sidebar storage-fault warning (sidebar.session.action HOC layer)
// ---------------------------------------------------------------------------

type HocLayer = (props: {
  wide?: boolean;
  children?: unknown;
  t?: (key: string) => string;
}) => Element | null;

/** The zh fault copy, resolved the way the render machinery's `t` would. */
const faultT = (key: string): string => {
  const copy: Record<string, string> = {
    storageListAuth: '云端会话暂不可用：访问被拒绝。',
    storageListUnavailable: '云端会话暂时不可用。',
    storageListRateLimit: '云端会话当前受到限流。',
    storageCreateAuth: '新会话未能保存：访问被拒绝。',
    storageCreateUnavailable: '新会话未能保存：记忆服务暂不可用。',
    storageCreateRateLimit: '新会话未能保存：请求受限。',
    storageRetry: '重试',
  };
  return copy[key] ?? key;
};

/** Mount the packaged client and return its sidebar.session.action layer. */
async function mountStorageFaultLayer(
  status: () => Promise<Response>,
  sessions?: { refresh: () => Promise<void>; list?: unknown },
) {
  vi.stubGlobal('document', { baseURI: 'https://dsh.example/' });
  vi.stubGlobal('fetch', status);
  const { registration, require, setRerender, resetHooks } = loadRegistration();
  const client = registration.factory(require) as Exports;
  const registered: Array<{ opts: { name: string; id?: string }; comp: HocLayer }> = [];
  const cleanups: Array<() => void> = [];
  let rerender: () => void = () => {};
  const refresh = vi.fn(async () => {});
  client.apply({
    effect: (install: () => unknown) => {
      const cleanup = install();
      if (typeof cleanup === 'function') cleanups.push(cleanup as () => void);
      return cleanup;
    },
    locale: {
      register: () => () => {},
      getSnapshot: () => ({ active: 'zh' }),
      subscribe: () => () => {},
    },
    configForms: {
      get: () => ({
        getSnapshot: () => ({ status: 'ready', value: {}, revision: 1, writable: true }),
        subscribe: () => () => {},
        mutate: () => true,
      }),
      describe: () => undefined,
    },
    sessions: sessions ?? { refresh },
    slots: {
      inject(_name: string, register: () => unknown) {
        registered.push(register() as (typeof registered)[number]);
      },
      register: (opts: { name: string; id?: string }, comp: HocLayer) => ({ opts, comp }),
    },
  });
  const entry = registered.find((item) => item.opts.name === 'sidebar.session.action');
  assert.ok(entry, 'the sidebar.session.action layer registered');
  // The render machinery synthesizes `t` from the registration's locale; the
  // plain stub passes it through the props instead.
  const layer: HocLayer = (props) => entry!.comp({ ...props, t: faultT });
  let tree: Element | null = null;
  setRerender(() => {
    resetHooks();
    tree = layer({ wide: true });
  });
  tree = layer({ wide: true });
  // Let the first status read settle before the caller asserts.
  await vi.advanceTimersByTimeAsync(0);
  return {
    layer,
    tree: () => tree as Element | null,
    refresh,
    dispose: () => {
      while (cleanups.length > 0) cleanups.pop()!();
    },
  };
}

/** A session-list store shaped like DSH's SnapshotStore<SessionListState>. */
function sessionListStore() {
  const listeners = new Set<() => void>();
  let phase: string = 'pending';
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => ({ phase }),
    settle() {
      phase = 'ready';
      for (const listener of [...listeners]) listener();
    },
  };
}

test('a settled session-list baseline triggers one status read, then stops listening', async () => {
  vi.useFakeTimers();
  const state = { create: 'unavailable' as string | undefined };
  const status = vi.fn(async () =>
    Response.json({ ok: true, ready: true, ...(state.create ? { create: state.create } : {}) }),
  );
  const list = sessionListStore();
  const refresh = vi.fn(async () => {});
  const { layer, dispose } = await mountStorageFaultLayer(status, {
    refresh,
    list,
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    const readsAfterMount = status.mock.calls.length;
    // A pending list settles: the baseline read fires at once.
    list.settle();
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(status.mock.calls.length, readsAfterMount + 1, 'settled baseline read');
    const children = { type: 'button', props: null, children: [] };
    const rendered = layer({ wide: true, children }) as Element;
    assert.match(JSON.stringify(rendered), /新会话未能保存/, 'create fault surfaced');
    // Further publications of the same settled snapshot trigger nothing.
    const readsAfterBaseline = status.mock.calls.length;
    list.settle();
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(status.mock.calls.length, readsAfterBaseline, 'baseline read is once');
  } finally {
    dispose();
    vi.useRealTimers();
  }
});

test('a rejected list refresh keeps the warning and Retry usable', async () => {
  vi.useFakeTimers();
  const state = { list: 'auth' as string | undefined };
  const status = vi.fn(async () =>
    Response.json({ ok: true, ready: true, ...(state.list ? { list: state.list } : {}) }),
  );
  const refresh = vi.fn(async () => {
    throw new Error('list refresh failed');
  });
  const { layer, dispose } = await mountStorageFaultLayer(status, { refresh });
  try {
    const children = { type: 'button', props: null, children: [] };
    const rendered = layer({ wide: true, children }) as Element;
    const retry = deepFind(rendered, (el) => el.type === 'button' && el.children[0] === '重试') as
      Element | undefined;
    assert.ok(retry, 'Retry button rendered');
    // The rejected refresh is contained: no unhandled rejection, busy clears,
    // and the warning stays.
    (retry!.props!.onClick as () => void)();
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    const rerendered = layer({ wide: true, children }) as Element;
    const retryAfter = deepFind(
      rerendered,
      (el) => el.type === 'button' && el.children[0] === '重试',
    ) as Element | undefined;
    assert.equal(retryAfter?.props?.disabled, false, 'busy cleared after a failed refresh');
    assert.equal(rerendered.type, 'div', 'warning remains');
  } finally {
    dispose();
    vi.useRealTimers();
  }
});

test.each(['cadence poll', 'host baseline'] as const)(
  'Retry stays busy until a fresh status read after the refresh publishes (%s)',
  async (scenario) => {
    vi.useFakeTimers();
    const children = { type: 'button', props: null, children: [] };
    const deferred: Array<(response: Response) => void> = [];
    let holdReads = false;
    const status = vi.fn(() => {
      if (!holdReads) return Promise.resolve(Response.json({ ok: true, ready: true, list: 'auth' }));
      return new Promise<Response>((resolve) => deferred.push(resolve));
    });
    const refresh = vi.fn(async () => {});
    const list = scenario === 'host baseline' ? sessionListStore() : undefined;
    const { layer, dispose } = await mountStorageFaultLayer(
      status,
      list === undefined ? { refresh } : { refresh, list },
    );
    try {
      let rendered = layer({ wide: true, children }) as Element;
      const retry = deepFind(
        rendered,
        (el) => el.type === 'button' && el.children[0] === '重试',
      ) as Element | undefined;
      assert.ok(retry, 'Retry button rendered for a directory fault');
      holdReads = true;
      const mountReads = status.mock.calls.length;
      // Start one hanging read before Retry: either the cadence poll or the
      // host list-baseline callback's watch.refresh().
      if (list === undefined) {
        await vi.advanceTimersByTimeAsync(4_000);
      } else {
        list.settle();
        await vi.advanceTimersByTimeAsync(0);
      }
      assert.equal(status.mock.calls.length, mountReads + 1, 'one pre-Retry read started');
      assert.equal(deferred.length, 1, 'the pre-Retry read is pending');
      const oldRead = deferred.shift()!;
      (retry!.props!.onClick as () => void)();
      await vi.advanceTimersByTimeAsync(0);
      // No second read overlaps the hanging read; busy lasts until a fresh read.
      assert.equal(status.mock.calls.length, mountReads + 1, 'fresh read waits for the old read');
      assert.equal(deferred.length, 0);
      rendered = layer({ wide: true, children }) as Element;
      const busy = deepFind(
        rendered,
        (el) => el.type === 'button' && el.children[0] === '重试',
      ) as Element | undefined;
      assert.equal(busy?.props?.disabled, true, 'busy while the old read is in flight');
      // The old read returns; only now does the post-refresh read begin.
      oldRead(Response.json({ ok: true, ready: true, list: 'auth' }));
      await vi.advanceTimersByTimeAsync(0);
      assert.equal(status.mock.calls.length, mountReads + 2, 'the fresh read started serially');
      assert.equal(deferred.length, 1, 'the post-refresh read is pending');
      const fresh = deferred.shift()!;
      // A re-entrant Retry only shares the register lock; it starts no read.
      (busy!.props!.onClick as () => void)();
      await vi.advanceTimersByTimeAsync(0);
      assert.equal(status.mock.calls.length, mountReads + 2, 'overlapping Retry starts no read');
      assert.equal(deferred.length, 0);
      rendered = layer({ wide: true, children }) as Element;
      const stillBusy = deepFind(
        rendered,
        (el) => el.type === 'button' && el.children[0] === '重试',
      ) as Element | undefined;
      assert.equal(stillBusy?.props?.disabled, true, 'busy survives the old read and re-entry');
      assert.match(JSON.stringify(rendered), /云端会话暂不可用：访问被拒绝。/, 'old answer stays');
      // The post-refresh read's answer publishes and only then clears busy.
      fresh(Response.json({ ok: true, ready: true, list: 'rate-limit' }));
      await vi.advanceTimersByTimeAsync(0);
      rendered = layer({ wide: true, children }) as Element;
      const cleared = deepFind(
        rendered,
        (el) => el.type === 'button' && el.children[0] === '重试',
      ) as Element | undefined;
      assert.equal(cleared?.props?.disabled, false, 'busy cleared after the fresh read published');
      assert.match(JSON.stringify(rendered), /云端会话当前受到限流。/, 'fresh read result published');
    } finally {
      dispose();
      vi.useRealTimers();
    }
  },
);

test('the sidebar layer renders children unchanged while storage is healthy', async () => {
  vi.useFakeTimers();
  const status = vi.fn(async () => Response.json({ ok: true, ready: true }));
  const { layer, dispose } = await mountStorageFaultLayer(status);
  try {
    const children = { type: 'button', props: null, children: [] };
    const rendered = layer({ wide: true, children });
    assert.equal((rendered as Element).type, 'button', 'healthy: children returned as-is');
    assert.ok(
      status.mock.calls.length <= 2,
      'at most the handoff probe and the fault watch read the route on mount',
    );
  } finally {
    dispose();
    vi.useRealTimers();
  }
});

test('the sidebar layer surfaces the list fault copy and Retry, then recovers', async () => {
  vi.useFakeTimers();
  const state = { list: 'auth' as string | undefined };
  const status = vi.fn(async () =>
    Response.json({ ok: true, ready: true, ...(state.list ? { list: state.list } : {}) }),
  );
  const { layer, tree, refresh, dispose } = await mountStorageFaultLayer(status);
  try {
    const children = { type: 'button', props: null, children: [] };
    let rendered = layer({ wide: true, children }) as Element;
    const text = JSON.stringify(rendered);
    assert.match(text, /云端会话暂不可用：访问被拒绝。/, 'zh list auth copy');
    assert.doesNotMatch(text, /account is unavailable/, 'no raw upstream text');
    // The New Session button is still forwarded, inside the content stack.
    const content = rendered.children.find(
      (child) => (child as Element).props?.className === 'StorageFault_content',
    ) as Element;
    assert.ok(content && content.children.includes(children));
    const retry = deepFind(rendered, (el) => el.type === 'button' && el.children[0] === '重试') as
      Element | undefined;
    assert.ok(retry, 'Retry button rendered for a directory fault');
    (retry!.props!.onClick as () => void)();
    assert.ok(refresh.mock.calls.length >= 1, 'Retry triggers the session list refresh');
    assert.ok(
      status.mock.calls.length >= 2,
      'Retry refreshes the status at once (mount read + forced read)',
    );
    // Recovery: the next read reports health, and the warning disappears.
    state.list = undefined;
    await vi.advanceTimersByTimeAsync(4_000);
    rendered = layer({ wide: true, children }) as Element;
    assert.equal((rendered as Element).type, 'button', 'recovered: children returned as-is');
    // The short visible cadence keeps reading without upstream probes.
    const probesAtIdle = status.mock.calls.length;
    await vi.advanceTimersByTimeAsync(12_000);
    assert.equal(status.mock.calls.length, probesAtIdle + 3, '4s idle cadence');
  } finally {
    dispose();
    vi.useRealTimers();
  }
});

test('the create fault shows actionable copy without a Retry button', async () => {
  vi.useFakeTimers();
  const status = vi.fn(async () => Response.json({ ok: true, ready: true, create: 'unavailable' }));
  const { layer, dispose } = await mountStorageFaultLayer(status);
  try {
    const children = { type: 'button', props: null, children: [] };
    const rendered = layer({ wide: true, children }) as Element;
    const text = JSON.stringify(rendered);
    assert.match(text, /新会话未能保存：记忆服务暂不可用。/, 'zh create unavailable copy');
    const retry = deepFind(rendered, (el) => el.type === 'button' && el.children[0] === '重试');
    assert.equal(retry, undefined, 'create faults offer no automatic Retry');
  } finally {
    dispose();
    vi.useRealTimers();
  }
});

test('an absent or not-ready status route is not treated as an upstream fault', async () => {
  vi.useFakeTimers();
  let response = new Response(null, { status: 404 });
  const status = vi.fn(async () => response);
  const { layer, dispose } = await mountStorageFaultLayer(status);
  try {
    const children = { type: 'button', props: null, children: [] };
    assert.equal((layer({ wide: true, children }) as Element).type, 'button');
    response = Response.json({ ok: true, ready: false });
    await vi.advanceTimersByTimeAsync(4_000);
    assert.equal((layer({ wide: true, children }) as Element).type, 'button');
  } finally {
    dispose();
    vi.useRealTimers();
  }
});

test('the warning stops reading once the client disposes', async () => {
  vi.useFakeTimers();
  const status = vi.fn(async () => Response.json({ ok: true, ready: true, list: 'auth' }));
  const { dispose } = await mountStorageFaultLayer(status);
  await vi.advanceTimersByTimeAsync(10);
  dispose();
  const probes = status.mock.calls.length;
  await vi.advanceTimersByTimeAsync(120_000);
  assert.equal(status.mock.calls.length, probes, 'no status read after disposal');
});

test('the collapsed rail renders the narrow mark with an accessible message', async () => {
  vi.useFakeTimers();
  const status = vi.fn(async () => Response.json({ ok: true, ready: true, list: 'auth' }));
  const { layer, refresh, dispose } = await mountStorageFaultLayer(status);
  try {
    const children = { type: 'button', props: null, children: [] };
    const rendered = layer({ wide: false, children }) as Element;
    // The plugin-owned wrapper forwards the New Session button in a content
    // stack and appends the narrow warning after it.
    const content = rendered.children.find(
      (child) => (child as Element).props?.className === 'StorageFault_content',
    ) as Element;
    assert.ok(content, 'content wrapper present');
    assert.ok(content.children.includes(children), 'the New Session button is forwarded');
    assert.equal(rendered.props?.['data-narrow'], '', 'narrow treatment on the wrapper');
    const warning = rendered.children.find(
      (child) => (child as Element).props?.role === 'status',
    ) as Element;
    assert.ok(warning, 'narrow warning present');
    assert.equal(warning.props?.['data-narrow'], '', 'narrow treatment');
    // The narrow warning is one focusable anchor inside the rc.1 primitives
    // Tooltip (openOnClick, portal): the accessible name carries the fault
    // copy plus the Retry action, so Tab/hover/tap can learn it. The stub's
    // $$tooltip marker finds the element whose type is the Tooltip function.
    const tooltip = deepFind(
      warning,
      (el) => typeof el.type === 'function' && (el.type as { $$tooltip?: boolean }).$$tooltip === true,
    ) as Element | undefined;
    assert.ok(tooltip, 'the rc.1 primitives Tooltip wraps the narrow anchor');
    assert.equal(tooltip!.props!.label, '云端会话暂不可用：访问被拒绝。');
    assert.equal(tooltip!.props!.openOnClick, true, 'tap pins the explanation');
    assert.equal(tooltip!.props!.portal, true, 'the bubble escapes clipped rail ancestors');
    const anchor = deepFind(
      warning,
      (el) => el.type === 'button' && el.props?.className === 'StorageFault_narrowButton',
    ) as Element | undefined;
    assert.ok(anchor, 'the narrow anchor is a native focusable button');
    assert.match(String(anchor!.props!['aria-label']), /云端会话暂不可用：访问被拒绝。/);
    assert.match(String(anchor!.props!['aria-label']), /重试/, 'the name states the Retry action');
    // The Tooltip owns the hover bubble; the native title stays empty so one
    // anchor never draws two overlapping descriptions.
    assert.equal(anchor!.props!.title, undefined);
    const mark = deepFind(warning, (el) => el.props?.['aria-hidden'] === true);
    assert.ok(mark, 'one small aria-hidden warning mark');
    // A directory fault's narrow anchor is the Retry itself: Enter/click
    // runs the single-flight list refresh.
    const retries = refresh.mock.calls.length;
    (anchor!.props!.onClick as () => void)();
    assert.equal(refresh.mock.calls.length, retries + 1, 'the narrow anchor retries the list');
  } finally {
    dispose();
    vi.useRealTimers();
  }
});

test('the collapsed rail discloses a create fault without re-sending a create', async () => {
  vi.useFakeTimers();
  const status = vi.fn(async () => Response.json({ ok: true, ready: true, create: 'unavailable' }));
  const { layer, refresh, dispose } = await mountStorageFaultLayer(status);
  try {
    const children = { type: 'button', props: null, children: [] };
    const rendered = layer({ wide: false, children }) as Element;
    const warning = rendered.children.find(
      (child) => (child as Element).props?.role === 'status',
    ) as Element;
    assert.ok(warning, 'narrow warning present');
    const tooltip = deepFind(
      warning,
      (el) => typeof el.type === 'function' && (el.type as { $$tooltip?: boolean }).$$tooltip === true,
    ) as Element | undefined;
    assert.ok(tooltip, 'the rc.1 primitives Tooltip wraps the narrow anchor');
    assert.equal(tooltip!.props!.label, '新会话未能保存：记忆服务暂不可用。');
    assert.equal(tooltip!.props!.openOnClick, true, 'tap/keyboard reads the reason');
    assert.equal(tooltip!.props!.portal, true, 'the bubble escapes clipped rail ancestors');
    // The create fault's anchor has no retry action of its own: activating
    // it (tap, Enter) only toggles the Tooltip's disclosure, so the list
    // refresh — and any create — is never re-sent from the rail.
    const anchor = deepFind(
      warning,
      (el) => el.type === 'button' && el.props?.className === 'StorageFault_narrowButton',
    ) as Element | undefined;
    assert.ok(anchor, 'the narrow anchor is a native focusable button');
    assert.equal(anchor!.props!.onClick, undefined, 'no retry action on a create fault');
    assert.match(String(anchor!.props!['aria-label']), /新会话未能保存：记忆服务暂不可用。/);
    assert.doesNotMatch(String(anchor!.props!['aria-label']), /重试/, 'no Retry in a create fault name');
    assert.equal(anchor!.props!.title, undefined, 'the Tooltip owns the bubble, not the title');
    // No refresh beyond the host's own mount-time list loop: activating the
    // create fault's anchor must add nothing.
    const before = refresh.mock.calls.length;
    assert.doesNotMatch(String(anchor!.props!['aria-label']), /storageRetry/);
    assert.equal(
      JSON.stringify(warning).includes('"onClick"'),
      false,
      'no onClick on the create fault anchor',
    );
    assert.equal(refresh.mock.calls.length, before, 'activating the anchor triggers no refresh');
  } finally {
    dispose();
    vi.useRealTimers();
  }
});

test('local desktop storage installs no sidebar warning', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('document', { baseURI: 'https://dsh.example/' });
  const status = vi.fn(async () => Response.json({ ok: true, ready: true }));
  vi.stubGlobal('fetch', status);
  const { registration, require } = loadRegistration();
  const client = registration.factory(require) as Exports;
  const names: string[] = [];
  client.apply(
    {
      effect: (install: () => unknown) => install(),
      locale: {
        register: () => () => {},
        getSnapshot: () => ({ active: 'zh' }),
        subscribe: () => () => {},
      },
      configForms: {
        get: () => ({
          getSnapshot: () => ({ status: 'ready', value: {}, revision: 1, writable: true }),
          subscribe: () => () => {},
          mutate: () => true,
        }),
        describe: () => undefined,
      },
      slots: {
        inject(name: string, register: () => unknown) {
          names.push(name);
          void register();
        },
        register: () => () => {},
      },
    },
    {
      desktopStorageStatus: { get: () => ({ current: 'local', restartRequired: false }) },
    },
  );
  assert.equal(
    names.includes('sidebar.session.action'),
    false,
    'no sidebar layer for local storage',
  );
  assert.equal(status.mock.calls.length, 0, 'no status read for local storage');
});
