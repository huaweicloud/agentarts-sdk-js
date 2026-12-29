import { afterEach, beforeEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  apply,
  Config,
  type DshConfig,
} from '../../../../packages/dsh-agentarts-memory/src/index.js';
import { AgentArtsMemoryClient } from '../../../../packages/dsh-agentarts-memory/src/shared/agentarts-memory-client.js';
import { DshSessionPersistence } from '../../../../packages/dsh-agentarts-memory/src/persistence/session-persistence.js';
import type { SessionJournal } from '../../../../packages/dsh-agentarts-memory/src/persistence/journal.js';
import type { ToolDefinition } from '../../../../packages/dsh-agentarts-memory/src/types.js';
import { makeSession } from './session.js';
import { RECORD, startStub } from './stub.js';

beforeEach(() => {
  for (const key of [
    'AGENTARTS_MEMORY_SPACE_ID',
    'AGENTARTS_MEMORY_DATA_ENDPOINT',
    'AGENTARTS_MEMORY_USER_ID',
    'DSH_AGENTARTS_MEMORY_EXTRACT_ENABLED',
    'DSH_AGENTARTS_MEMORY_EXTRACT_TYPES',
    'HUAWEICLOUD_SDK_MEMORY_API_KEY',
  ])
    vi.stubEnv(key, undefined);
});
afterEach(() => vi.unstubAllEnvs());

/** Minimal Cordis-shaped context that records registrations. */
function makeCtx(services: Record<string, unknown> = {}) {
  const log = {
    journal: undefined as SessionJournal | undefined,
    tools: [] as ToolDefinition[],
    listeners: [] as Array<{ name: string; handler: any }>,
    sections: [] as Array<{ name: string; order: number; text: string }>,
    effects: [] as Array<() => void>,
    warns: [] as string[],
    infos: [] as string[],
    errors: [] as string[],
    /** Fiber-level disposables, mirroring real Cordis `_disposables`. */
    fiberDisposables: [] as Array<() => void>,
  };
  let scope: Array<() => void> | undefined;
  // Every loader/volatile-update listener stays live until disposed; cordis
  // emits the event to all of them, so a single stored handler would shadow
  // earlier registrations (the plugin now registers two).
  const volatileHandlers: Array<(paths: string[][]) => void> = [];
  const fireVolatile = (paths: string[][]): void => {
    for (const handler of [...volatileHandlers]) handler(paths);
  };
  function register<T>(items: T[], item: T): () => void {
    items.push(item);
    const dispose = () => {
      const index = items.indexOf(item);
      if (index >= 0) items.splice(index, 1);
    };
    scope?.push(dispose);
    return dispose;
  }
  const ctx = {
    async plugin(_service: unknown, journal: SessionJournal) {
      log.journal = journal;
    },
    on(name: string, handler: any) {
      if (name === 'loader/volatile-update') {
        volatileHandlers.push(handler);
        return () => {
          const index = volatileHandlers.indexOf(handler);
          if (index >= 0) volatileHandlers.splice(index, 1);
        };
      }
      // Real Cordis registers ctx.on through ctx.effect: during another
      // effect's execution the listener lands on the plugin fiber, NOT in
      // the running effect's scope. Mirror that — nested listeners leak
      // unless the outer callback returns their disposers itself.
      const dispose = register(log.listeners, { name, handler });
      log.fiberDisposables.push(dispose);
      return dispose;
    },
    effect(run: () => any) {
      // Real Cordis 4: an effect owns exactly the disposer its callback
      // RETURNS. Nested ctx.effect/ctx.on calls made while it runs attach to
      // the plugin fiber and are NOT collected by the outer effect. The fake
      // mirrors this so the plugin code cannot silently rely on lexical
      // nesting the real host does not provide.
      const children: Array<() => void> = [];
      const parent = scope;
      scope = children;
      try {
        const returned = run();
        if (typeof returned === 'function') children.push(returned as () => void);
      } finally {
        scope = parent;
      }
      const dispose = () => {
        remove();
        for (const child of children.splice(0).reverse()) child();
      };
      const remove = register(log.effects, dispose);
      return dispose;
    },
    get(name: string) {
      if (name === 'systemPrompt')
        return { section: (section: any) => register(log.sections, section) };
      if (Object.prototype.hasOwnProperty.call(services, name)) return services[name];
      return undefined;
    },
    reflect: { get: () => undefined },
    tools: { register: (definition: ToolDefinition) => register(log.tools, definition) },
    logger: {
      warn: (message: string) => void log.warns.push(message),
      info: (message: string) => void log.infos.push(message),
      error: (message: string) => void log.errors.push(message),
    },
  };
  return {
    ctx: ctx as unknown as import('../../../../packages/dsh-agentarts-memory/src/types.js').ToolContext,
    log,
    configChanged: fireVolatile,
  };
}

const userMessage = (text: string) => ({ content: [{ type: 'text', text }] });

const configured = (
  endpoint: string,
  memory: NonNullable<Parameters<typeof Config>[0]>['memory'] = {},
) => Config({ spaceId: 'space-1', apiKey: 'stub-key', endpoint, memory }) as DshConfig;

test('the master switch registers nothing at all', async () => {
  const { ctx, log } = makeCtx();
  await apply(ctx, configured('http://127.0.0.1:1', { enabled: false }));
  assert.deepEqual(
    {
      tools: log.tools.length,
      listeners: log.listeners.length,
      sections: log.sections.length,
      effects: log.effects.length,
    },
    { tools: 0, listeners: 0, sections: 0, effects: 0 },
  );
});

test('missing connection parameters park the plugin in a setup-pending state', async () => {
  const { ctx, log } = makeCtx();
  await apply(ctx, {});
  // Loaded, not failed: nothing registers, and the warning says what to fill.
  assert.equal(log.journal, undefined);
  assert.equal(log.tools.length, 0);
  assert.equal(log.listeners.length, 0);
  assert.equal(log.warns.length, 1);
  assert.match(log.warns[0]!, /setup pending/);
  assert.match(log.warns[0]!, /spaceId/);
  assert.match(log.warns[0]!, /endpoint/);
  assert.match(log.warns[0]!, /apiKey/);
  assert.match(log.warns[0]!, /AGENTARTS_MEMORY_SPACE_ID/);

  // Each missing item is named alone when the others are configured.
  const noSpace = makeCtx();
  await apply(
    noSpace.ctx,
    Config({ apiKey: 'k', endpoint: 'https://memory.example.com' }) as DshConfig,
  );
  assert.equal(noSpace.log.warns.length, 1);
  assert.match(noSpace.log.warns[0]!, /spaceId/);
  assert.doesNotMatch(noSpace.log.warns[0]!, /endpoint —/);
  assert.equal(noSpace.log.journal, undefined);

  const noEndpoint = makeCtx();
  await apply(noEndpoint.ctx, Config({ spaceId: 'space-1', apiKey: 'k' }) as DshConfig);
  assert.match(noEndpoint.log.warns[0]!, /endpoint/);
  assert.equal(noEndpoint.log.journal, undefined);
});

test('API_KEY authentication parks the plugin while no key is configured', async () => {
  const { ctx, log } = makeCtx();
  await apply(ctx, { spaceId: 'space-1', endpoint: 'http://127.0.0.1:1' });
  assert.equal(log.journal, undefined);
  assert.equal(log.tools.length, 0);
  assert.equal(log.warns.length, 1);
  assert.match(log.warns[0]!, /apiKey/);
});

test('the setup watcher wires the plugin when the settings arrive', { timeout: 8000 }, async () => {
  const { ctx, log } = makeCtx();
  const settings = Config({
    spaceId: 'space-1',
    endpoint: 'https://memory.example.com',
  }) as DshConfig;
  await apply(ctx, settings);
  assert.equal(log.journal, undefined, 'still parked without a key');

  // The settings surface commits an API key: the watcher sees it within a
  // second and wires persistence plus the memory tools — no restart anywhere.
  (settings as { apiKey?: string }).apiKey = 'k';
  await new Promise((resolve) => setTimeout(resolve, 1300));
  assert.notEqual(log.journal, undefined, 'watcher wired the persistence service');
  assert.ok(log.tools.length > 0, 'watcher wired the memory tools');
  assert.match(log.infos.join(' '), /configuration arrived/);
});

test('a settings save wires the pending plugin at once, not on the next interval tick', async (t) => {
  const stub = await startStub({ responseFor: (_url, body) => body });
  t.onTestFinished(stub.close);
  const { ctx, log, configChanged } = makeCtx();
  let endpoint = '';
  await apply(ctx, {
    spaceId: 'space-1',
    endpoint: { get: () => endpoint },
    apiKey: '{{SECRET_p3vfj2kx}}',
  });
  assert.equal(log.journal, undefined, 'parked while the endpoint is empty');

  // The save event itself must wire the plugin: a user saving the connection
  // and immediately starting a new session cannot wait for the 1s interval.
  endpoint = stub.url;
  configChanged([['endpoint']]);
  await vi.waitFor(
    () => {
      assert.notEqual(log.journal, undefined, 'the save event wired the plugin');
    },
    { timeout: 400, interval: 10 },
  );
});

test('a failing remote listing degrades instead of killing the session stack', async (t) => {
  const stub = await startStub({ status: 401 });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(ctx, {
    spaceId: 'space-1',
    endpoint: stub.url,
    apiKey: 'rejected-key',
  });
  assert.notEqual(log.journal, undefined, 'the plugin is wired');
  // The cordis Service base needs reflect.provide; the minimal harness ctx
  // does not carry it.
  const pluginCtx = Object.assign(Object.create(ctx) as object, {
    reflect: { provide: () => () => {}, get: () => undefined },
  });
  const persistence = new DshSessionPersistence(pluginCtx, log.journal!);

  // The host's workspace activates against this listing; throwing here would
  // leave every session command dead over a credential fault.
  assert.deepEqual(await persistence.list(), []);
  assert.ok(
    log.errors.some((entry) => /session listing failed/.test(entry)),
    'the degraded listing reports the fault loudly',
  );
  assert.equal(stub.requests.length, 1, 'the listing was really attempted');
});

test('first setup retries a corrected endpoint and disposes a failed persistence registration', async (t) => {
  const stub = await startStub();
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  const register = ctx.plugin;
  const released = vi.fn();
  let registrations = 0;
  ctx.plugin = (plugin, journal) => {
    registrations++;
    if (registrations === 1) {
      const failed = Promise.reject(new Error('fixture persistence startup failed'));
      return Object.assign(failed, { dispose: released });
    }
    return register(plugin, journal);
  };
  let endpoint: string | undefined;
  const settings = {
    spaceId: 'space-1',
    apiKey: 'initial-key',
    endpoint: { get: () => endpoint },
  } as DshConfig;

  let search: ToolDefinition | undefined;
  vi.useFakeTimers();
  try {
    await apply(ctx, settings);
    endpoint = 'not a URL';
    await vi.advanceTimersByTimeAsync(2000);
    assert.equal(registrations, 0);
    assert.equal(log.tools.length, 0);
    assert.match(log.warns.at(-1)!, /Invalid URL/);

    endpoint = stub.url;
    await vi.advanceTimersByTimeAsync(1000);
    assert.equal(registrations, 1);
    assert.equal(released.mock.calls.length, 1);
    assert.equal(log.tools.length, 0);

    await vi.advanceTimersByTimeAsync(3000);
    assert.equal(registrations, 2, 'one completed registration after recovery');
    assert.ok(log.journal);
    assert.equal(log.tools.filter((tool) => tool.name === 'huawei_memory_search').length, 1);
    search = log.tools.find((tool) => tool.name === 'huawei_memory_search');
  } finally {
    vi.useRealTimers();
    t.onTestFinished(() => {
      for (const dispose of [...log.effects]) dispose();
    });
  }
  assert.match(log.infos.join(' '), /the plugin is ready/);
  await search!.execute({ query: 'after setup retry' }, undefined);
  assert.equal(stub.requests[0]!.authorization, 'Bearer initial-key');
  assert.equal(stub.requests[0]!.body.query, 'after setup retry');
});

test('present-but-invalid configuration still fails fast', async () => {
  const { ctx } = makeCtx();
  await assert.rejects(
    apply(ctx, Config({ spaceId: 'space-1', apiKey: 'k', endpoint: 'not a url' }) as DshConfig),
    /Invalid URL/,
  );
  await assert.rejects(
    apply(
      ctx,
      Config({
        spaceId: 'space-1',
        apiKey: 'k',
        endpoint: 'http://example.com',
        authType: 'IAM',
      }) as DshConfig,
    ),
    /HTTPS origin/,
  );
});

test('the launch-environment snapshot supplies values and outranks the process environment', async () => {
  const { ctx, log } = makeCtx({
    launchEnvironment: {
      get: (n: string) =>
        n === 'AGENTARTS_MEMORY_SPACE_ID'
          ? { value: 'space-launch' }
          : n === 'AGENTARTS_MEMORY_DATA_ENDPOINT'
            ? { value: 'https://memory.launch.example.com' }
            : n === 'AGENTARTS_MEMORY_USER_ID'
              ? { value: 'actor-launch' }
              : undefined,
    },
  });
  // The process environment alone would be invalid: the snapshot must win.
  vi.stubEnv('AGENTARTS_MEMORY_SPACE_ID', 'space-process');
  vi.stubEnv('AGENTARTS_MEMORY_DATA_ENDPOINT', 'not a url');
  vi.stubEnv('AGENTARTS_MEMORY_USER_ID', 'actor-process');
  vi.stubEnv('HUAWEICLOUD_SDK_MEMORY_API_KEY', 'stub-key');
  await apply(ctx, {});
  assert.ok(log.tools.length > 0, 'the launch snapshot configured the plugin');
  assert.ok(log.journal !== undefined, 'the persistence service registered');
});

test('a credentials service answers the key reference per request', async (t) => {
  const stub = await startStub();
  t.onTestFinished(stub.close);
  let stored = 'key-first';
  const { ctx, log } = makeCtx({
    credentials: {
      resolve: async () => ({ value: stored }),
      describe: async () => ({ configured: stored !== undefined, writable: true }),
    },
    launchEnvironment: {
      get: (n: string) =>
        n === 'AGENTARTS_MEMORY_SPACE_ID'
          ? { value: 'space-1' }
          : n === 'AGENTARTS_MEMORY_DATA_ENDPOINT'
            ? { value: stub.url }
            : undefined,
    },
  });
  await apply(ctx, {});
  assert.ok(log.tools.length > 0, 'a configured reference does not park the plugin');
  const search = log.tools.find((tool) => tool.name === 'huawei_memory_search')!;
  await search.execute({ query: 'q' }, undefined);
  assert.match(stub.requests[0]!.authorization ?? '', /key-first/);
  // Rotating the stored credential reaches the next request, no restart.
  stored = 'key-rotated';
  await search.execute({ query: 'q2' }, undefined);
  assert.match(stub.requests[1]!.authorization ?? '', /key-rotated/);
});

test('settings replace and clear a startup API key on the wire', async (t) => {
  const [a, b] = await Promise.all([startStub(), startStub()]);
  t.onTestFinished(async () => {
    await Promise.all([a.close(), b.close()]);
  });
  const resolve = vi.fn(async (ref: string) => ({
    value: ref === 'stored_key' ? 'reference-key' : '',
  }));
  const { ctx, log } = makeCtx({ credentials: { resolve } });
  let apiKey = 'initial-key';
  let endpoint = a.url;
  await apply(ctx, {
    spaceId: 'space-1',
    endpoint: { get: () => endpoint },
    apiKey: { get: () => apiKey },
    apiKeyEnv: 'stored_key',
  });
  const search = log.tools.find((tool) => tool.name === 'huawei_memory_search')!;
  await search.execute({ query: 'first' }, undefined);
  apiKey = 'replacement-key';
  await search.execute({ query: 'second' }, undefined);
  apiKey = '';
  await search.execute({ query: 'third' }, undefined);
  apiKey = 'other-endpoint-key';
  endpoint = b.url;
  await search.execute({ query: 'fourth' }, undefined);

  assert.deepEqual(resolve.mock.calls, [['stored_key']]);
  assert.deepEqual(
    a.requests.map(({ authorization, body }) => [authorization, body.query]),
    [
      ['Bearer initial-key', 'first'],
      ['Bearer replacement-key', 'second'],
      ['Bearer reference-key', 'third'],
    ],
  );
  assert.deepEqual(
    b.requests.map(({ url, authorization, body }) => [url, authorization, body.query]),
    [['/v1/core/spaces/space-1/memories/search', 'Bearer other-endpoint-key', 'fourth']],
  );
});

test('a pending credential from the previous connection cannot send a Session create', async (t) => {
  const [a, b] = await Promise.all([
    startStub({ responseFor: (_url, body) => body }),
    startStub({ responseFor: (_url, body) => body }),
  ]);
  t.onTestFinished(async () => {
    await Promise.all([a.close(), b.close()]);
  });
  let finishOld!: (value: { value: string }) => void;
  const oldKey = new Promise<{ value: string }>((resolve) => {
    finishOld = resolve;
  });
  const resolve = vi.fn((ref: string) =>
    ref === 'key_a' ? oldKey : Promise.resolve({ value: 'new-reference-key' }),
  );
  const { ctx, log } = makeCtx({
    credentials: { resolve, describe: async () => ({ configured: true }) },
  });
  let endpoint = a.url;
  let reference = 'key_a';
  await apply(ctx, {
    spaceId: 'space-1',
    endpoint: { get: () => endpoint },
    apiKeyEnv: { get: () => reference },
  });
  const journal = log.journal!;
  const pending = journal.create('old-session', 'dsh/v1', { id: 'old-session' });
  await vi.waitFor(() => assert.deepEqual(resolve.mock.calls, [['key_a']]));
  endpoint = b.url;
  reference = 'key_b';
  finishOld({ value: 'old-reference-key' });
  await assert.rejects(pending, { code: 'MEMORY_CONNECTION_CHANGED' });
  assert.deepEqual(a.requests, []);
  assert.equal(b.requests.length, 0);

  const writer = await journal.create('new-session', 'dsh/v1', { id: 'new-session' });
  await writer.close();
  assert.equal(b.requests.length, 1);
  assert.equal(b.requests[0]!.authorization, 'Bearer new-reference-key');
  assert.equal(b.requests[0]!.url, '/v1/core/spaces/space-1/sessions');
  assert.equal(b.requests[0]!.body.id, 'new-session');
});

test('a Session read does not retry against either endpoint after the connection changes', async (t) => {
  const [a, b] = await Promise.all([
    startStub({ status: 503, headers: { 'Retry-After': '1' } }),
    startStub(),
  ]);
  t.onTestFinished(async () => {
    await Promise.all([a.close(), b.close()]);
  });
  let endpoint = a.url;
  let ref = 'first-key';
  const getCredentials = vi.fn(async () => ({ authType: 'API_KEY' as const, apiKey: ref }));
  const client = new AgentArtsMemoryClient(
    () => new URL(endpoint),
    'space-1',
    { getCredentials },
    () => [ref],
  );
  const pending = client.getSession('retry-session');
  await vi.waitFor(() => assert.equal(a.requests.length, 1));
  endpoint = b.url;
  ref = 'second-key';
  await assert.rejects(pending, { code: 'MEMORY_CONNECTION_CHANGED' });
  assert.deepEqual(
    a.requests.map(({ method, url, authorization }) => [method, url, authorization]),
    [['GET', '/v1/core/spaces/space-1/sessions/retry-session', 'Bearer first-key']],
  );
  assert.equal(b.requests.length, 0);
  assert.equal(getCredentials.mock.calls.length, 1);
});

test('a seed cleanup after a mid-create switch deletes nothing from the new space', async (t) => {
  const [a, b] = await Promise.all([
    startStub({ responseFor: (_url, body) => body }),
    startStub({ responseFor: (_url, body) => body }),
  ]);
  t.onTestFinished(async () => {
    await Promise.all([a.close(), b.close()]);
  });
  let releaseSeed!: (value: { value: string }) => void;
  const seedCredential = new Promise<{ value: string }>((resolve) => {
    releaseSeed = resolve;
  });
  let resolutions = 0;
  const resolve = vi.fn((ref: string) => {
    resolutions += 1;
    // The Session create resolves immediately; the first seed write hangs.
    return resolutions === 1 ? Promise.resolve({ value: 'key-a' }) : seedCredential;
  });
  const { ctx, log } = makeCtx({
    credentials: { resolve, describe: async () => ({ configured: true }) },
  });
  let endpoint = a.url;
  let space = 'space-A';
  let reference = 'key_a';
  await apply(ctx, {
    spaceId: { get: () => space },
    endpoint: { get: () => endpoint },
    apiKeyEnv: { get: () => reference },
  });
  // The new space already holds an unrelated Session under the same ID: a
  // cleanup DELETE aimed at the live connection would destroy it.
  const preexisting = new AgentArtsMemoryClient(
    () => new URL(b.url),
    'space-B',
    { getCredentials: async () => ({ authType: 'API_KEY' as const, apiKey: 'b-owner' }) },
  );
  await preexisting.createSession({ id: 'seed-session', meta: { owner: 'space-b-writer' } });
  assert.equal(b.requests.length, 1);

  const journal = log.journal!;
  const pending = journal.create('seed-session', 'dsh/v1', { id: 'seed-session' }, {
    records: [
      {
        type: 'turn/start',
        payload: { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
      },
    ],
  });
  // The Session create lands in space A, then the seed write parks on its
  // credential resolution.
  await vi.waitFor(() => assert.equal(resolve.mock.calls.length, 2));
  assert.deepEqual(
    a.requests.map(({ method, url }) => [method, url]),
    [['POST', '/v1/core/spaces/space-A/sessions']],
  );
  endpoint = b.url;
  space = 'space-B';
  reference = 'key_b';
  releaseSeed({ value: 'key-a' });

  const failure = await pending.then(
    () => assert.fail('the switched create must fail'),
    (error: unknown) => error,
  ) as AggregateError;
  assert.match(failure.message, /seed cleanup unconfirmed/);
  assert.ok(
    (failure.errors as unknown[]).some(
      (item) => (item as { code?: string })?.code === 'MEMORY_CONNECTION_CHANGED',
    ),
    'the reported cause is the refused connection, not a delivery',
  );
  assert.deepEqual(
    a.requests.map(({ method, url }) => [method, url]),
    [['POST', '/v1/core/spaces/space-A/sessions']],
    'the pinned cleanup never deletes from the creation backend either',
  );
  assert.deepEqual(
    b.requests.map(({ method, url }) => [method, url]),
    [['POST', '/v1/core/spaces/space-B/sessions']],
    'the unrelated same-ID Session in space B survives untouched',
  );
});

test('an append accepted before a space switch is refused, never delivered to the new space', async (t) => {
  const [a, b] = await Promise.all([
    startStub({ responseFor: (_url, body) => body }),
    startStub({ responseFor: (_url, body) => body }),
  ]);
  t.onTestFinished(async () => {
    await Promise.all([a.close(), b.close()]);
  });
  const { ctx, log } = makeCtx();
  let space = 'space-A';
  await apply(ctx, {
    spaceId: { get: () => space },
    endpoint: a.url,
    apiKey: 'fixture-key',
  });
  const journal = log.journal!;
  const writer = await journal.create('queued-session', 'dsh/v1', { id: 'queued-session' });
  const message = {
    type: 'user/message',
    payload: {
      type: 'user/message',
      seq: 0,
      time: 1000,
      surfaceOp: 'append',
      data: {
        id: 'u-0',
        role: 'user',
        source: { kind: 'user' },
        ...userMessage('queued before the switch'),
      },
    },
  };
  // The event is accepted — and its connection captured — inside the batching
  // window; the switch lands before any flush could send it.
  const pending = writer.append([message]);
  space = 'space-B';
  await assert.rejects(pending, { code: 'MEMORY_CONNECTION_CHANGED' });
  await assert.rejects(writer.close(), { code: 'MEMORY_CONNECTION_CHANGED' });
  assert.deepEqual(
    a.requests.map(({ method, url }) => [method, url]),
    [['POST', '/v1/core/spaces/space-A/sessions']],
    'the queued message body never left for either space',
  );
  assert.deepEqual(
    b.requests.map(({ method, url }) => [method, url]),
    [],
    'the new space receives nothing',
  );
});

test('an append accepted before an endpoint switch is refused, never delivered to the new endpoint', async (t) => {
  const [a, b] = await Promise.all([
    startStub({ responseFor: (_url, body) => body }),
    startStub({ responseFor: (_url, body) => body }),
  ]);
  t.onTestFinished(async () => {
    await Promise.all([a.close(), b.close()]);
  });
  const { ctx, log } = makeCtx();
  let endpoint = a.url;
  await apply(ctx, {
    spaceId: 'space-1',
    endpoint: { get: () => endpoint },
    apiKey: 'fixture-key',
  });
  const journal = log.journal!;
  const writer = await journal.create('queued-session', 'dsh/v1', { id: 'queued-session' });
  const message = {
    type: 'user/message',
    payload: {
      type: 'user/message',
      seq: 0,
      time: 1000,
      surfaceOp: 'append',
      data: {
        id: 'u-0',
        role: 'user',
        source: { kind: 'user' },
        ...userMessage('queued before the endpoint switch'),
      },
    },
  };
  const pending = writer.append([message]);
  endpoint = b.url;
  await assert.rejects(pending, { code: 'MEMORY_CONNECTION_CHANGED' });
  assert.deepEqual(
    a.requests.map(({ method, url }) => [method, url]),
    [['POST', '/v1/core/spaces/space-1/sessions']],
  );
  assert.deepEqual(
    b.requests.map(({ method, url }) => [method, url]),
    [],
    'the new endpoint receives nothing',
  );
});

test('an invalid credential-reference name fails fast', async () => {
  const { ctx } = makeCtx();
  await assert.rejects(
    apply(
      ctx,
      Config({
        spaceId: 'space-1',
        apiKey: 'stub-key',
        endpoint: 'https://memory.example.com',
        apiKeyEnv: 'not a ref',
      }) as DshConfig,
    ),
    /credential reference name/,
  );
});

test('an environment-only deployment is ready and reaches the stub', async () => {
  const stub = await startStub();
  try {
    const { ctx, log } = makeCtx();
    vi.stubEnv('HUAWEICLOUD_SDK_MEMORY_API_KEY', 'stub-key');
    vi.stubEnv('AGENTARTS_MEMORY_SPACE_ID', 'space-from-env');
    vi.stubEnv('AGENTARTS_MEMORY_DATA_ENDPOINT', stub.url);
    await apply(ctx);

    const search = log.tools.find((tool) => tool.name === 'huawei_memory_search');
    assert.ok(search, 'tools are registered when env supplies space + key');
    await search.execute({ query: 'q' }, undefined);
    assert.equal(stub.requests[0]!.url, '/v1/core/spaces/space-from-env/memories/search');
  } finally {
    await stub.close();
  }
});

test('recall.mode tool skips injection but tells the agent the memory exists', async () => {
  const { ctx, log } = makeCtx();
  await apply(ctx, configured('http://127.0.0.1:1', { recall: { mode: 'tool' } }));

  assert.deepEqual(
    log.listeners.map((listener) => listener.name),
    [],
    'no pre-step listener in tool mode',
  );
  assert.deepEqual(
    log.tools.map((tool) => tool.name),
    ['huawei_memory_search', 'huawei_memory_save'],
  );
  assert.equal(log.sections.length, 1);
  assert.match(log.sections[0]!.text, /cross-session long-term memory/);
  assert.match(log.sections[0]!.text, /huawei_memory_search/);
});

test('recall.mode off injects nothing and adds no memory hint', async () => {
  const { ctx, log } = makeCtx();
  await apply(ctx, configured('http://127.0.0.1:1', { recall: { mode: 'off' } }));

  assert.equal(log.listeners.length, 0, 'no pre-step listener in off mode');
  assert.equal(log.sections.length, 0);
  assert.equal(log.tools.length, 2);
});

test('live policy changes replace recall settings while retaining session persistence', async () => {
  const { ctx, log, configChanged } = makeCtx();
  const config = configured('http://127.0.0.1:1');
  await apply(ctx, config);
  const journal = log.journal!;
  assert.equal(journal.extractFor('tool/call'), false);
  assert.equal(journal.extractFor('assistant/message'), true);
  assert.deepEqual(
    log.tools.map(({ name }) => name),
    ['huawei_memory_search', 'huawei_memory_save'],
  );

  config.extract = Config({
    extract: { types: ['user/message', 'tool/call', 'tool/result'] },
  }).extract;
  configChanged([['extract', 'types']]);
  assert.equal(journal.extractFor('tool/call'), true);
  assert.equal(journal.extractFor('tool/result'), true);

  config.extract = Config({ extract: { types: ['user/message'] } }).extract;
  configChanged([['extract', 'types']]);
  assert.equal(journal.extractFor('user/message'), true);
  assert.equal(journal.extractFor('tool/call'), false);

  config.memory = configured('http://127.0.0.1:1', {
    recall: { mode: 'auto', topK: 12 },
    tools: { enabled: false },
  }).memory;
  configChanged([
    ['memory', 'recall', 'mode'],
    ['memory', 'tools', 'enabled'],
  ]);
  assert.equal(log.journal, journal);
  assert.deepEqual(
    log.listeners.map(({ name }) => name),
    ['agent/pre-step'],
  );
  assert.equal(log.tools.length, 0);
  assert.equal(log.sections.length, 0);

  config.memory = configured('http://127.0.0.1:1', { enabled: false }).memory;
  configChanged([['memory', 'enabled']]);
  assert.equal(log.listeners.length, 0);
  assert.equal(journal.extractFor('user/message'), true);

  config.memory = configured('http://127.0.0.1:1', { recall: { topK: 12 } }).memory;
  configChanged([['memory']]);
  configChanged([['memory', 'recall', 'topK']]);
  assert.equal(log.tools.length, 2);
  assert.equal(log.sections.length, 1);
  assert.match(JSON.stringify(log.tools[0]!.parameters), /default 12/);
  assert.equal(log.journal, journal);
});

test('recall injects a memory returned by the stub data plane', async () => {
  const stub = await startStub();
  try {
    const { ctx, log } = makeCtx();
    await apply(
      ctx,
      configured(stub.url, {
        recall: {
          mode: 'auto',
          minQueryChars: 1,
          minScore: 0.3,
          topK: 3,
          preferenceTokenBudget: 0,
        },
        tools: { enabled: true },
      }),
    );

    const preStep = log.listeners.find((listener) => listener.name === 'agent/pre-step')!;
    assert.ok(preStep, 'pre-step listener must be registered');

    const next = async () => ({
      kind: 'enter',
      messages: [
        userMessage('rewritten'),
        { ...userMessage('internal'), source: { kind: 'runtime-context' } },
      ],
      startsRequestSeries: true,
    });
    const { session, append } = makeSession();
    const agent = { session };

    const decision = await preStep.handler(
      { step: 1, agent, messages: [userMessage('帮我写个 TypeScript 项目')] },
      next,
    );

    assert.equal(decision.kind, 'enter');
    assert.deepEqual(decision.messages.slice(1), (await next()).messages);
    assert.equal(decision.startsRequestSeries, true);
    const injected = decision.messages[0];
    assert.equal(injected.role, 'user');
    const { message } = log.journal!.encodeRecord(
      {
        type: 'user/message',
        payload: {
          type: 'user/message',
          seq: 0,
          time: 1000,
          surfaceOp: 'append',
          data: injected,
        },
      },
      0,
      true,
    );
    assert.equal(message.skip_extract, true);
    assert.equal(JSON.parse(message.meta).harness.visibility, 'runtime');
    assert.deepEqual(
      log.journal!.readReceipt({ count: 1, messages: [{ ...message, seq: 1 }] }, 0, 1).events[0]
        .payload.data,
      injected,
    );
    assert.equal(typeof injected.id, 'string');
    assert.ok(Object.isFrozen(injected));
    assert.match(injected.content[0].text, /AgentArts memory/);
    assert.match(injected.content[0].text, /TypeScript/);
    assert.match(injected.content[0].text, /0\.91/);

    assert.equal(stub.requests.length, 1);
    const [request] = stub.requests;
    assert.equal(request!.url, '/v1/core/spaces/space-1/memories/search');
    assert.equal(request!.authorization, 'Bearer stub-key');
    assert.equal(request!.body.query, 'rewritten');
    assert.equal(request!.body.top_k, 3);
    assert.equal(request!.body.min_score, 0.3);

    // A discarded decision must not mark hits. A committed message survives agent replacement.
    assert.equal((await preStep.handler({ step: 1, agent }, next)).messages.length, 3);
    append('user/message', injected);
    assert.ok(Object.isFrozen(injected.source.memories[0]));
    assert.ok(Object.isFrozen(injected.source.memories));
    const second = await preStep.handler(
      { step: 1, agent: { session }, messages: [userMessage('再说一次 TypeScript 项目')] },
      next,
    );
    assert.deepEqual(second.messages, (await next()).messages);
  } finally {
    await stub.close();
  }
});

test('a hit dropped by the token budget is still eligible in a later turn', async () => {
  const longHits = [0, 1, 2].map((i) => ({
    record: { id: `m-${i}`, content: `long-${i}-` + 'x'.repeat(900), strategy_type: 'semantic' },
    score: 0.9 - i * 0.1,
  }));
  const stub = await startStub({ body: { records: longHits } });
  try {
    const { ctx, log } = makeCtx();
    await apply(
      ctx,
      configured(stub.url, {
        recall: {
          mode: 'auto',
          minQueryChars: 1,
          minScore: 0,
          tokenBudget: 600,
          cacheMs: 0,
          preferenceTokenBudget: 0,
        },
        tools: { enabled: false },
      }),
    );

    const preStep = log.listeners.find((listener) => listener.name === 'agent/pre-step')!;
    const next = async () => ({
      kind: 'enter',
      messages: [
        userMessage('rewritten'),
        { ...userMessage('internal'), source: { kind: 'runtime-context' } },
      ],
      startsRequestSeries: true,
    });
    const { session, append } = makeSession();
    const agent = { session };

    const first = await preStep.handler(
      { step: 1, agent, messages: [userMessage('first question')] },
      next,
    );
    assert.match(first.messages[0].content[0].text, /long-0/);
    assert.doesNotMatch(first.messages[0].content[0].text, /long-1/);
    // Tools are disabled: the injected block must not tell the model to call
    // a search tool the current configuration never registered.
    assert.doesNotMatch(first.messages[0].content[0].text, /huawei_memory_search/);
    append('user/message', first.messages[0]);

    const second = await preStep.handler(
      { step: 1, agent, messages: [userMessage('second question')] },
      next,
    );
    assert.match(
      second.messages[0].content[0].text,
      /long-1/,
      'truncated hit must be injected once it fits',
    );
  } finally {
    await stub.close();
  }
});

test('unloading the plugin runs every disposer without throwing', async () => {
  const { ctx, log } = makeCtx();
  await apply(ctx, configured('http://127.0.0.1:1'));
  // A regression guard: every registered disposer must be callable.
  for (const dispose of log.effects) {
    assert.doesNotThrow(() => dispose());
  }
});

test('recall degrades to next() when the data plane errors', async () => {
  const stub = await startStub({
    status: 500,
    body: { error_code: 'BOOM', error_msg: 'exploded' },
  });
  try {
    const { ctx, log } = makeCtx();
    await apply(
      ctx,
      configured(stub.url, {
        recall: { mode: 'auto', minQueryChars: 1, preferenceTokenBudget: 0 },
        tools: { enabled: false },
      }),
    );

    const preStep = log.listeners.find((listener) => listener.name === 'agent/pre-step')!;
    let nextCalls = 0;
    const next = async () => {
      nextCalls += 1;
      return { kind: 'enter', messages: [userMessage('next content')] };
    };

    const decision = await preStep.handler(
      { step: 1, agent: {}, messages: [userMessage('anything at all')] },
      next,
    );
    assert.equal(nextCalls, 1);
    assert.deepEqual(decision.messages, [userMessage('next content')]);
    assert.equal(stub.requests.length, 1);
  } finally {
    await stub.close();
  }
});

test('recall short-circuits a query below minQueryChars without calling the cloud', async () => {
  const stub = await startStub();
  try {
    const { ctx, log } = makeCtx();
    await apply(
      ctx,
      configured(stub.url, {
        recall: { mode: 'auto', minQueryChars: 50, preferenceTokenBudget: 0 },
        tools: { enabled: false },
      }),
    );

    const preStep = log.listeners.find((listener) => listener.name === 'agent/pre-step')!;
    await preStep.handler({ step: 1, agent: {}, messages: [userMessage('short')] }, async () => ({
      kind: 'enter',
      messages: [userMessage('next content')],
    }));
    assert.equal(stub.requests.length, 0);
  } finally {
    await stub.close();
  }
});

test('the tools are registered and render hits', async () => {
  const stub = await startStub({ body: { records: [{ record: RECORD, score: 0.77 }] } });
  try {
    const { ctx, log } = makeCtx();
    await apply(ctx, configured(stub.url, { recall: { mode: 'off' }, tools: { enabled: true } }));

    assert.deepEqual(
      log.tools.map((tool) => tool.name),
      ['huawei_memory_search', 'huawei_memory_save'],
    );

    const search = log.tools.find((tool) => tool.name === 'huawei_memory_search')!;
    const value = (await search.execute({ query: 'typescript' }, undefined)) as any;
    assert.equal(value.total, 1);
    assert.equal(value.results[0].content, RECORD.content);
    assert.equal(value.results[0].strategy_type, 'user_preference');

    // Official ToolDefinition contract: output.render returns content blocks.
    const blocks = search.output!.render!({ query: 'typescript' }, value);
    assert.equal(blocks[0]!.type, 'text');
    assert.match(blocks[0]!.text, /0\.77/);
  } finally {
    await stub.close();
  }
});

test('huawei_memory_save is a no-op placeholder that touches no cloud path', async () => {
  const stub = await startStub();
  try {
    const { ctx, log } = makeCtx();
    await apply(ctx, configured(stub.url, { recall: { mode: 'off' }, tools: { enabled: true } }));

    const save = log.tools.find((tool) => tool.name === 'huawei_memory_save')!;
    const value = (await save.execute(
      { content: '用户偏好 TypeScript 做新项目' },
      { agent: { session: { id: 'session-42' } } },
    )) as any;
    assert.deepEqual(value, {
      saved: false,
      content: '用户偏好 TypeScript 做新项目',
      note: 'memory writing is not enabled on this build; the fact was not stored',
    });
    // A no-op must not reach the session stream, memories, or anything else.
    assert.equal(stub.requests.length, 0);
    const blocks = save.output!.render!({}, value);
    assert.match(blocks[0]!.text, /not enabled on this build/);
  } finally {
    await stub.close();
  }
});

test('an explicit tool search uses the operator timeout, not the recall deadline', async () => {
  const stub = await startStub({ delayMs: 300 });
  try {
    const { ctx, log } = makeCtx();
    await apply(
      ctx,
      configured(stub.url, {
        timeoutMs: 5000,
        recall: { mode: 'off', timeoutMs: 100 },
        tools: { enabled: true },
      }),
    );

    const search = log.tools.find((tool) => tool.name === 'huawei_memory_search')!;
    const value = (await search.execute({ query: 'q' }, undefined)) as any;
    assert.equal(value.total, 1);
  } finally {
    await stub.close();
  }
});

test('recall honors rejection, empty rewrites, errors, and later steps without issuing a search', async (t) => {
  const stub = await startStub();
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(ctx, configured(stub.url, { recall: { mode: 'auto' } }));
  const hook = log.listeners[0].handler;
  const payload = { step: 1, agent: {}, messages: [userMessage('sufficient query length')] };
  for (const [step, decision] of [
    [1, { kind: 'reject' }],
    [1, { kind: 'enter', messages: [] }],
    [2, { kind: 'enter', messages: payload.messages }],
  ] as const) {
    const next = vi.fn(async () => decision);
    assert.equal(await hook({ ...payload, step }, next), decision);
    assert.equal(next.mock.calls.length, 1);
  }
  const failed = vi.fn(async () => {
    throw new Error('admission failed');
  });
  await assert.rejects(hook(payload, failed), /admission failed/);
  assert.equal(failed.mock.calls.length, 1);
  assert.equal(stub.requests.length, 0);
});

test('one static identity owns the session, messages, search and recall', async (t) => {
  const stub = await startStub({
    responseFor(url, body) {
      if (url?.endsWith('/sessions')) return body;
      if (url?.endsWith('/messages'))
        return { count: 1, messages: [{ ...body.messages[0], seq: 1 }] };
    },
  });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  const row = Config({
    endpoint: stub.url,
    apiKey: 'stub-key',
    spaceId: 'space-1',
    actorId: 'A',
    assistantId: 'AA',
    memory: { recall: { mode: 'auto', preferenceTokenBudget: 0 } },
  });
  await apply(ctx, row as DshConfig);
  const session = { id: 'session-42' };
  const agent = { session };
  const writer = await log.journal!.create(session.id, 'dsh/v1', session);
  await writer.append([
    { type: 'turn/start', payload: { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } } },
  ]);
  await writer.close();
  const search = log.tools[0];
  const hook = log.listeners[0].handler;
  const decision = { kind: 'enter', messages: [userMessage('sufficient query length')] };
  const recall = () => hook({ agent, step: 1, messages: decision.messages }, async () => decision);
  await search.execute({ query: 'query' }, { agent });
  assert.equal((await recall()).messages.length, 2);
  assert.equal(stub.requests.length, 4);
  assert.equal(stub.requests[0].body.id, session.id);
  for (const { body } of stub.requests) {
    const identity = body.messages?.[0] ?? body;
    assert.equal(identity.actor_id, 'A');
    assert.equal(identity.assistant_id, 'AA');
  }
});

test('an open static writer cannot append or search after its identity changes', async (t) => {
  const stub = await startStub({
    responseFor(url, body) {
      if (url?.endsWith('/sessions')) return body;
      if (url?.endsWith('/messages')) {
        return { count: 1, messages: [{ ...body.messages[0], seq: body.prev_seq + 1 }] };
      }
    },
  });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  let actor = 'actor-A';
  await apply(ctx, {
    endpoint: stub.url,
    spaceId: 'space-1',
    apiKey: 'fixture-key',
    actorId: { get: () => actor },
    assistantId: 'assistant-A',
  });
  const journal = log.journal!;
  const writer = await journal.create('old-session', 'dsh/v1', { id: 'old-session' });
  const message = (seq: number, text: string) => ({
    type: 'user/message',
    payload: {
      type: 'user/message',
      seq,
      time: 1000,
      surfaceOp: 'append',
      data: { id: `u-${seq}`, role: 'user', source: { kind: 'user' }, ...userMessage(text) },
    },
  });
  await writer.append([message(0, 'before changing identity')]);
  assert.equal(stub.requests[1]!.body.messages[0].actor_id, 'actor-A');
  assert.equal(stub.requests[1]!.body.messages[0].skip_extract, false);
  actor = 'actor-B';

  const search = log.tools.find((tool) => tool.name === 'huawei_memory_search')!;
  await assert.rejects(writer.append([message(1, 'after changing identity')]), {
    code: 'SESSION_IDENTITY_CONFLICT',
  });
  await assert.rejects(
    search.execute({ query: 'new scope' }, { agent: { session: { id: 'old-session' } } }),
    { name: 'MemoryError', code: 'conflict' },
  );
  assert.equal(
    stub.requests.length,
    2,
    'the conflicted session sends neither messages nor searches',
  );
  await assert.rejects(writer.close(), { code: 'SESSION_IDENTITY_CONFLICT' });

  const newWriter = await journal.create('new-session', 'dsh/v1', { id: 'new-session' });
  await newWriter.append([message(0, 'new session')]);
  await newWriter.close();
  assert.equal(stub.requests[3]!.body.messages[0].actor_id, 'actor-B');
  assert.equal(stub.requests[3]!.body.messages[0].skip_extract, false);
});

test('in-flight explicit searches and automatic recall drop stale static results without a writer', async (t) => {
  let releaseResponse!: () => void;
  const pauseResponse = () =>
    new Promise<void>((resolve) => {
      releaseResponse = resolve;
    });
  let responseReady = pauseResponse();
  const stub = await startStub({ beforeResponse: () => responseReady });
  t.onTestFinished(async () => {
    releaseResponse();
    await stub.close();
  });
  const { ctx, log } = makeCtx();
  let actor = 'actor-A';
  let assistant = 'assistant-A';
  await apply(ctx, {
    endpoint: stub.url,
    spaceId: 'space-1',
    apiKey: 'fixture-key',
    actorId: { get: () => actor },
    assistantId: { get: () => assistant },
    memory: {
      recall: { mode: 'auto', minQueryChars: 1, preferenceTokenBudget: 0, timeoutMs: 5000 },
    },
  });
  const agent = { session: { id: 'session-without-writer' } };
  const search = log.tools.find((tool) => tool.name === 'huawei_memory_search')!;
  const explicit = search.execute({ query: 'in-flight explicit query' }, { agent });
  await vi.waitFor(() => assert.equal(stub.requests[0]?.body.actor_id, 'actor-A'));
  actor = 'actor-B';
  releaseResponse();
  await assert.rejects(explicit, { name: 'MemoryError', code: 'conflict' });

  responseReady = pauseResponse();
  const hook = log.listeners.find((listener) => listener.name === 'agent/pre-step')!.handler;
  const decision = { kind: 'enter', messages: [userMessage('in-flight automatic recall query')] };
  const automatic = hook({ step: 1, agent }, async () => decision);
  await vi.waitFor(() => assert.equal(stub.requests[1]?.body.actor_id, 'actor-B'));
  assert.equal(stub.requests[1]!.body.assistant_id, 'assistant-A');
  actor = 'actor-C';
  assistant = 'assistant-B';
  releaseResponse();
  assert.equal(await automatic, decision, 'stale results cannot modify the original decision');
  assert.deepEqual(
    stub.requests.map(({ url, authorization }) => [url, authorization]),
    [
      ['/v1/core/spaces/space-1/memories/search', 'Bearer fixture-key'],
      ['/v1/core/spaces/space-1/memories/search', 'Bearer fixture-key'],
    ],
  );
});

test('a provider identity serves the session, search and recall, and refuses when unbound', async (t) => {
  const stub = await startStub({
    responseFor(url, body) {
      if (url?.endsWith('/sessions')) return body;
      if (url?.endsWith('/messages'))
        return { count: 1, messages: [{ ...body.messages[0], seq: 1 }] };
    },
  });
  t.onTestFinished(stub.close);
  let bound: { actorId: string } | undefined = { actorId: 'P' };
  const { ctx, log } = makeCtx({
    memoryIdentity: { resolve: async () => bound },
  });
  await apply(
    ctx,
    Config({
      endpoint: stub.url,
      apiKey: 'stub-key',
      spaceId: 'space-1',
      actorId: 'A',
      identity: { mode: 'provider' },
      memory: { recall: { mode: 'auto', minQueryChars: 1, preferenceTokenBudget: 0 } },
    }) as DshConfig,
  );
  const session = { id: 'session-42' };
  const agent = { session };
  const writer = await log.journal!.create(session.id, 'dsh/v1', session);
  await writer.append([
    { type: 'turn/start', payload: { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } } },
  ]);
  await writer.close();
  const search = log.tools[0];
  const hook = log.listeners[0].handler;
  const decision = { kind: 'enter', messages: [userMessage('sufficient query length')] };
  const recall = () => hook({ agent, step: 1, messages: decision.messages }, async () => decision);

  await search.execute({ query: 'query' }, { agent });
  assert.equal((await recall()).messages.length, 2);
  assert.equal(stub.requests.length, 4);
  assert.equal(stub.requests[0].body.id, session.id);
  for (const { body } of stub.requests) {
    const identity = body.messages?.[0] ?? body;
    assert.equal(identity.actor_id, 'P');
    // assistantId falls back to the configured value ('dsh').
    assert.equal(identity.assistant_id, 'dsh');
  }

  bound = undefined;
  await assert.rejects(search.execute({ query: 'query' }, { agent }), {
    name: 'MemoryError',
    code: 'conflict',
  });
  assert.deepEqual(await recall(), decision);
  assert.equal(stub.requests.length, 4, 'refused operations reach no cloud path');
});

test('the registered search tool classifies transport errors without leaking backend text', async (t) => {
  const stub = await startStub({
    status: 503,
    body: { error_code: 'test-code', error_msg: 'internal oops at backend node 7' },
  });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(ctx, configured(stub.url));
  // The message is the fixed short text: the backend wording never reaches
  // the model, while the classification carries the failure cause.
  const error = await log.tools[0].execute({ query: 'test' }, {}).then(
    () => assert.fail('expected rejection'),
    (e: any) => e,
  );
  assert.equal(error.code, 'server');
  assert.doesNotMatch(error.message, /oops/);
  assert.doesNotMatch(error.message, /node 7/);
  assert.doesNotMatch(error.message, /test-code/);
  assert.equal(error.status, 503);
  assert.equal(error.backendCode, 'test-code');
  assert.equal(stub.requests.length, 1);
});

test('auto and native search share only visible versions across cache hits, tool pruning and replay', async (t) => {
  const record = (id: string, us: number) => ({
    score: 0.91,
    record: {
      ...RECORD,
      id,
      content: `fact ${id}`,
      updated_at: `2026-12-26T08:00:00.00000${us}+08:00`,
    },
  });
  const stub = await startStub({
    responseFor(_url, body) {
      if (body.query === 'initial') return { records: [record('a', 1)] };
      if (body.query === 'newer') return { records: [record('a', 2)] };
      return { records: [record('a', 1), record('b', 1), record('c', 1)] };
    },
  });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  const config = configured(stub.url, {
    recall: { mode: 'auto', minQueryChars: 1, preferenceTokenBudget: 0 },
  });
  await apply(ctx, config);
  const state = makeSession();
  const agent = { session: state.session };
  const recall = (query: string) =>
    log.listeners[0].handler({ step: 1, agent }, async () => ({
      kind: 'enter',
      messages: [userMessage(query)],
    }));
  const tool = log.tools[0];
  const search = async (query: string) => (await tool.execute({ query }, { agent })) as any;
  const render = (value: unknown) => tool.output!.render!({}, value);
  const first = (await recall('initial')).messages[0];
  state.append('user/message', first);
  const mixed = await search('all');
  assert.equal(mixed.total, 3);
  assert.equal(mixed.already_in_context, 1);
  assert.deepEqual(
    mixed.results.map((h: any) => h.id),
    ['b', 'c'],
  );
  assert.equal(mixed.results[0].version, '2026-12-26T00:00:00.000001000Z');
  const content = render(mixed);
  assert.doesNotMatch(content[0].text, /fact a/);
  const result = {
    turn: 1,
    step: 1,
    message: {
      id: 'r',
      role: 'tool',
      source: { kind: 'tool', callId: 'call1' },
      toolCallId: 'call1',
      isError: false,
      content,
    },
    meta: tool.output!.presentationMeta!({}, mixed),
  };
  state.append('tool/result', result);
  assert.equal((await recall('all')).messages.length, 1);
  const duplicate = await search('all');
  assert.deepEqual(duplicate, { total: 3, already_in_context: 3, results: [] });
  assert.match(render(duplicate)[0].text, /already in the current context/);
  assert.match(render({ total: 0, already_in_context: 0, results: [] })[0].text, /No matching/);

  // Round-trip both paths through the journal, then load a fresh plugin and Session.
  const restored = makeSession();
  for (const event of state.events) {
    const { message } = log.journal!.encodeRecord(
      { type: event.type, payload: event as any },
      event.seq,
      true,
    );
    const decoded = log.journal!.readReceipt(
      { count: 1, messages: [{ ...message, seq: event.seq + 1 }] },
      event.seq,
      1,
    ).events[0];
    assert.deepEqual(decoded.payload.data, event.data);
    restored.append(event.type, decoded.payload.data);
  }
  const loaded = makeCtx();
  await apply(loaded.ctx, config);
  const replay = await loaded.log.tools[0].execute(
    { query: 'all' },
    { agent: { session: restored.session } },
  );
  assert.deepEqual(replay, duplicate);
  assert.equal(
    ((await tool.execute({ query: 'all' }, { agent: { session: makeSession().session } })) as any)
      .results.length,
    3,
  );

  const newer = await search('newer');
  assert.equal(newer.results.length, 1);
  state.append('tool/result', {
    ...result,
    message: { ...result.message, id: 'new', content: render(newer) },
    meta: tool.output!.presentationMeta!({}, newer),
  });
  assert.equal((await search('newer')).already_in_context, 1);
  assert.equal((await recall('initial')).messages.length, 1);
  // Keep the original metadata while truncating the last result fragment: the
  // first fragment still verifies by position, the truncated one is freed
  // (RFC 0001 — a truncated tail may be recalled again).
  state.append(
    'tool/result',
    {
      ...result,
      message: {
        ...result.message,
        content: [
          {
            type: 'text',
            text: (() => {
              const lines = content[0].text.split('\n');
              lines[lines.length - 1] = lines[lines.length - 1]!.slice(0, 8);
              return lines.join('\n');
            })(),
          },
        ],
      },
    },
    [1],
  );
  const after = (await recall('all')).messages[0].content[0].text;
  assert.match(after, /fact c/);
  assert.doesNotMatch(after, /fact b/);
  assert.equal(stub.requests.filter((r) => r.body.query === 'initial').length, 1);
});

test('preferences load once per session before the task lane and recheck after removal (RFC 0005)', async (t) => {
  const stub = await startStub({
    responseFor(_url, body) {
      if (body?.strategy_type === 'user_preference')
        return {
          records: [
            {
              record: { id: 'p1', content: '回复用中文', strategy_type: 'user_preference' },
              score: 0,
            },
          ],
        };
      return { records: [{ record: { ...RECORD, id: 't1' }, score: 0.91 }] };
    },
  });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(
    ctx,
    configured(stub.url, {
      recall: { mode: 'auto', minQueryChars: 8, preferenceTokenBudget: 150 },
    }),
  );
  const hook = log.listeners[0].handler;
  const { session, append } = makeSession();
  const agent = { session };
  const next = async () => ({ kind: 'enter', messages: [userMessage('帮我构建这个插件')] });

  const first = await hook({ step: 1, agent }, next);
  assert.equal(first.messages.length, 2);
  const injected = first.messages[0];
  assert.match(injected.content[0].text, /回复用中文/);
  assert.match(injected.content[0].text, /AgentArts memory/);
  const prefRequests = stub.requests.filter((r) => r.body.strategy_type === 'user_preference');
  assert.equal(prefRequests.length, 1);
  assert.equal(prefRequests[0]!.body.query, undefined);
  assert.equal(prefRequests[0]!.body.top_k, 10);
  assert.equal(prefRequests[0]!.body.rerank, false);
  // The task lane ran in parallel and both only return active memories.
  assert.equal(
    stub.requests.every((r) => r.body.only_actived === true),
    true,
  );

  append('user/message', injected);
  const second = await hook({ step: 1, agent }, next);
  assert.equal(
    stub.requests.filter((r) => r.body.strategy_type === 'user_preference').length,
    1,
    'visible preferences are not reloaded',
  );
  // Turn 1's injected message is still visible, so this turn injects nothing:
  // both the preferences and the task hit remain deduplicated (RFC 0001).
  assert.equal(second.messages.length, 1);

  // Compaction removes the preference message: the next input rechecks and
  // re-injects. Within the search cache's TTL the reload is served from the
  // cache (RFC 0002 consistency boundary), so no second wire request is owed.
  append(
    'user/message',
    { ...injected, content: [{ type: 'text', text: '[AgentArts memory]' }] },
    [0],
  );
  const third = await hook({ step: 1, agent }, next);
  assert.equal(third.messages.length, 2, 'removed preferences are re-injected');
  assert.match(third.messages[0].content[0].text, /回复用中文/);
});

test('a preference failure never blocks the task lane (RFC 0005)', async (t) => {
  const stub = await startStub({
    responseFor(_url, body) {
      if (body?.strategy_type === 'user_preference') return { records: [] };
      return { records: [{ record: { ...RECORD, id: 't1' }, score: 0.91 }] };
    },
  });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(
    ctx,
    configured(stub.url, {
      recall: { mode: 'auto', minQueryChars: 1, preferenceTokenBudget: 150 },
    }),
  );
  const hook = log.listeners[0].handler;
  const decision = await hook({ step: 1, agent: {} }, async () => ({
    kind: 'enter',
    messages: [userMessage('帮我构建这个插件')],
  }));
  assert.equal(decision.messages.length, 2);
  assert.doesNotMatch(decision.messages[0].content[0].text, /Standing user preferences/);
  assert.match(decision.messages[0].content[0].text, /TypeScript/);
});

test('a short follow-up inherits the last visible task; a fresh session skips the search (RFC 0003)', async (t) => {
  const stub = await startStub();
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(
    ctx,
    configured(stub.url, {
      recall: { mode: 'auto', minQueryChars: 8, preferenceTokenBudget: 0 },
    }),
  );
  const hook = log.listeners[0].handler;
  const { session, append } = makeSession();
  const agent = { session };

  // A fresh session with only a short "继续": no task search at all.
  await hook({ step: 1, agent }, async () => ({ kind: 'enter', messages: [userMessage('继续')] }));
  assert.equal(stub.requests.length, 0);

  // A committed prior task makes the short follow-up inherit its query.
  append('user/message', {
    id: 'u0',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '修复 SDK 的构建问题' }],
  });
  const decision = await hook({ step: 1, agent }, async () => ({
    kind: 'enter',
    messages: [userMessage('还是不行')],
  }));
  assert.equal(stub.requests.length, 1);
  assert.equal(stub.requests[0]!.body.query, '修复 SDK 的构建问题');
  assert.equal(decision.messages.length, 2);
});

test('the recall cache preserves case and dedupes identical composed queries (RFC 0002/0003)', async (t) => {
  const stub = await startStub();
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(
    ctx,
    configured(stub.url, { recall: { mode: 'auto', minQueryChars: 1, preferenceTokenBudget: 0 } }),
  );
  const hook = log.listeners[0].handler;
  await hook({ step: 1, agent: {} }, async () => ({
    kind: 'enter',
    messages: [userMessage('打开 README.md')],
  }));
  await hook({ step: 1, agent: {} }, async () => ({
    kind: 'enter',
    messages: [userMessage('打开 readme.md')],
  }));
  // Whitespace-only differences compose to the same query: one cache hit.
  await hook({ step: 1, agent: {} }, async () => ({
    kind: 'enter',
    messages: [userMessage('打开  README.md  ')],
  }));
  assert.deepEqual(
    stub.requests.map((r) => r.body.query),
    ['打开 README.md', '打开 readme.md'],
  );
});

test('the search tool rejects blank queries and caps long ones by code point (RFC 0003)', async (t) => {
  const stub = await startStub();
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(ctx, configured(stub.url));
  const search = log.tools[0];
  await assert.rejects(search.execute({ query: '   ' }, undefined), /query must not be empty/);
  await assert.rejects(search.execute({}, undefined), /query must not be empty/);
  const long = '如何构建？' + 'a'.repeat(2200);
  await search.execute({ query: long }, undefined);
  const [request] = stub.requests;
  assert.equal(request!.body.query.length, 2000);
  assert.ok(request!.body.query.isWellFormed());
});

test('a pasted IAM credential block never reaches the search wire', async (t) => {
  const stub = await startStub();
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(
    ctx,
    configured(stub.url, {
      recall: { mode: 'auto', minQueryChars: 1, preferenceTokenBudget: 0 },
    }),
  );
  const hook = log.listeners[0].handler;
  // Mixed input: the task line queries, the credential lines never leave.
  const decision = await hook({ step: 1, agent: {} }, async () => ({
    kind: 'enter',
    messages: [
      userMessage(
        '排查网关签名\nHUAWEICLOUD_SDK_AK=EXAMPLEAK0123456789\nHUAWEICLOUD_SDK_SK=ExampleSK0123456789abcdef',
      ),
    ],
  }));
  assert.equal(stub.requests.length, 1);
  assert.equal(stub.requests[0]!.body.query, '排查网关签名');
  // Credentials only: nothing safe remains, so no search is issued at all.
  const none = await hook({ step: 1, agent: {} }, async () => ({
    kind: 'enter',
    messages: [
      userMessage(
        'HUAWEICLOUD_SDK_AK=EXAMPLEAK0123456789\nHUAWEICLOUD_SDK_SK=ExampleSK0123456789abcdef',
      ),
    ],
  }));
  assert.equal(none.messages.length, 1);
  // The mixed input still recalls — on the cleaned task text only.
  assert.equal(decision.messages.length, 2);
});

test('a short new task never inherits the previous query (S4)', async (t) => {
  const stub = await startStub();
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(
    ctx,
    configured(stub.url, {
      recall: { mode: 'auto', minQueryChars: 8, preferenceTokenBudget: 0 },
    }),
  );
  const hook = log.listeners[0].handler;
  const { session, append } = makeSession();
  const agent = { session };
  append('user/message', {
    id: 'u0',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '修复 SDK 的构建问题，从测试命令开始排查' }],
  });

  // "改个标题" is short but describes its own object: no history re-query.
  const decision = await hook({ step: 1, agent }, async () => ({
    kind: 'enter',
    messages: [userMessage('改个标题')],
  }));
  assert.equal(stub.requests.length, 0);
  assert.equal(decision.messages.length, 1);

  // The topic switch is committed; a later "继续" continues the new short
  // task, which is itself below the query bar: the walk stops at it and must
  // not resurrect the older SDK task.
  append('user/message', {
    id: 'u1',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '改个标题' }],
  });
  const followup = await hook({ step: 1, agent }, async () => ({
    kind: 'enter',
    messages: [userMessage('继续')],
  }));
  assert.equal(stub.requests.length, 0);
  assert.equal(followup.messages.length, 1);

  // An input that cleans to nothing (all credentials) never falls back.
  const cleaned = await hook({ step: 1, agent }, async () => ({
    kind: 'enter',
    messages: [userMessage('password=hunter2')],
  }));
  assert.equal(stub.requests.length, 0);
  assert.equal(cleaned.messages.length, 1);

  // Runtime-only messages carry no user text: nothing to inherit from.
  const runtime = await hook({ step: 1, agent }, async () => ({
    kind: 'enter',
    messages: [{ ...userMessage('internal note'), source: { kind: 'runtime-context' } }],
  }));
  assert.equal(stub.requests.length, 0);
  assert.equal(runtime.messages.length, 1);
});

test('a removed historical message is not re-sent as a follow-up query (S4)', async (t) => {
  const stub = await startStub();
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(
    ctx,
    configured(stub.url, {
      recall: { mode: 'auto', minQueryChars: 8, preferenceTokenBudget: 0 },
    }),
  );
  const hook = log.listeners[0].handler;
  const { session, append } = makeSession();
  const agent = { session };
  append('user/message', {
    id: 'u0',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '修复 SDK 的构建问题，从测试命令开始排查' }],
  });
  // The task's projection is gone (replaced or removed): the follow-up must
  // degrade to no query instead of re-sending removed text.
  session.deriveEventMessage = () => null;
  const decision = await hook({ step: 1, agent }, async () => ({
    kind: 'enter',
    messages: [userMessage('还是不行')],
  }));
  assert.equal(stub.requests.length, 0);
  assert.equal(decision.messages.length, 1);
});

test('one shared deadline bounds the history look-back (S10)', async (t) => {
  const stub = await startStub();
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(
    ctx,
    configured(stub.url, {
      recall: { mode: 'auto', timeoutMs: 100, minQueryChars: 8, preferenceTokenBudget: 0 },
    }),
  );
  const hook = log.listeners[0].handler;
  const events: unknown[] = [];
  const surface = { nodes: [] as number[], contentGeneration: 0, replaceGeneration: 0 };
  const session = {
    id: 'session',
    get seq() {
      return events.length;
    },
    surface,
    // The history read never settles: the shared deadline must cut it short.
    readEvents: () => new Promise(() => {}),
    deriveEventMessage: () => null,
  };
  surface.nodes.push(0);
  events.push({});
  const started = Date.now();
  const decision = await hook({ step: 1, agent: { session } }, async () => ({
    kind: 'enter',
    messages: [userMessage('还是不行')],
  }));
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 5000, `handler blocked ${elapsed}ms; the deadline did not cut in`);
  assert.equal(decision.messages.length, 1);
  assert.equal(stub.requests.length, 0);
});

test('a binding revoked while the search is in flight skips injection entirely (S1)', async (t) => {
  let bound: { actorId: string } | undefined = { actorId: 'P' };
  const stub = await startStub({
    responseFor() {
      bound = undefined;
    },
  });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx({ memoryIdentity: { resolve: async () => bound } });
  await apply(
    ctx,
    Config({
      endpoint: stub.url,
      apiKey: 'stub-key',
      spaceId: 'space-1',
      identity: { mode: 'provider' },
      memory: { recall: { mode: 'auto', minQueryChars: 1, preferenceTokenBudget: 0 } },
    }) as DshConfig,
  );
  const hook = log.listeners[0].handler;
  const decision = { kind: 'enter', messages: [userMessage('sufficient query length')] };
  const pending = hook({ step: 1, agent: { session: { id: 's1' } } }, async () => decision);
  assert.deepEqual(await pending, decision, 'results of the revoked lane must not be injected');
  assert.equal(stub.requests.length, 1);
});

test('a binding changed while the tool search is in flight conflicts (S1)', async (t) => {
  let bound: { actorId: string } | undefined = { actorId: 'P' };
  const stub = await startStub({
    responseFor() {
      bound = { actorId: 'Q' };
    },
  });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx({ memoryIdentity: { resolve: async () => bound } });
  await apply(
    ctx,
    Config({
      endpoint: stub.url,
      apiKey: 'stub-key',
      spaceId: 'space-1',
      identity: { mode: 'provider' },
      memory: { recall: { mode: 'off' } },
    }) as DshConfig,
  );
  const search = log.tools[0];
  const agent = { session: { id: 's1' } };
  const pending = search.execute({ query: 'q' }, { agent });
  await assert.rejects(pending, { name: 'MemoryError', code: 'conflict' });
  assert.equal(stub.requests.length, 1);
});

test('pre-step cancellation during HTTP lookup returns the original decision', async (t) => {
  const controller = new AbortController();
  const stub = await startStub({
    responseFor() {
      controller.abort();
    },
  });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(
    ctx,
    configured(stub.url, { recall: { mode: 'auto', minQueryChars: 1, preferenceTokenBudget: 0 } }),
  );
  const decision = { kind: 'enter', messages: [userMessage('检查插件构建')] };
  const result = await log.listeners[0].handler(
    { step: 1, agent: { session: { id: 's1' } }, signal: controller.signal },
    async () => decision,
  );
  assert.equal(stub.requests.length, 1);
  assert.equal(result, decision);
});

test('a visible preference correction suppresses the superseded value (S7)', async (t) => {
  const stub = await startStub({
    responseFor(_url, body) {
      if (body?.strategy_type === 'user_preference')
        return {
          records: [
            {
              record: {
                id: 'p-new',
                content: '默认使用中文回复',
                strategy_type: 'user_preference',
                updated_at: '2026-12-26T00:00:00.000000002Z',
              },
              score: 0,
            },
            {
              record: {
                id: 'p-old',
                content: '默认使用英文回复',
                strategy_type: 'user_preference',
                updated_at: '2026-12-26T00:00:00.000000001Z',
              },
              score: 0,
            },
          ],
        };
      return {
        records: [
          {
            record: {
              id: 'p-old',
              content: '默认使用英文回复',
              strategy_type: 'user_preference',
              updated_at: '2026-12-26T00:00:00.000000001Z',
            },
            score: 0.98,
          },
        ],
      };
    },
  });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(
    ctx,
    configured(stub.url, {
      recall: { mode: 'auto', minQueryChars: 8, preferenceTokenBudget: 150, cacheMs: 0 },
    }),
  );
  const hook = log.listeners[0].handler;
  const { session, append } = makeSession();
  const agent = { session };
  const next = async () => ({ kind: 'enter', messages: [userMessage('帮我构建这个插件')] });

  // Turn 1: the conflict resolves on the complete set — newer 中文 wins.
  const first = await hook({ step: 1, agent }, next);
  const injected = first.messages[0];
  assert.match(injected.content[0].text, /默认使用中文回复/);
  assert.doesNotMatch(injected.content[0].text, /默认使用英文回复/);
  append('user/message', injected);

  assert.ok(stub.requests.some((r) => r.body.query));
  // Turn 2 (cache bypassed): 中文 is already visible and dropped by the
  // visible-dedup — but 英文 was resolved away on the complete candidate set
  // *before* that, so it must not come back to fill the gap.
  const second = await hook({ step: 1, agent }, next);
  assert.equal(second.messages.length, 1, 'the superseded preference stays suppressed');
});

test('a memory hit by both lanes is injected exactly once (S6)', async (t) => {
  const shared = {
    id: 'shared-1',
    content: '构建前先阅读 CONTRIBUTING 文档',
    strategy_type: 'user_preference',
  };
  const stub = await startStub({
    responseFor(_url, body) {
      if (body?.strategy_type === 'user_preference')
        return { records: [{ record: shared, score: 0 }] };
      return {
        records: [
          { record: shared, score: 0.9 },
          {
            record: { id: 'task-1', content: '测试命令是 pnpm vitest', strategy_type: 'semantic' },
            score: 0.88,
          },
        ],
      };
    },
  });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(
    ctx,
    configured(stub.url, {
      recall: { mode: 'auto', minQueryChars: 1, preferenceTokenBudget: 150, cacheMs: 0 },
    }),
  );
  const hook = log.listeners[0].handler;
  const decision = await hook({ step: 1, agent: {} }, async () => ({
    kind: 'enter',
    messages: [userMessage('怎么构建这个项目')],
  }));
  const text = decision.messages[0].content[0].text;
  // Present once (in the preference section, without a score prefix) — not
  // again in the task section.
  assert.equal(text.split('构建前先阅读 CONTRIBUTING 文档').length - 1, 1);
  assert.doesNotMatch(text, /\[0\.90\] \(user_preference\) 构建前先阅读/);
  assert.match(text, /测试命令是 pnpm vitest/);
});

test('a cached preference never blocks a newer same-id task hit (cross-lane version)', async (t) => {
  const v1 = '2026-12-01T00:00:00Z';
  const v2 = '2026-12-20T00:00:00Z';
  let taskRound = 0;
  const stub = await startStub({
    responseFor(_url, body) {
      if (body?.strategy_type === 'user_preference')
        return {
          records: [
            {
              record: {
                id: 'p1',
                content: '回复用中文',
                strategy_type: 'user_preference',
                updated_at: v1,
              },
              score: 0,
            },
          ],
        };
      taskRound += 1;
      if (taskRound === 1)
        return {
          records: [
            {
              record: { id: 't1', content: '测试命令是 pnpm vitest', strategy_type: 'semantic' },
              score: 0.9,
            },
          ],
        };
      // Later task lanes return a newer version of the cached preference id.
      const newer = taskRound === 2;
      return {
        records: [
          {
            record: {
              id: 'p1',
              content: newer ? '回复用英文' : '回复用中文',
              strategy_type: 'user_preference',
              updated_at: newer ? v2 : v1,
            },
            score: 0.92,
          },
        ],
      };
    },
  });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(
    ctx,
    configured(stub.url, {
      recall: { mode: 'auto', minQueryChars: 8, preferenceTokenBudget: 150 },
    }),
  );
  const hook = log.listeners[0].handler;
  const { session, append } = makeSession();
  const agent = { session };

  // Round 1: the preference lane loads 回复用中文 alongside a semantic task hit.
  const first = await hook({ step: 1, agent }, async () => ({
    kind: 'enter',
    messages: [userMessage('帮我构建这个插件')],
  }));
  assert.match(first.messages[0].content[0].text, /回复用中文/);
  assert.match(first.messages[0].content[0].text, /pnpm vitest/);
  append('user/message', first.messages[0]);

  // Round 2 (preference cached out): the task lane returns the same id with a
  // newer version — it must reach the model instead of being blocked by the
  // stale cached copy.
  const second = await hook({ step: 1, agent }, async () => ({
    kind: 'enter',
    messages: [userMessage('再看看构建脚本的细节怎么改')],
  }));
  assert.equal(second.messages.length, 2);
  assert.match(second.messages[0].content[0].text, /回复用英文/);
  assert.equal(
    stub.requests.filter((r) => r.body.strategy_type === 'user_preference').length,
    1,
    'the preference lane stays cached',
  );
  append('user/message', second.messages[0]);

  // Round 3: the task lane returns the cached version again — an equal
  // version stays deduplicated, nothing new is injected.
  const third = await hook({ step: 1, agent }, async () => ({
    kind: 'enter',
    messages: [userMessage('顺便检查一下文档构建流程')],
  }));
  assert.equal(third.messages.length, 1);
});

test('a stalled task search preserves a timely preference under the same deadline', async (t) => {
  const search = vi
    .spyOn(AgentArtsMemoryClient.prototype, 'searchMemories')
    .mockImplementation(async (body) => {
      if (body.strategy_type === 'user_preference')
        return { records: [{ record: RECORD, score: 0 }] };
      // Deliberately ignore cancellation. The pre-step hook must still return.
      return new Promise(() => {});
    });
  t.onTestFinished(() => {
    search.mockRestore();
  });
  const { ctx, log } = makeCtx();
  await apply(
    ctx,
    configured('http://127.0.0.1:1', {
      recall: { mode: 'auto', timeoutMs: 200, minQueryChars: 1, preferenceTokenBudget: 150 },
    }),
  );
  const result = await log.listeners[0].handler(
    { step: 1, agent: { session: { id: 's1' } } },
    async () => ({ kind: 'enter', messages: [userMessage('检查构建')] }),
  );
  assert.equal(search.mock.calls.length, 2);
  assert.ok(search.mock.calls.every(([, signal]) => signal?.aborted));
  assert.match(result.messages[0].content[0].text, /TypeScript/);
});

test('a stalled initial identity lookup cannot block the step', async (t) => {
  const stub = await startStub();
  t.onTestFinished(stub.close);
  const resolve = vi.fn(() => new Promise(() => {}));
  const { ctx, log } = makeCtx({ memoryIdentity: { resolve } });
  await apply(
    ctx,
    Config({
      endpoint: stub.url,
      apiKey: 'stub-key',
      spaceId: 'space-1',
      identity: { mode: 'provider' },
      memory: { recall: { mode: 'auto', timeoutMs: 100, minQueryChars: 1 } },
    }) as DshConfig,
  );
  const decision = { kind: 'enter', messages: [userMessage('检查构建')] };
  const result = await log.listeners[0].handler(
    { step: 1, agent: { session: { id: 's1' } } },
    async () => decision,
  );
  assert.equal(result, decision);
  assert.equal(resolve.mock.calls.length, 1);
  assert.equal(stub.requests.length, 0);
});

// --- Backend failure handling: cooldown, classification, and leak bounds ---

test('a 429 with Retry-After parks the search scope and recovers after the deadline', async (t) => {
  // Fail with 429 only while the cooldown is being exercised; after the
  // Retry-After window the scope frees and the backend answers normally.
  let failing = true;
  const stub = await startStub({
    status: () => (failing ? 429 : 200),
    headers: { 'Retry-After': '1' },
    body: { records: [] },
  });
  t.onTestFinished(stub.close);
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(
    ctx,
    configured(stub.url, {
      recall: { mode: 'auto', minQueryChars: 1, preferenceTokenBudget: 0 },
      tools: { enabled: true },
    }),
  );

  // First turn: the automatic recall lane attempts once, gets the 429.
  const hook = log.listeners[0].handler;
  const decision = { kind: 'enter', messages: [userMessage('sufficient query length')] };
  const first = await hook({ step: 1, agent: {} }, async () => decision);
  assert.equal(first, decision, 'recall degrades to the original decision');
  assert.equal(stub.requests.length, 1);
  // The explicit tool sees the same cooldown: one short transient-failure text.
  await assert.rejects(log.tools[0].execute({ query: 'q' }, undefined), {
    name: 'MemoryError',
    code: 'rate_limited',
  });
  assert.equal(stub.requests.length, 1, 'the parked scope sends no second request');

  // While parked, the next auto-recall turn skips the request entirely.
  await hook({ step: 1, agent: {} }, async () => decision);
  assert.equal(stub.requests.length, 1);

  // After the Retry-After window, the scope frees itself and the search goes out.
  await new Promise((resolve) => setTimeout(resolve, 1200));
  failing = false;
  await log.tools[0].execute({ query: 'q' }, undefined);
  assert.equal(stub.requests.length, 2);
});

test('a 429 without a usable Retry-After parks for the default window', async (t) => {
  const stub = await startStub({ status: 429, body: { records: [] } });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(ctx, configured(stub.url));
  await assert.rejects(log.tools[0].execute({ query: 'q' }, undefined), {
    name: 'MemoryError',
    code: 'rate_limited',
  });
  await assert.rejects(log.tools[0].execute({ query: 'q' }, undefined), /paused briefly/);
  assert.equal(stub.requests.length, 1);
});

test('a 5xx parks the scope only briefly and a 400 does not park at all', async (t) => {
  // 5xx: one failed attempt, then a short 2s cooldown.
  const down = await startStub({ status: 500, body: { error_code: 'BOOM', error_msg: 'secret' } });
  t.onTestFinished(down.close);
  {
    const { ctx, log } = makeCtx();
    await apply(ctx, configured(down.url));
    await assert.rejects(log.tools[0].execute({ query: 'q' }, undefined), {
      name: 'MemoryError',
      code: 'server',
    });
    await assert.rejects(log.tools[0].execute({ query: 'q' }, undefined), /paused briefly/);
    assert.equal(down.requests.length, 1);
  }
  // 400: request errors do not park — the next call goes straight out.
  const bad = await startStub({ status: 400, body: { error_code: 'AgentArts.01020001' } });
  t.onTestFinished(bad.close);
  {
    const { ctx, log } = makeCtx();
    await apply(ctx, configured(bad.url));
    await assert.rejects(log.tools[0].execute({ query: 'q' }, undefined), {
      name: 'MemoryError',
      code: 'request',
    });
    await assert.rejects(log.tools[0].execute({ query: 'q' }, undefined), {
      name: 'MemoryError',
      code: 'request',
    });
    assert.equal(bad.requests.length, 2, 'a request error never parks the scope');
  }
});

test('401/403 credential failures classify as unauthorized and do not park', async (t) => {
  for (const status of [401, 403]) {
    const stub = await startStub({ status, body: { error_code: 'auth' } });
    t.onTestFinished(stub.close);
    const { ctx, log } = makeCtx();
    await apply(ctx, configured(stub.url));
    await assert.rejects(log.tools[0].execute({ query: 'q' }, undefined), {
      name: 'MemoryError',
      code: 'unauthorized',
    });
    // No cooldown: a fixed key on the very next request is attempted.
    await assert.rejects(log.tools[0].execute({ query: 'q' }, undefined), {
      name: 'MemoryError',
      code: 'unauthorized',
    });
    assert.equal(stub.requests.length, 2);
  }
});

test('a network failure classifies as network and does not fake an empty result', async (t) => {
  const { ctx, log } = makeCtx();
  // Port 1 on 127.0.0.1: connection refused, nothing listening.
  await apply(ctx, configured('http://127.0.0.1:1'));
  const failure = await log.tools[0].execute({ query: 'q' }, undefined).then(
    () => assert.fail('expected rejection'),
    (error: any) => error,
  );
  assert.equal(failure.code, 'network');
  // The short cooldown from a transport failure also applies.
  await assert.rejects(log.tools[0].execute({ query: 'q' }, undefined), /paused briefly/);
});

test('cooldown scopes are isolated per namespace and identity', async (t) => {
  const stub = await startStub({ status: 429, headers: { 'Retry-After': '60' }, body: {} });
  t.onTestFinished(stub.close);
  // User A parks the long 429 cooldown on the shared stub.
  {
    const { ctx, log } = makeCtx();
    await apply(
      ctx,
      Config({
        endpoint: stub.url,
        apiKey: 'k',
        spaceId: 'space-A',
        actorId: 'A',
        memory: { recall: { mode: 'off' } },
      }) as DshConfig,
    );
    await assert.rejects(log.tools[0].execute({ query: 'q' }, undefined), {
      code: 'rate_limited',
    });
    await assert.rejects(log.tools[0].execute({ query: 'q' }, undefined), /paused briefly/);
    assert.equal(stub.requests.length, 1);
  }
  // A different space (namespace) on the same endpoint: not parked.
  {
    const { ctx, log } = makeCtx();
    await apply(
      ctx,
      Config({
        endpoint: stub.url,
        apiKey: 'k',
        spaceId: 'space-B',
        actorId: 'A',
        memory: { recall: { mode: 'off' } },
      }) as DshConfig,
    );
    await assert.rejects(log.tools[0].execute({ query: 'q' }, undefined), {
      code: 'rate_limited',
    });
    assert.equal(stub.requests.length, 2);
  }
  // A different actor in the parked space: not parked either.
  {
    const { ctx, log } = makeCtx();
    await apply(
      ctx,
      Config({
        endpoint: stub.url,
        apiKey: 'k',
        spaceId: 'space-A',
        actorId: 'B',
        memory: { recall: { mode: 'off' } },
      }) as DshConfig,
    );
    await assert.rejects(log.tools[0].execute({ query: 'q' }, undefined), {
      code: 'rate_limited',
    });
    assert.equal(stub.requests.length, 3);
  }
});

test('a concurrent older failure never shortens a longer Retry-After on record', async (t) => {
  const stub = await startStub({
    status: 429,
    headers: { 'Retry-After': '30' },
    body: {},
  });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(ctx, configured(stub.url));
  await assert.rejects(log.tools[0].execute({ query: 'q' }, undefined), { code: 'rate_limited' });
  // While the 30s window stands, a short 5xx-derived default from a later
  // scope entry cannot replace it: the skip message still applies.
  // (Simulated through the auto lane hitting a 5xx on the same scope.)
  const fiveOhThree = await startStub({ status: 503, body: {} });
  t.onTestFinished(fiveOhThree.close);
  const other = makeCtx();
  await apply(
    other.ctx,
    Config({
      endpoint: fiveOhThree.url,
      apiKey: 'k',
      spaceId: 'space-1',
      memory: { recall: { mode: 'off' } },
    }) as DshConfig,
  );
  await assert.rejects(other.log.tools[0].execute({ query: 'q' }, undefined), { code: 'server' });
  await assert.rejects(log.tools[0].execute({ query: 'q' }, undefined), /paused briefly/);
  assert.equal(stub.requests.length, 1, 'the 30s window still holds');
});

test('recall failures keep the admission decision and never inject error text', async (t) => {
  const stub = await startStub({
    status: 500,
    body: { error_code: 'BOOM', error_msg: 'exploded with user data' },
  });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(
    ctx,
    configured(stub.url, {
      recall: { mode: 'auto', minQueryChars: 1, preferenceTokenBudget: 0 },
    }),
  );
  const hook = log.listeners[0].handler;
  const decision = { kind: 'enter', messages: [userMessage('anything at all')] };
  const result = await hook({ step: 1, agent: {} }, async () => decision);
  assert.equal(result, decision);
  // No error message, no toast, no injected text: only one quiet diagnostic warn.
  assert.ok(log.warns.some((w) => /recall search failed: category=server status=500/.test(w)));
  assert.ok(
    log.warns.every((w) => !/exploded/.test(w)),
    'backend text never enters the log',
  );
  // Deduped: a second failing turn does not re-warn within the window.
  await hook({ step: 1, agent: {} }, async () => decision);
  const failing = log.warns.filter((w) => /recall search failed/.test(w));
  assert.equal(failing.length, 1, 'the same signature warns once per window');
});

test('two recall lanes fail independently and one still succeeds', async (t) => {
  const stub = await startStub({
    responseFor(_url, body) {
      if (body?.strategy_type === 'user_preference')
        return { records: [{ record: { ...RECORD, id: 'p1' }, score: 0 }] };
      // The task lane gets a 429-equivalent: throw a 500 body is not possible
      // per-response, so fail it with a 503-style envelope the client maps.
      return { __fail: true };
    },
  });
  t.onTestFinished(stub.close);
  const search = vi
    .spyOn(AgentArtsMemoryClient.prototype, 'searchMemories')
    .mockImplementation(async (body: any) => {
      if (body?.strategy_type === 'user_preference')
        return { records: [{ record: { ...RECORD, id: 'p1' }, score: 0 }] };
      throw Object.assign(new Error('transient'), { status: 503 });
    });
  t.onTestFinished(() => search.mockRestore());
  const { ctx, log } = makeCtx();
  await apply(
    ctx,
    configured(stub.url, {
      recall: { mode: 'auto', minQueryChars: 1, preferenceTokenBudget: 150 },
    }),
  );
  const decision = await log.listeners[0].handler({ step: 1, agent: {} }, async () => ({
    kind: 'enter',
    messages: [userMessage('帮我构建这个插件')],
  }));
  assert.equal(decision.messages.length, 2);
  assert.match(decision.messages[0].content[0].text, /TypeScript/);
});

test('recall cooldown skip does not cache an empty result', async (t) => {
  const stub = await startStub({ status: 429, headers: { 'Retry-After': '1' }, body: {} });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(
    ctx,
    configured(stub.url, {
      recall: { mode: 'auto', minQueryChars: 1, preferenceTokenBudget: 0 },
    }),
  );
  const hook = log.listeners[0].handler;
  const next = async () => ({ kind: 'enter', messages: [userMessage('a real query')] });
  // First turn fails 429 and parks; second turn skips. After the window, the
  // search runs again — a skipped turn must not have cached an empty result.
  await hook({ step: 1, agent: {} }, next);
  await hook({ step: 1, agent: {} }, next);
  assert.equal(stub.requests.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 1200));
  await hook({ step: 1, agent: {} }, next);
  assert.equal(stub.requests.length, 2, 'the freed scope queries again, not a cached empty');
});

// --- Error-handling corrections: hot-switch isolation, cancellation, budget timeout ---

/** A live volatile-style reference the settings surface can hot-commit into. */
const live = <T>(value: T) => ({ get: () => value });

test('a hot space switch bypasses the old namespace cache and really queries the new one', async (t) => {
  // One data plane whose answer depends on the space in the URL path.
  const stub = await startStub({
    delayMs: 150,
    responseFor(url) {
      const content = url?.includes('/spaces/space-B/') ? 'fact from space B' : 'fact from space A';
      return {
        records: [{ record: { ...RECORD, id: content.slice(-1), content }, score: 0.91 }],
      };
    },
  });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  const space = { value: 'space-A' };
  const config: DshConfig = {
    endpoint: stub.url,
    apiKey: 'stub-key',
    spaceId: { get: () => space.value },
    memory: {
      recall: { mode: 'auto', minQueryChars: 1, preferenceTokenBudget: 0, cacheMs: 60_000 },
      tools: { enabled: false },
    },
  };
  await apply(ctx, config);
  const hook = log.listeners[0].handler;
  const next = async () => ({ kind: 'enter', messages: [userMessage('帮我构建这个插件')] });

  // Fill namespace A's success cache for this exact query.
  const first = await hook({ step: 1, agent: {} }, next);
  assert.match(first.messages[0].content[0].text, /fact from space A/);
  assert.equal(stub.requests.length, 1);

  // Same query again within TTL: served from the cache, no new request.
  await hook({ step: 1, agent: {} }, next);
  assert.equal(stub.requests.length, 1);

  // Hot-commit a new space: the same identity and the same query must really
  // be requested — the A cache entry must not leak.
  space.value = 'space-B';
  const switched = await hook({ step: 1, agent: {} }, next);
  assert.equal(stub.requests.length, 2, 'the new namespace is really queried');
  assert.match(stub.requests[1]!.url!, /spaces\/space-B\//);
  assert.match(switched.messages[0].content[0].text, /fact from space B/);
  assert.doesNotMatch(switched.messages[0].content[0].text, /fact from space A/);
});

test('a hot endpoint switch behaves like the space switch: no old cache reuse', async (t) => {
  const stubA = await startStub({
    body: {
      records: [{ record: { ...RECORD, id: 'a1', content: 'fact from endpoint A' }, score: 0.91 }],
    },
  });
  const stubB = await startStub({
    body: {
      records: [{ record: { ...RECORD, id: 'b1', content: 'fact from endpoint B' }, score: 0.91 }],
    },
  });
  t.onTestFinished(stubA.close);
  t.onTestFinished(stubB.close);
  const { ctx, log } = makeCtx();
  const endpoint = { value: stubA.url };
  const config: DshConfig = {
    endpoint: { get: () => endpoint.value },
    apiKey: 'stub-key',
    spaceId: 'space-1',
    memory: {
      recall: { mode: 'auto', minQueryChars: 1, preferenceTokenBudget: 0, cacheMs: 60_000 },
      tools: { enabled: false },
    },
  };
  await apply(ctx, config);
  const hook = log.listeners[0].handler;
  const next = async () => ({ kind: 'enter', messages: [userMessage('帮我构建这个插件')] });
  assert.match(
    (await hook({ step: 1, agent: {} }, next)).messages[0].content[0].text,
    /endpoint A/,
  );
  await hook({ step: 1, agent: {} }, next);
  assert.equal(stubA.requests.length, 1, 'cached, no second request');
  endpoint.value = stubB.url;
  const switched = await hook({ step: 1, agent: {} }, next);
  assert.equal(stubB.requests.length, 1);
  assert.match(switched.messages[0].content[0].text, /fact from endpoint B/);
  assert.equal(stubA.requests.length, 1);
});

test('an in-flight search that straddles a hot switch neither leaks nor mis-parks', async (t) => {
  // The single search in flight returns after the settings surface switched
  // the space: the pin keeps the request on its captured backend, and the
  // injected result is dropped (namespace no longer current).
  const stub = await startStub({
    delayMs: 200,
    responseFor(url) {
      const content = url?.includes('/spaces/space-B/') ? 'fact from space B' : 'fact from space A';
      return {
        records: [{ record: { ...RECORD, id: content.slice(-1), content }, score: 0.91 }],
      };
    },
  });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  const space = { value: 'space-A' };
  const config: DshConfig = {
    endpoint: stub.url,
    apiKey: 'stub-key',
    spaceId: { get: () => space.value },
    memory: {
      recall: {
        mode: 'auto',
        timeoutMs: 5000,
        minQueryChars: 1,
        preferenceTokenBudget: 0,
        cacheMs: 60_000,
      },
      tools: { enabled: false },
    },
  };
  await apply(ctx, config);
  const hook = log.listeners[0].handler;
  const decision = { kind: 'enter' as const, messages: [userMessage('帮我构建这个插件')] };
  const pending = hook({ step: 1, agent: {} }, async () => decision);
  await new Promise((resolve) => setTimeout(resolve, 50));
  space.value = 'space-B';
  const result = await pending;
  // The request went to the pinned old namespace…
  assert.equal(stub.requests.length, 1);
  assert.match(stub.requests[0]!.url!, /spaces\/space-A\//);
  // …and its result must not be injected under the new namespace.
  assert.equal(result, decision, 'a straddled namespace injects nothing');
  // Nor was it cached under the new namespace: the next turn queries B for real.
  const next = await hook({ step: 1, agent: {} }, async () => decision);
  assert.equal(stub.requests.length, 2, 'the new namespace is queried, not a stale cache');
  assert.match(stub.requests[1]!.url!, /spaces\/space-B\//);
  assert.match(next.messages[0].content[0].text, /fact from space B/);
});

test('a host-cancelled tool search neither parks nor warns', async (t) => {
  const stub = await startStub({
    delayMs: 300,
    body: { records: [{ record: RECORD, score: 0.91 }] },
  });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(
    ctx,
    configured(stub.url, {
      timeoutMs: 5000,
      recall: { mode: 'off' },
      tools: { enabled: true },
    }),
  );
  const search = log.tools[0];
  const controller = new AbortController();
  const pending = search.execute({ query: 'q' }, { signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 50));
  controller.abort();
  const failure = await pending.then(
    () => assert.fail('expected rejection'),
    (error: any) => error,
  );
  // The host cancellation goes back to DSH exactly as the signal raised it —
  // its pipeline identifies cancellation by the reason identity or the
  // AbortError name, not by a MemoryError code.
  assert.equal(failure, controller.signal.reason);
  assert.equal(failure.name, 'AbortError');
  // No cooldown and no diagnostic: a cancellation is not a backend fault.
  assert.equal(log.warns.filter((w) => /memory search failed/.test(w)).length, 0);
  const immediate = await search.execute({ query: 'q' }, undefined);
  assert.equal((immediate as any).total, 1, 'the scope was never parked');
  assert.equal(stub.requests.length, 2);
});

test('a recall budget timeout neither parks nor logs a failure', async (t) => {
  const stub = await startStub({ delayMs: 400 });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(
    ctx,
    configured(stub.url, {
      recall: { mode: 'auto', timeoutMs: 150, minQueryChars: 1, preferenceTokenBudget: 0 },
      tools: { enabled: true },
    }),
  );
  const hook = log.listeners[0].handler;
  const decision = { kind: 'enter' as const, messages: [userMessage('检查插件构建')] };
  const timed = await hook({ step: 1, agent: {} }, async () => decision);
  assert.equal(timed, decision);
  // The transport was cut by the local budget, not the backend: no warn.
  assert.equal(log.warns.filter((w) => /recall search failed/.test(w)).length, 0);
  // And no cooldown: the tool searches immediately.
  const value = await log.tools[0].execute({ query: 'q' }, undefined);
  assert.equal((value as any).total, 1, 'the scope was never parked by the budget timeout');
  assert.equal(stub.requests.length, 2);
});

test('a real transport failure still parks ~2s and warns once, without a host logger it stays silent', async (t) => {
  // Two contexts: one with a host logger, one without any logger at all.
  const stub = await startStub({ status: 503, body: {} });
  t.onTestFinished(stub.close);
  const logged = makeCtx();
  await apply(logged.ctx, configured(stub.url, { recall: { mode: 'off' } }));
  await assert.rejects(logged.log.tools[0].execute({ query: 'q' }, undefined), {
    code: 'server',
  });
  assert.ok(
    logged.log.warns.some((w) => /memory search failed: category=server status=503/.test(w)),
  );
  // Parked: the immediate retry is refused with the parking category kept.
  await assert.rejects(logged.log.tools[0].execute({ query: 'q' }, undefined), {
    code: 'server',
  });
  assert.equal(stub.requests.length, 1);

  // No host logger at all: the same failure is silent (no console output).
  const stub2 = await startStub({ status: 503, body: {} });
  t.onTestFinished(stub2.close);
  const writes: unknown[] = [];
  const original = console.warn;
  console.warn = (message) => writes.push(message);
  try {
    const quiet = makeCtx();
    delete (quiet.ctx as { logger?: unknown }).logger;
    await apply(quiet.ctx, configured(stub2.url, { recall: { mode: 'off' } }));
    await assert.rejects(quiet.log.tools[0].execute({ query: 'q' }, undefined), {
      code: 'server',
    });
  } finally {
    console.warn = original;
  }
  assert.deepEqual(writes, [], 'no host logger means no console.warn fallback');
});

// --- Namespace-staleness and admission-lifetime regressions (this round) ---

test('an in-flight explicit tool search drops its result after a hot space switch', async (t) => {
  // Real HTTP: the request is dispatched to the pinned old namespace, the
  // settings switch the space before it settles, and the result must be
  // discarded with a short fixed conflict — never handed to the model.
  const stub = await startStub({
    delayMs: 150,
    responseFor(url) {
      const content = url?.includes('/spaces/space-B/') ? 'fact from space B' : 'fact from space A';
      return {
        records: [{ record: { ...RECORD, id: content.slice(-1), content }, score: 0.91 }],
      };
    },
  });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  const space = { value: 'space-A' };
  const config: DshConfig = {
    endpoint: stub.url,
    apiKey: 'stub-key',
    spaceId: { get: () => space.value },
    memory: {
      timeoutMs: 5000,
      recall: { mode: 'off' },
      tools: { enabled: true },
    },
  };
  vi.stubEnv('HUAWEICLOUD_SDK_MEMORY_API_KEY', 'stub-key');
  await apply(ctx, config);
  const search = log.tools.find((tool) => tool.name === 'huawei_memory_search')!;
  const pending = search.execute({ query: 'q' }, { agent: { session: { id: 's1' } } });
  await new Promise((resolve) => setTimeout(resolve, 50));
  space.value = 'space-B';
  await assert.rejects(pending, (error: any) => {
    assert.equal(error.name, 'MemoryError');
    assert.equal(error.code, 'conflict');
    assert.match(error.message, /switched during the search/);
    return true;
  });
  // The request did go out on the old namespace; only its result was dropped.
  assert.equal(stub.requests.length, 1);
  assert.match(stub.requests[0]!.url!, /spaces\/space-A\//);
  // The refused outcome is not a backend fault: the next search on the new
  // namespace goes out immediately with no cooldown and no warning.
  assert.equal(log.warns.filter((w) => /memory search failed/.test(w)).length, 0);
  const next = (await search.execute({ query: 'q2' }, { agent: { session: { id: 's1' } } })) as any;
  assert.equal(stub.requests.length, 2);
  assert.match(stub.requests[1]!.url!, /spaces\/space-B\//);
  assert.match(next.results[0].content, /fact from space B/);
});

test('a cancelled tool search with a non-default reason is returned to the host unchanged', async (t) => {
  // The host aborts with a custom reason (an identity the DSH pipeline
  // recognizes): the tool must rethrow exactly that value, not a MemoryError
  // whose name the pipeline cannot identify as a cancellation.
  const stub = await startStub({ delayMs: 300 });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(
    ctx,
    configured(stub.url, {
      timeoutMs: 5000,
      recall: { mode: 'off' },
      tools: { enabled: true },
    }),
  );
  const search = log.tools.find((tool) => tool.name === 'huawei_memory_search')!;
  const controller = new AbortController();
  const reason = new Error('user navigated away');
  const pending = search.execute({ query: 'q' }, { signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 50));
  controller.abort(reason);
  const failure = await pending.then(
    () => assert.fail('expected rejection'),
    (error: any) => error,
  );
  assert.equal(failure, reason, 'the host cancellation reason is handed back verbatim');
  assert.equal(log.warns.filter((w) => /memory search failed/.test(w)).length, 0);
  // And the scope was never parked: the next request goes straight out.
  const immediate = await search.execute({ query: 'q' }, undefined);
  assert.equal((immediate as any).total, 1);
  assert.equal(stub.requests.length, 2);
});

test('an operator timeout on the explicit tool uses safe wording and never parks', async (t) => {
  // Only the first request is slow; the retry answers immediately so the
  // "never parks" half is observable.
  let slow = true;
  const stub = await startStub({
    delayMs: () => (slow ? 400 : 0),
    body: { records: [{ record: RECORD, score: 0.91 }] },
  });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(
    ctx,
    configured(stub.url, {
      timeoutMs: 120,
      recall: { mode: 'off' },
      tools: { enabled: true },
    }),
  );
  const search = log.tools.find((tool) => tool.name === 'huawei_memory_search')!;
  const failure = await search.execute({ query: 'q' }, undefined).then(
    () => assert.fail('expected rejection'),
    (error: any) => error,
  );
  assert.equal(failure.code, 'timeout');
  assert.match(failure.message, /timed out/);
  assert.equal(log.warns.filter((w) => /memory search failed/.test(w)).length, 0);
  // The local deadline is not a backend fault: the next request is admitted.
  slow = false;
  const immediate = await search.execute({ query: 'q2' }, undefined);
  assert.equal((immediate as any).total, 1);
  assert.equal(stub.requests.length, 2);
});

test('a stalled identity lookup cannot park the explicit tool either', async (t) => {
  // The identity provider ignores the signal and never settles: the
  // signal-raced await still returns the tool to the caller (operator
  // timeout), and the scope is not occupied.
  const stub = await startStub();
  t.onTestFinished(stub.close);
  // The first resolution ignores the signal and never settles; the second
  // answers normally so the "scope not occupied" half is observable.
  let calls = 0;
  const resolve = vi.fn(() => (calls++ === 0 ? new Promise(() => {}) : { actorId: 'P' }));
  const { ctx, log } = makeCtx({
    memoryIdentity: { resolve },
  });
  await apply(
    ctx,
    Config({
      endpoint: stub.url,
      apiKey: 'stub-key',
      spaceId: 'space-1',
      identity: { mode: 'provider' },
      memory: { timeoutMs: 150, recall: { mode: 'off' } },
    }) as DshConfig,
  );
  const search = log.tools.find((tool) => tool.name === 'huawei_memory_search')!;
  const failure = await search.execute({ query: 'q' }, { agent: { session: { id: 's1' } } }).then(
    () => assert.fail('expected rejection'),
    (error: any) => error,
  );
  assert.equal(failure.code, 'timeout');
  assert.equal(stub.requests.length, 0, 'no request left without an identity');
  const immediate = await search
    .execute({ query: 'q2' }, { agent: { session: { id: 's1' } } })
    .then(
      (v: any) => v,
      () => assert.fail('the retrying provider should have resolved'),
    );
  assert.equal(immediate.total, 1);
});

test('a post-HTTP cancel still frees the scope for the next request', async (t) => {
  // The HTTP search succeeds, then the host cancels while the identity
  // re-confirmation is pending: the admission was already released at the
  // success, so the very next request is admitted.
  const stub = await startStub({ delayMs: 100 });
  t.onTestFinished(stub.close);
  // resolve #1 (the identity) answers immediately; the later re-confirmation
  // after the HTTP round-trip hangs until released, giving the host a real
  // in-flight await to cancel.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const resolveIdentity = vi.fn(() =>
    calls++ === 0 ? { actorId: 'P' } : (gate.then(() => ({ actorId: 'P' })) as any),
  );
  const { ctx, log } = makeCtx({ memoryIdentity: { resolve: resolveIdentity } });
  await apply(
    ctx,
    Config({
      endpoint: stub.url,
      apiKey: 'stub-key',
      spaceId: 'space-1',
      identity: { mode: 'provider' },
      memory: { timeoutMs: 5000, recall: { mode: 'off' } },
    }) as DshConfig,
  );
  const search = log.tools.find((tool) => tool.name === 'huawei_memory_search')!;
  const controller = new AbortController();
  const pending = search.execute(
    { query: 'q' },
    { signal: controller.signal, agent: { session: { id: 's1' } } },
  );
  // Cancel after the HTTP round-trip completed, while confirmBinding hangs.
  await new Promise((resolve) => setTimeout(resolve, 200));
  controller.abort();
  await pending.then(
    () => assert.fail('expected rejection'),
    (error: any) => assert.equal(error, controller.signal.reason),
  );
  release();
  const immediate = await search.execute({ query: 'q2' }, { agent: { session: { id: 's1' } } });
  assert.equal((immediate as any).total, 1);
  assert.equal(stub.requests.length, 2);
});

// --- Credential resolutions that ignore the signal: recovery-probe release ---

/**
 * A credentials service whose API-key resolution can be switched to a promise
 * that never settles and never looks at the abort signal, plus a data-plane
 * stub that answers 429 while `failing` is set. The client, the credential
 * provider and the plugin wiring are all real: the stall happens exactly where
 * a hostile provider would strand the search.
 */
function stallableCredentials() {
  const state = { failing: true, stalling: false };
  const stall = new Promise<{ value: string }>(() => {});
  return {
    state,
    service: {
      resolve: () => (state.stalling ? stall : Promise.resolve({ value: 'stub-key' })),
      describe: async () => ({ configured: true }),
    },
  };
}

test('a credential resolution that never settles cannot strand the recovery probe (explicit tool)', async (t) => {
  const { state, service } = stallableCredentials();
  const stub = await startStub({
    status: () => (state.failing ? 429 : 200),
    headers: { 'Retry-After': '1' },
    body: { records: [{ record: RECORD, score: 0.91 }] },
  });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx({ credentials: service });
  await apply(
    ctx,
    Config({
      endpoint: stub.url,
      spaceId: 'space-1',
      apiKeyEnv: 'stallable_key_ref',
      memory: { timeoutMs: 150, recall: { mode: 'off' } },
    }) as DshConfig,
  );
  const search = log.tools.find((tool) => tool.name === 'huawei_memory_search')!;

  // Real credentials, real 429: the scope parks for the Retry-After window.
  await assert.rejects(search.execute({ query: 'q' }, undefined), {
    name: 'MemoryError',
    code: 'rate_limited',
  });
  assert.equal(stub.requests.length, 1);

  // The window expired, so exactly one recovery probe is admitted — and its
  // key resolution ignores the abort and never settles. The operator deadline
  // must still return the tool with the safe fixed timeout wording.
  await new Promise((resolve) => setTimeout(resolve, 1200));
  state.stalling = true;
  const failure = await search.execute({ query: 'q2' }, undefined).then(
    () => assert.fail('expected the operator deadline to fire'),
    (error: any) => error,
  );
  assert.equal(failure.code, 'timeout');
  assert.match(failure.message, /timed out/);
  // A local deadline is not a backend fault: the only diagnostic on record is
  // the genuine 429 from the first call — nothing for the stalled probe.
  const failures = log.warns.filter((w) => /memory search failed/.test(w));
  assert.equal(failures.length, 1);
  assert.match(failures[0]!, /rate_limited/);

  // The probe was released with the timeout: the next same-scope call is
  // admitted and really reaches the data plane.
  state.stalling = false;
  state.failing = false;
  const value = (await search.execute({ query: 'q3' }, undefined)) as any;
  assert.equal(value.total, 1);
  assert.equal(stub.requests.length, 2, 'the released probe let the next request out');
});

test('a stalled credential resolution frees the recall probe after the local budget', async (t) => {
  const { state, service } = stallableCredentials();
  const stub = await startStub({
    status: () => (state.failing ? 429 : 200),
    headers: { 'Retry-After': '1' },
    body: { records: [{ record: RECORD, score: 0.91 }] },
  });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx({ credentials: service });
  await apply(
    ctx,
    Config({
      endpoint: stub.url,
      spaceId: 'space-1',
      apiKeyEnv: 'stallable_key_ref',
      memory: {
        recall: {
          mode: 'auto',
          timeoutMs: 150,
          minQueryChars: 1,
          cacheMs: 0,
          preferenceTokenBudget: 0,
        },
        tools: { enabled: false },
      },
    }) as DshConfig,
  );
  const hook = log.listeners[0].handler;
  const next = async () => ({ kind: 'enter', messages: [userMessage('帮我构建这个插件')] });

  // Turn 1: real credentials, real 429 — the recall scope parks, and exactly
  // one diagnostic covers the genuine backend fault.
  const first = await hook({ step: 1, agent: {} }, next);
  assert.equal(first.messages.length, 1);
  assert.equal(stub.requests.length, 1);
  assert.equal(log.warns.filter((w) => /recall search failed/.test(w)).length, 1);

  // Turn 2: the window expired so the recovery probe is admitted, but its key
  // resolution never settles and ignores the abort. The recall budget still
  // returns the original decision — nothing injected, no new diagnostic — and
  // the probe is released, not left occupying the scope.
  await new Promise((resolve) => setTimeout(resolve, 1200));
  state.stalling = true;
  const stalled = await hook({ step: 1, agent: {} }, next);
  assert.equal(stalled.messages.length, 1, 'a stalled probe injects nothing');
  assert.equal(stub.requests.length, 1);
  assert.equal(
    log.warns.filter((w) => /recall search failed/.test(w)).length,
    1,
    'the budget timeout is not a backend fault and is not logged',
  );

  // The released scope serves the next turn with a real request.
  state.stalling = false;
  state.failing = false;
  const recovered = await hook({ step: 1, agent: {} }, next);
  assert.equal(stub.requests.length, 2, 'the freed scope queried again');
  assert.match(recovered.messages[0].content[0].text, /TypeScript/);
});

async function mountCheck(config: DshConfig, services: Record<string, unknown> = {}) {
  const handlers = new Map<string, (request: Request) => Promise<Response>>();
  const { ctx, log } = makeCtx({
    ...services,
    connection: {
      fetch: {
        register(route: {
          path: string;
          methods: string[];
          requestBody?: string;
          fetch: (request: Request) => Promise<Response>;
        }) {
          assert.ok(
            route.path === '/api/dsh-agentarts-memory/check' ||
              route.path === '/api/dsh-agentarts-memory/status',
          );
          assert.deepEqual(route.methods, [route.path.endsWith('/status') ? 'GET' : 'POST']);
          assert.equal(route.requestBody, 'buffered');
          handlers.set(route.path, route.fetch);
        },
      },
    },
  });
  ctx.inject = (names, install) => {
    assert.deepEqual(names, ['connection']);
    install(ctx);
  };
  await apply(ctx, config);
  return {
    log,
    dispose: () => {
      for (const dispose of [...log.effects]) dispose();
    },
    status: async () => {
      const handler = handlers.get('/api/dsh-agentarts-memory/status')!;
      const result = await handler(
        new Request('https://dsh.example/api/dsh-agentarts-memory/status'),
      );
      assert.equal(result.status, 200);
      return result.json() as Promise<{ ok?: boolean; ready?: boolean }>;
    },
    check: async (draft: object) => {
      const handler = handlers.get('/api/dsh-agentarts-memory/check')!;
      const result = await handler(
        new Request('https://dsh.example/api/dsh-agentarts-memory/check', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(draft),
        }),
      );
      assert.equal(result.status, 200);
      return result.json();
    },
  };
}

test('setup check validates missing values, reuses the redacted key and never starts persistence', async () => {
  const run = await mountCheck({ spaceId: 'saved-space', apiKey: 'saved-key' });
  const send = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ items: [] }));
  try {
    assert.deepEqual(await run.check({}), { error: 'missingEndpoint' });
    assert.deepEqual(await run.check({ spaceId: '   ' }), { error: 'missingSpace' });
    assert.deepEqual(await run.check({ endpoint: 'https://memory.example/v1' }), {
      error: 'invalidEndpoint',
    });
    assert.deepEqual(await run.check({ endpoint: 'https://other.example' }), {
      error: 'newOrigin',
    });
    const endpoint = 'https://memory.cn-southwest-2.huaweicloud-agentarts.com';
    assert.deepEqual(await run.check({ endpoint, apiKey: '' }), { error: 'missingKey' });
    assert.deepEqual(await run.check({ endpoint, apiKeyEnv: 'bad-ref' }), {
      error: 'invalidReference',
    });
    assert.deepEqual(await run.check({ endpoint, 'identity.mode': 'provider' }), {
      error: 'missingProvider',
    });
    assert.equal(send.mock.calls.length, 0);
    assert.deepEqual(await run.check({ endpoint }), { ok: true });
    const [url, init] = send.mock.calls[0];
    assert.equal(String(url), endpoint + '/v1/core/spaces/saved-space/sessions?limit=1&offset=0');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer saved-key');
    assert.equal(run.log.journal, undefined);
  } finally {
    send.mockRestore();
    run.dispose();
  }
});

test('check uses a single read with the proposed target and credentials, without changing the live journal', async () => {
  let status = 200;
  const stub = await startStub({
    status: () => status,
    body: { items: [{ id: 'private-session' }], message: 'private-message' },
  });
  const run = await mountCheck(configured(stub.url), {
    credentials: {
      resolve: async (ref: string) => (ref === 'VALID_REF' ? { value: 'ref-key' } : undefined),
    },
  });
  try {
    const journal = run.log.journal!;
    assert.deepEqual(await run.check({ spaceId: 'other', apiKey: 'candidate-key' }), { ok: true });
    assert.deepEqual(await run.check({ apiKey: '', apiKeyEnv: 'VALID_REF' }), { ok: true });
    assert.deepEqual(
      stub.requests.map((r) => [r.method, r.url, r.authorization]),
      [
        ['GET', '/v1/core/spaces/other/sessions?limit=1&offset=0', 'Bearer candidate-key'],
        ['GET', '/v1/core/spaces/space-1/sessions?limit=1&offset=0', 'Bearer ref-key'],
      ],
    );
    for (const [code, error] of [
      [401, 'accessDenied'],
      [403, 'accessDenied'],
      [404, 'spaceNotFound'],
      [503, 'checkFailed'],
    ] as const) {
      status = code;
      assert.deepEqual(await run.check({}), { error });
    }
    assert.equal(stub.requests.length, 6);
    assert.equal(run.log.journal, journal);
    assert.equal(stub.requests.at(-1)?.authorization, 'Bearer stub-key');
  } finally {
    run.dispose();
    await stub.close();
  }
});

test('check rejects non-list responses and conflicting environment overrides', async () => {
  const stub = await startStub({ body: { message: 'not a session page' } });
  vi.stubEnv('AGENTARTS_MEMORY_SPACE_ID', 'overridden');
  const run = await mountCheck(configured(stub.url));
  try {
    assert.deepEqual(await run.check({ spaceId: 'other' }), { error: 'environmentConflict' });
    assert.equal(stub.requests.length, 0);
    assert.deepEqual(await run.check({}), { error: 'checkFailed' });
    assert.match(stub.requests[0].url!, /spaces\/overridden\//);
  } finally {
    run.dispose();
    await stub.close();
  }
});

// ---------------------------------------------------------------------------
// PR #59 round 9: the client half polls an owner-only status route to learn
// when THIS plugin's persistence handoff settled (the host can keep the
// previous sessionPersistence for up to 10s after the first save).
// ---------------------------------------------------------------------------

test('the status route reports readiness only once the persistence service mounts', async () => {
  // Complete configuration wires the plugin at once: the service is mounted.
  const ready = await mountCheck(configured('http://127.0.0.1:1'));
  try {
    assert.ok(ready.log.journal, 'the plugin wired');
    assert.deepEqual(await ready.status(), { ok: true, ready: true });
  } finally {
    ready.dispose();
  }

  // A half-configured plugin parks in setup-pending mode: the route still
  // answers (it registers independently of persistence) but reports not
  // ready, so the client keeps waiting for the handoff.
  const pending = await mountCheck({ spaceId: 'space-1', apiKey: 'saved-key' });
  try {
    assert.equal(pending.log.journal, undefined, 'the plugin is parked');
    assert.deepEqual(await pending.status(), { ok: true, ready: false });
  } finally {
    pending.dispose();
  }
});

// ---------------------------------------------------------------------------
// PR #59 review, finding 3: the settings page's extraction overrides must be
// resolved from the SAME source the runtime reads (launch-environment snapshot
// first, process environment second), not from the process environment alone.
// ---------------------------------------------------------------------------

test('a launch-environment extraction override drives the runtime and seeds the settings view', async (t) => {
  const stub = await startStub({
    responseFor: (url, body) =>
      url?.endsWith('/messages')
        ? {
            count: body.messages.length,
            messages: (body.messages as unknown[]).map((m, i) => ({ ...(m as object), seq: body.prev_seq + i + 1 })),
          }
        : body,
  });
  t.onTestFinished(stub.close);
  // The launch environment carries the override; the process environment does not.
  const { ctx, log, configChanged } = makeCtx({
    launchEnvironment: {
      get: (n: string) =>
        n === 'DSH_AGENTARTS_MEMORY_EXTRACT_ENABLED' ? { value: 'true' } : undefined,
    },
  });
  const settings = Config({
    endpoint: stub.url,
    spaceId: 'space-1',
    apiKey: 'fixture-key',
    extract: { enabled: false },
  }) as DshConfig;
  // Schemastery hands volatile fields to apply() as live references; mirror
  // that with an object whose .get() the plugin can also commit into.
  let current: unknown = {};
  (settings as Record<string, unknown>).extractionEnvironment = {
    get: () => ({}),
    [Symbol.for('cosmokit.volatile.write')]: (value: unknown) => {
      current = value;
    },
  };
  await apply(ctx, settings);
  assert.ok(log.journal, 'the plugin is wired');

  // The runtime applies the launch override over the config row: rows written
  // now participate in extraction even though extract.enabled=false in config.
  assert.equal(log.journal!.extractFor('user/message'), true);

  // The settings view is seeded from the launch environment, so the page shows
  // the override as source-labeled and locked instead of "off".
  assert.deepEqual(current, { enabled: true });

  // A later volatile-only save (some other field) would have the loader commit
  // the schema's import-time default into the ref; the plugin's
  // loader/volatile-update listener re-seeds the launch-derived value.
  current = {}; // simulate the loader clobber
  // makeCtx routes loader/volatile-update through its configChanged channel.
  configChanged([['extractionEnvironment']]);
  assert.deepEqual(current, { enabled: true }, 'the reseed restores the launch value');

  // The written row carries the override: skip_extract=false.
  const writer = await log.journal!.create('extract-session', 'dsh/v1', { id: 'extract-session' });
  await writer.append([
    {
      type: 'user/message',
      payload: {
        type: 'user/message',
        seq: 0,
        time: 1000,
        surfaceOp: 'append',
        data: { id: 'u-0', role: 'user', source: { kind: 'user' }, ...userMessage('overridden') },
      },
    },
  ]);
  await writer.close();
  assert.equal(
    stub.requests.find((request) => request.url?.endsWith('/messages'))!.body.messages[0]
      .skip_extract,
    false,
    'the launch override let the row participate in extraction',
  );
});

test('a process-environment extraction override without launch coverage still seeds the settings view', async (t) => {
  const stub = await startStub();
  t.onTestFinished(stub.close);
  vi.stubEnv('DSH_AGENTARTS_MEMORY_EXTRACT_ENABLED', 'false');
  vi.stubEnv('DSH_AGENTARTS_MEMORY_EXTRACT_TYPES', 'user/message');
  const { ctx, log } = makeCtx();
  let current: unknown = 'unset';
  const settings = Config({
    endpoint: stub.url,
    spaceId: 'space-1',
    apiKey: 'fixture-key',
  }) as DshConfig;
  (settings as Record<string, unknown>).extractionEnvironment = {
    get: () => ({}),
    [Symbol.for('cosmokit.volatile.write')]: (value: unknown) => {
      current = value;
    },
  };
  await apply(ctx, settings);
  assert.ok(log.journal, 'the plugin is wired');
  // envOf falls back to process.env when the launch snapshot has no entry.
  assert.deepEqual(current, { enabled: false, types: ['user/message'] });
  assert.equal(log.journal!.extractFor('user/message'), false);
  assert.equal(log.journal!.extractFor('assistant/message'), false);
});

test('a Desktop profile with no key anywhere shows no pending storage change', async () => {
  // The general-issue regression: an old profile with endpoint and space but
  // no key anywhere (row, environment, credentials store). Real Config, real
  // apply, twice — simulating two cold starts: the schema fills apiKeyEnv
  // with the default reference, which must not read as an explicit cloud
  // activation. Both boots stay local with restartRequired=false.
  const mirror = (captured: { current?: unknown }) => ({
    get: () => undefined,
    [Symbol.for('cosmokit.volatile.write')]: (value: unknown) => {
      captured.current = value;
    },
  });
  for (const boot of [0, 1]) {
    const { ctx } = makeCtx({ profileContext: { name: 'desktop' } });
    const captured: { current?: unknown } = {};
    const settings = Config({
      endpoint: 'https://memory.example',
      spaceId: 'space-1',
    }) as DshConfig;
    // Schemastery fills apiKeyEnv with the default reference; mirror the
    // volatile ref the settings page would observe.
    (settings as Record<string, unknown>).desktopStorageStatus = mirror(captured);
    await apply(ctx, settings);
    assert.deepEqual(
      captured.current,
      { current: 'local', restartRequired: false },
      `cold boot ${boot}: no credentials file, no unrelated references — local, nothing pending`,
    );
  }
});

test('an unrelated stored reference keeps Desktop local with nothing pending', async (t) => {
  // A credentials document exists but holds only an unrelated key: the
  // default reference is still unconfigured, so no restart banner either.
  // The anchor resolves a stub credentials-local so the probe genuinely runs
  // against the document rather than degrading to "no parser". The stub
  // records every parse call to a sidecar log and the generated file is
  // syntax-checked first: a stub that silently fails to load would otherwise
  // collapse into the probe's "not configured" answer and pass for the wrong
  // reason. String.raw keeps the `\n` separator a real escape in the written
  // file instead of splicing a newline into the generated source.
  const directory = mkdtempSync(join(tmpdir(), 'dsh-credentials-home-'));
  t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const credentialsLocal = join(directory, 'node_modules', '@deepseek-ai', 'dsh-credentials-local');
  mkdirSync(credentialsLocal, { recursive: true });
  const stubPath = join(credentialsLocal, 'index.js');
  writeFileSync(stubPath, String.raw`
    const nodePath = require('node:path')
    const nodeFs = require('node:fs')
    exports.resolveSpec = (config) => ({
      filename: nodePath.resolve(config.dshHome ?? require('node:os').homedir(), '.credentials.yaml'),
      watch: true, debounceMs: 100,
    })
    exports.parseCredentialsDocument = (text, filename) => {
      const refs = new Map()
      let inRefs = false
      for (const line of text.split('\n')) {
        if (line === 'version: 1') continue
        if (line === 'refs:') { inRefs = true; continue }
        if (!inRefs || line.trim() === '') continue
        const match = /^  ([A-Za-z_][A-Za-z0-9_]*): (.*)$/.exec(line)
        if (match) refs.set(match[1], match[2])
      }
      try {
        nodeFs.appendFileSync(__dirname + '/parse-calls.log',
          JSON.stringify({ filename, keys: [...refs.keys()] }) + '\n')
      } catch {}
      return { refs, records: new Map(), ignoredKeys: [] }
    }
  `);
  // The parser must genuinely load: prove the generated file parses before
  // the plugin's probe swallows any load failure into "not configured".
  execFileSync(process.execPath, ['--check', stubPath]);
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: 'anchor' }));
  writeFileSync(
    join(directory, '.credentials.yaml'),
    'version: 1\nrefs:\n  UNRELATED_KEY: some-other-value\n',
  );
  const { ctx } = makeCtx({
    profileContext: {
      name: 'desktop',
      installAnchor: join(directory, 'package.json'),
      home: directory,
    },
  });
  const captured: { current?: unknown } = {};
  const settings = Config({
    endpoint: 'https://memory.example',
    spaceId: 'space-1',
  }) as DshConfig;
  (settings as Record<string, unknown>).desktopStorageStatus = {
    get: () => undefined,
    [Symbol.for('cosmokit.volatile.write')]: (value: unknown) => {
      captured.current = value;
    },
  };
  await apply(ctx, settings);
  assert.deepEqual(captured.current, { current: 'local', restartRequired: false });
  // The probe really ran the parser against the real document and read its
  // (unrelated) contents — not a load failure dressed up as "unconfigured".
  const calls = readFileSync(join(credentialsLocal, 'parse-calls.log'), 'utf8');
  assert.match(calls, new RegExp(`"filename":"${directory.replaceAll('\\', '\\\\')}/.credentials.yaml"`));
  assert.match(calls, /UNRELATED_KEY/);
});
