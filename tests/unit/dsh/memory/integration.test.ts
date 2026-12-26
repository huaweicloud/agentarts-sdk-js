import { afterEach, beforeEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import {
  apply,
  Config,
  type DshConfig,
} from '../../../../packages/dsh-agentarts-memory/src/index.js';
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
  };
  const ctx = {
    async plugin(_service: unknown, journal: SessionJournal) {
      log.journal = journal;
    },
    on(name: string, handler: any) {
      log.listeners.push({ name, handler });
      return () => {};
    },
    effect(run: () => any) {
      const dispose = run();
      log.effects.push(typeof dispose === 'function' ? dispose : () => {});
      return () => (typeof dispose === 'function' ? dispose() : undefined);
    },
    get(name: string) {
      if (name === 'systemPrompt')
        return { section: (section: any) => (log.sections.push(section), () => {}) };
      if (Object.prototype.hasOwnProperty.call(services, name)) return services[name];
      return undefined;
    },
    reflect: { get: () => undefined },
    tools: { register: (definition: ToolDefinition) => (log.tools.push(definition), () => {}) },
  };
  return {
    ctx: ctx as unknown as import('../../../../packages/dsh-agentarts-memory/src/types.js').ToolContext,
    log,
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

test('a missing space fails before registering any plugin or tools', async () => {
  const { ctx, log } = makeCtx();
  await assert.rejects(apply(ctx, {}), /AGENTARTS_MEMORY_SPACE_ID/);
  assert.equal(log.journal, undefined);
  assert.equal(log.tools.length, 0);
});

test('API_KEY authentication requires a key even for a local endpoint', async () => {
  const { ctx, log } = makeCtx();
  await assert.rejects(
    apply(ctx, { spaceId: 'space-1', endpoint: 'http://127.0.0.1:1' }),
    /HUAWEICLOUD_SDK_MEMORY_API_KEY/,
  );
  assert.equal(log.journal, undefined);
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

test('the registered search tool classifies transport errors', async (t) => {
  const stub = await startStub({
    status: 503,
    body: { error_code: 'test-code', error_msg: 'unavailable' },
  });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(ctx, configured(stub.url));
  await assert.rejects(log.tools[0].execute({ query: 'test' }, {}), {
    name: 'MemoryError',
    code: 'http',
    message: /test-code.*unavailable/,
  });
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
