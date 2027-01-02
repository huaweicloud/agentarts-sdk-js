import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentArtsMemoryClient } from '../../../../packages/dsh-agentarts-memory/src/shared/agentarts-memory-client.js';
import { DshSessionPersistence } from '../../../../packages/dsh-agentarts-memory/src/persistence/session-persistence.js';
import type { SessionJournal } from '../../../../packages/dsh-agentarts-memory/src/persistence/journal.js';
import { makeSession } from './session.js';
import { startStub } from './stub.js';
import { apply, Config, type DshConfig } from '../../../../packages/dsh-agentarts-memory/src/index.js';
import { makeCtx, configured, userMessage } from './plugin-fixture.js';

test('session creation records the plugin build and running DSH version', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-host-source-'));
  t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const installAnchor = join(directory, 'package.json');
  writeFileSync(
    installAnchor,
    JSON.stringify({
      name: '@deepseek-ai/dsh',
      version: '0.2.2-rc.3',
      gitHead: '0123456789abcdef0123456789abcdef01234567',
    }),
  );
  const pluginManifest = new URL(
    '../../../../packages/dsh-agentarts-memory/package.json',
    import.meta.url,
  );
  const pluginVersion = JSON.parse(readFileSync(pluginManifest, 'utf8')).version;
  const sessions = new Map<string, unknown>();
  const stub = await startStub({
    responseFor(url, body) {
      if (body?.id) {
        sessions.set(body.id, body);
        return body;
      }
      const resource = new URL(url ?? '/', 'http://fixture').pathname.split('/').at(-1)!;
      return resource === 'messages' ? { total: 0, offset: 0, items: [] } : sessions.get(resource);
    },
  });
  t.onTestFinished(stub.close);

  const cases = [
    { profile: { installAnchor }, host: { version: '0.2.2-rc.3', commit: '0123456' } },
    { profile: { installAnchor, runtimeVersion: '0.2.3' }, host: { version: '0.2.3' } },
    { profile: undefined, host: { version: null } },
  ];
  for (const [index, { profile, host }] of cases.entries()) {
    const { ctx, log } = makeCtx({ profileContext: profile });
    await apply(ctx, configured(stub.url));
    const id = `session-source-${index}`;
    const writer = await log.journal!.create(id, 'dsh/v1', { id });
    await writer.close();
    const { harness } = stub.requests.at(-1)!.body.meta;
    assert.equal(harness.format, 'dsh/v1');
    assert.equal(harness.source.plugin.version, pluginVersion);
    assert.deepEqual(harness.source.host, host);
    if (index === 1) {
      const fork = await log.journal!.forkRuntimeSession('session-source-0', 'fork-source');
      await fork.close();
      assert.deepEqual(fork.session.meta?.harness?.source, harness.source);
    }
  }
});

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

test('a failed persistence registration is released exactly once and leaves no recall registrations', async (t) => {
  const stub = await startStub();
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  const released = vi.fn();
  ctx.plugin = ((service: unknown, journal: SessionJournal) => {
    const failed = Promise.reject(new Error('fixture persistence startup failed'));
    return Object.assign(failed, { dispose: released });
  }) as typeof ctx.plugin;
  await assert.rejects(
    apply(ctx, configured(stub.url)),
    /fixture persistence startup failed/,
  );
  // The error path disposes the failed registration exactly once: no double
  // release, no leftover tools or pre-step listener from the aborted round.
  assert.equal(released.mock.calls.length, 1);
  assert.equal(log.tools.length, 0);
  assert.equal(log.listeners.length, 0);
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

test('an invalid credential-reference name fails fast only when it is the effective key source', async () => {
  // The reference is the live source (no literal key, no IAM): a malformed
  // name must fail startup rather than fail per request.
  const strict = makeCtx();
  await assert.rejects(
    apply(
      strict.ctx,
      Config({
        spaceId: 'space-1',
        endpoint: 'https://memory.example.com',
        apiKeyEnv: 'not a ref',
      }) as DshConfig,
    ),
    /credential reference name/,
  );
  // A literal key (or IAM) shadows the reference, so a stale invalid name
  // beside it stays inert instead of breaking a working profile.
  const inert = makeCtx();
  await apply(
    inert.ctx,
    Config({
      spaceId: 'space-1',
      apiKey: 'stub-key',
      endpoint: 'https://memory.example.com',
      apiKeyEnv: 'not a ref',
    }) as DshConfig,
  );
  assert.notEqual(inert.log.journal, undefined, 'the shadowed reference does not block startup');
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

/** A fixture whose persistence service is visible once apply mounts its journal. */
function withSessionHistory() {
  const services: Record<string, unknown> = {};
  const made = makeCtx(services);
  Object.defineProperty(services, 'sessionPersistence', {
    configurable: true,
    get: () => (made.log.journal ? { journal: made.log.journal, disposing: false } : undefined),
  });
  return made;
}

test('source sessions survive auto recall and dedup only when history is available', async (t) => {
  const stub = await startStub({
    responseFor(_url, body) {
      const preference = body.strategy_type === 'user_preference';
      return { records: [{
        record: {
          id: preference ? 'p' : 't',
          content: preference ? 'reply in English' : 'build with pnpm',
          strategy_type: preference ? 'user_preference' : 'semantic',
          session_id: preference ? 'preference-source' : 'task-source',
        },
        score: 0.9,
      }] };
    },
  });
  t.onTestFinished(stub.close);
  for (const enabled of [true, false]) {
    const { ctx, log } = withSessionHistory();
    await apply(ctx, configured(stub.url, {
      recall: { mode: 'auto', minQueryChars: 1, preferenceTokenBudget: 120 },
      tools: { enabled },
    }));
    const { session, append } = makeSession();
    const agent = { session };
    const result = await log.listeners[0].handler({ agent, step: 1 }, async () => ({
      kind: 'enter', messages: [userMessage('check build')],
    }));
    const injected = result.messages[0];
    const text = injected.content[0].text;
    assert.match(text, /reply in English/);
    assert.match(text, /build with pnpm/);
    if (!enabled) {
      assert.doesNotMatch(text, /session_id=/);
      continue;
    }
    assert.match(text, /\[session_id=preference-source\] reply in English/);
    assert.match(text, /\[session_id=task-source\] build with pnpm/);
    for (const ref of injected.source.memories) {
      const body = text.slice(ref.start + ref.presentation.contentOffset, ref.end);
      assert.equal(body, ref.id === 'p' ? 'reply in English' : 'build with pnpm');
    }
    append('user/message', injected);
    const search = await log.tools[0]!.execute({ query: 'check build' }, { agent });
    assert.deepEqual(search, { total: 1, already_in_context: 1, results: [] });
  }
});

test('explicit memory search cleans the wire query and rejects a sensitive-only query', async (t) => {
  const stub = await startStub();
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(ctx, configured(stub.url));
  const tool = log.tools[0]!;
  await assert.rejects(tool.execute({ query: 'api_key=example' }, {}), /empty/);
  await tool.execute({ query: 'check build\napi_key=example' }, {});
  assert.equal(stub.requests.length, 1);
  assert.match(stub.requests[0]!.body.query, /check build/);
  assert.doesNotMatch(stub.requests[0]!.body.query, /example/);
});

test('disabled tools discard in-flight search results and refuse stale history calls', async (t) => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const search = vi.spyOn(AgentArtsMemoryClient.prototype, 'searchMemories')
    .mockImplementation(async () => {
      await blocked;
      return { records: [] };
    });
  t.onTestFinished(() => { release(); search.mockRestore(); });
  const { ctx, log, configChanged } = withSessionHistory();
  const endpoint = 'http://127.0.0.1:1';
  const config = configured(endpoint);
  await apply(ctx, config);
  const [tool, , history] = log.tools;
  const pending = tool!.execute({ query: 'check build' }, {});
  await vi.waitFor(() => assert.equal(search.mock.calls.length, 1));
  config.memory = configured(endpoint, { tools: { enabled: false } }).memory;
  configChanged([['memory', 'tools', 'enabled']]);
  release();
  await assert.rejects(pending, { code: 'aborted' });
  await assert.rejects(history!.execute({ query: 'check build' }, {}), { code: 'aborted' });
});

test('recall.mode tool guides search through the tool description without a prompt section', async () => {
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
  assert.equal(log.sections.length, 0, 'no persistent tool prompt section');
  const search = log.tools.find((tool) => tool.name === 'huawei_memory_search')!;
  assert.match(search.description, /Before asking the user to restate context/);
  assert.doesNotMatch(search.description, /huawei_session_history/);

  const hidden = makeCtx();
  await apply(
    hidden.ctx,
    configured('http://127.0.0.1:1', { recall: { mode: 'tool' }, tools: { enabled: false } }),
  );
  assert.equal(hidden.log.sections.length, 0, 'no prompt when the tools are hidden');
  assert.equal(hidden.log.tools.length, 0);
});

test('the mounted session-history tool owns exact-quote routing in both descriptions', async () => {
  const { ctx, log } = withSessionHistory();
  await apply(ctx, configured('http://127.0.0.1:1', { recall: { mode: 'tool' } }));

  assert.deepEqual(
    log.tools.map((tool) => tool.name),
    ['huawei_memory_search', 'huawei_memory_save', 'huawei_session_history'],
  );
  assert.equal(log.sections.length, 0);
  const search = log.tools.find((tool) => tool.name === 'huawei_memory_search')!;
  const history = log.tools.find((tool) => tool.name === 'huawei_session_history')!;
  assert.match(search.description, /use huawei_session_history directly/i);
  assert.match(search.description, /inspect its result before deciding whether to search memory/);
  assert.match(search.description, /pass its session_id to huawei_session_history/);
  assert.match(history.description, /exact quotes or chronology/);
  assert.match(history.description, /stop searching/);
  assert.match(history.description, /returned offset/);
  assert.match(JSON.stringify(history.parameters), /16-24/);
});

test('recall.mode off injects nothing and adds no memory hint', async () => {
  const { ctx, log } = makeCtx();
  await apply(ctx, configured('http://127.0.0.1:1', { recall: { mode: 'off' } }));

  assert.equal(log.listeners.length, 0, 'no pre-step listener in off mode');
  assert.equal(log.sections.length, 0);
  assert.equal(log.tools.length, 2);
  const search = log.tools.find((tool) => tool.name === 'huawei_memory_search')!;
  assert.doesNotMatch(search.description, /Before asking the user to restate|clearly missing/);
  assert.doesNotMatch(search.description, /huawei_session_history/);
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

  config.memory = configured('http://127.0.0.1:1', {
    recall: { mode: 'auto', topK: 12 },
  }).memory;
  configChanged([['memory']]);
  configChanged([['memory', 'recall', 'topK']]);
  assert.equal(log.tools.length, 2);
  assert.equal(log.sections.length, 0);
  assert.match(JSON.stringify(log.tools[0]!.parameters), /default 12/);
  assert.match(log.tools[0]!.description, /clearly missing from the current context/);
  assert.equal(log.journal, journal);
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
