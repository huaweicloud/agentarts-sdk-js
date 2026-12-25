/**
 * End-to-end: the memory-feature mounting against a local stub of the AgentArts
 * Memory data plane. No SDK, no network, no credentials — this runs anywhere.
 */

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { applyMemoryFeatures } from '../../../../packages/dsh-agentarts-memory/src/index.js';
import { resolveConfig } from '../../../../packages/dsh-agentarts-memory/src/memory/memory-config.js';
import type { ToolDefinition } from '../../../../packages/dsh-agentarts-memory/src/types.js';

const RECORD = {
  id: 'mem-1',
  content: '用户偏好 TypeScript 做新项目',
  strategy_type: 'user_preference',
};

/** One request recorded by the stub server. */
interface RecordedRequest {
  method: string | undefined;
  url: string | undefined;
  authorization: string | undefined;
  body: any;
}

/**
 * Start a stub server that records requests and answers with one canned body.
 *
 * @param options - status, canned body, optional delay of every response
 */
async function startStub(
  options: {
    status?: number;
    body?: unknown;
    delayMs?: number;
    responseFor?: (body: unknown) => unknown;
  } = {},
) {
  const requests: RecordedRequest[] = [];
  const status = options.status ?? 200;
  const body = options.body ?? { records: [{ record: RECORD, score: 0.91 }] };

  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => {
      raw += chunk;
    });
    request.on('end', () => {
      const requestBody = raw === '' ? undefined : JSON.parse(raw);
      requests.push({
        method: request.method,
        url: request.url,
        authorization: request.headers.authorization,
        body: requestBody,
      });
      // The save tool appends to the conversation stream: the session head
      // must look like the runtime session store's own stream, and the tail
      // read reports the current message count.
      const sessionHead = {
        id: 'session-42',
        meta: { harness: { storage: 'messages/v1', format: 'dsh/v1' } },
      };
      let answer: unknown = body;
      if (request.method === 'GET' && request.url?.endsWith('/session-42')) answer = sessionHead;
      else if (request.method === 'GET' && request.url?.includes('/session-42/messages'))
        answer = { total: 0, items: [] };
      else if (request.method === 'POST' && request.url?.endsWith('/session-42/messages'))
        answer = { count: 1, messages: [{ id: 'row-9' }] };
      const send = () => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify(
            options.responseFor?.(requestBody) ?? answer,
          ),
        );
      };
      if (options.delayMs !== undefined) setTimeout(send, options.delayMs);
      else send();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Minimal Cordis-shaped context that records registrations. */
function makeCtx() {
  const log = {
    tools: [] as ToolDefinition[],
    listeners: [] as Array<{ name: string; handler: any }>,
    sections: [] as Array<{ name: string; order: number; text: string }>,
    commands: [] as Array<{ name: string; handler: any }>,
    effects: [] as Array<() => void>,
  };
  const actors = new WeakMap<object, string | null>();
  const ctx = {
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
      if (name === 'commands')
        return { register: (command: any) => (log.commands.push(command), () => {}) };
      if (name === 'agentartsMemoryActor')
        return { forSession: (session: object) => actors.get(session) };
      return undefined;
    },
    reflect: { get: () => undefined },
    tools: { register: (definition: ToolDefinition) => (log.tools.push(definition), () => {}) },
  };
  return {
    ctx: ctx as unknown as import('../../../../packages/dsh-agentarts-memory/src/types.js').ToolContext,
    log,
    actors,
  };
}

const userMessage = (text: string) => ({ content: [{ type: 'text', text }] });

// Pass an empty env so an exported AGENTARTS_MEMORY_* on the developer's machine
// cannot leak into these assertions.
const CONFIGURED = (url: string, overrides: Record<string, unknown> = {}) =>
  resolveConfig(
    {
      enabled: true,
      spaceId: 'space-1',
      apiKeyEnv: 'STUB_MEMORY_KEY',
      endpoint: url,
      ...overrides,
    },
    {},
  );

test('the master switch registers nothing at all', () => {
  const { ctx, log } = makeCtx();
  applyMemoryFeatures(ctx, CONFIGURED('http://127.0.0.1:1', { enabled: false }), {});
  assert.deepEqual(
    {
      tools: log.tools.length,
      listeners: log.listeners.length,
      sections: log.sections.length,
      commands: log.commands.length,
      effects: log.effects.length,
    },
    { tools: 0, listeners: 0, sections: 0, commands: 0, effects: 0 },
  );
});

test('an unconfigured plugin stays mounted but offers no tools', () => {
  const { ctx, log } = makeCtx();
  applyMemoryFeatures(ctx, CONFIGURED('http://127.0.0.1:1'), {});
  assert.equal(log.tools.length, 0, 'no tool that cannot work');
  assert.equal(log.commands.length, 1, 'status command remains available');
  // The default recall mode is `tool`: no pre-step listener is registered.
  assert.deepEqual(
    log.listeners.map((listener) => listener.name),
    [],
  );
  assert.equal(log.sections.length, 0, 'no tool guidance without a ready space');
});

test('an environment-only deployment is ready and reaches the stub', async () => {
  const stub = await startStub();
  try {
    const { ctx, log } = makeCtx();
    // No config at all beyond the apiKeyEnv: the hosted contract is env-only.
    applyMemoryFeatures(
      ctx,
      {
        apiKeyEnv: 'STUB_MEMORY_KEY',
        recall: { enabled: false },
      },
      {
        STUB_MEMORY_KEY: 'stub-key',
        AGENTARTS_MEMORY_SPACE_ID: 'space-from-env',
        AGENTARTS_MEMORY_DATA_ENDPOINT: stub.url,
      },
    );

    const status = await log.commands[0]!.handler({ rawInput: '' });
    assert.match(status.text, /status: ready/);
    assert.match(status.text, /space-from-env/);

    const search = log.tools.find((tool) => tool.name === 'huawei_memory_search');
    assert.ok(search, 'tools are registered when env supplies space + key');
    await search.execute({ query: 'q' }, undefined);
    assert.equal(stub.requests[0]!.url, '/v1/core/spaces/space-from-env/memories/search');
  } finally {
    await stub.close();
  }
});

test('recall.mode tool skips injection but tells the agent the memory exists', () => {
  const { ctx, log } = makeCtx();
  applyMemoryFeatures(ctx, CONFIGURED('http://127.0.0.1:1', { recall: { mode: 'tool' } }), {
    STUB_MEMORY_KEY: 'stub-key',
  });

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

test('recall.mode off injects nothing and adds no memory hint', () => {
  const { ctx, log } = makeCtx();
  applyMemoryFeatures(ctx, CONFIGURED('http://127.0.0.1:1', { recall: { mode: 'off' } }), {
    STUB_MEMORY_KEY: 'stub-key',
  });

  assert.equal(log.listeners.length, 0, 'no pre-step listener in off mode');
  assert.equal(log.sections.length, 1, 'tool guidance is still registered');
  assert.doesNotMatch(log.sections[0]!.text, /cross-session long-term memory/);
});

test('recall injects a memory returned by the stub data plane', async () => {
  const stub = await startStub();
  try {
    const { ctx, log } = makeCtx();
    applyMemoryFeatures(
      ctx,
      CONFIGURED(stub.url, {
        recall: { enabled: true, minQueryChars: 1, minScore: 0.3, topK: 3 },
        tools: { enabled: true },
      }),
      { STUB_MEMORY_KEY: 'stub-key' },
    );

    const preStep = log.listeners.find((listener) => listener.name === 'agent/pre-step')!;
    assert.ok(preStep, 'pre-step listener must be registered');

    const next = async () => ({ kind: 'enter', messages: 'NEXT' });
    // One agent object across both calls: the dedupe map is keyed by identity.
    const agent = { id: 'agent-1' };

    const decision = await preStep.handler(
      { agent, messages: [userMessage('帮我写个 TypeScript 项目')] },
      next,
    );

    assert.equal(decision.kind, 'enter');
    assert.equal(decision.messages.length, 2, 'injected message plus the original one');
    const injected = decision.messages[0];
    assert.equal(injected.role, 'user');
    assert.equal(typeof injected.id, 'string');
    assert.ok(Object.isFrozen(injected));
    assert.match(injected.content[0].text, /AgentArts memory/);
    assert.match(injected.content[0].text, /TypeScript/);
    assert.match(injected.content[0].text, /0\.91/);

    assert.equal(stub.requests.length, 1);
    const [request] = stub.requests;
    assert.equal(request!.url, '/v1/core/spaces/space-1/memories/search');
    assert.equal(request!.authorization, 'Bearer stub-key');
    assert.equal(request!.body.query, '帮我写个 TypeScript 项目');
    assert.equal(request!.body.top_k, 3);
    assert.equal(request!.body.min_score, 0.3);

    // The same memory must not be injected twice within one agent's lifetime.
    const second = await preStep.handler(
      { agent, messages: [userMessage('再说一次 TypeScript 项目')] },
      next,
    );
    assert.equal(second.messages, 'NEXT', 'no re-injection for an already-seen memory');
  } finally {
    await stub.close();
  }
});

test('a hit dropped by the token budget is still eligible in a later step', async () => {
  const longHits = [0, 1, 2].map((i) => ({
    record: { id: `m-${i}`, content: `long-${i}-` + 'x'.repeat(900), strategy_type: 'semantic' },
    score: 0.9 - i * 0.1,
  }));
  const stub = await startStub({ body: { records: longHits } });
  try {
    const { ctx, log } = makeCtx();
    applyMemoryFeatures(
      ctx,
      CONFIGURED(stub.url, {
        recall: {
          mode: 'auto',
          minQueryChars: 1,
          minScore: 0,
          maxInjectTokens: 600,
          cacheMs: 0,
        },
        tools: { enabled: false },
      }),
      { STUB_MEMORY_KEY: 'stub-key' },
    );

    const preStep = log.listeners.find((listener) => listener.name === 'agent/pre-step')!;
    const next = async () => ({ kind: 'enter', messages: 'NEXT' });
    const agent = { id: 'agent-budget' };

    const first = await preStep.handler({ agent, messages: [userMessage('first question')] }, next);
    assert.match(first.messages[0].content[0].text, /long-0/);
    assert.doesNotMatch(first.messages[0].content[0].text, /long-1/);

    const second = await preStep.handler(
      { agent, messages: [userMessage('second question')] },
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

test('unloading the plugin runs every disposer without throwing', () => {
  const { ctx, log } = makeCtx();
  applyMemoryFeatures(ctx, CONFIGURED('http://127.0.0.1:1'), { STUB_MEMORY_KEY: 'stub-key' });
  // The old code registered a disposer that called gateway.close(), which
  // does not exist; invoking it threw and broke unwinding.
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
    applyMemoryFeatures(
      ctx,
      CONFIGURED(stub.url, {
        recall: { enabled: true, minQueryChars: 1 },
        tools: { enabled: false },
      }),
      { STUB_MEMORY_KEY: 'stub-key' },
    );

    const preStep = log.listeners.find((listener) => listener.name === 'agent/pre-step')!;
    let nextCalls = 0;
    const next = async () => {
      nextCalls += 1;
      return { kind: 'enter', messages: 'NEXT' };
    };

    const decision = await preStep.handler(
      { agent: {}, messages: [userMessage('anything at all')] },
      next,
    );
    assert.equal(nextCalls, 1);
    assert.equal(decision.messages, 'NEXT');
  } finally {
    await stub.close();
  }
});

test('recall short-circuits a query below minQueryChars without calling the cloud', async () => {
  const stub = await startStub();
  try {
    const { ctx, log } = makeCtx();
    applyMemoryFeatures(
      ctx,
      CONFIGURED(stub.url, {
        recall: { enabled: true, minQueryChars: 50 },
        tools: { enabled: false },
      }),
      { STUB_MEMORY_KEY: 'stub-key' },
    );

    const preStep = log.listeners.find((listener) => listener.name === 'agent/pre-step')!;
    await preStep.handler({ agent: {}, messages: [userMessage('short')] }, async () => ({
      kind: 'enter',
      messages: 'NEXT',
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
    applyMemoryFeatures(
      ctx,
      CONFIGURED(stub.url, { recall: { enabled: false }, tools: { enabled: true } }),
      { STUB_MEMORY_KEY: 'stub-key' },
    );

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
    applyMemoryFeatures(
      ctx,
      CONFIGURED(stub.url, { recall: { mode: 'off' }, tools: { enabled: true } }),
      { STUB_MEMORY_KEY: 'stub-key' },
    );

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
    applyMemoryFeatures(
      ctx,
      CONFIGURED(stub.url, {
        timeoutMs: 5000,
        recall: { mode: 'off', timeoutMs: 100 },
        tools: { enabled: true },
      }),
      { STUB_MEMORY_KEY: 'stub-key' },
    );

    const search = log.tools.find((tool) => tool.name === 'huawei_memory_search')!;
    const value = (await search.execute({ query: 'q' }, undefined)) as any;
    assert.equal(value.total, 1);
  } finally {
    await stub.close();
  }
});

test('the status command reports switches and endpoint', async () => {
  const stub = await startStub();
  try {
    const { ctx, log } = makeCtx();
    applyMemoryFeatures(ctx, CONFIGURED(stub.url, {}), { STUB_MEMORY_KEY: 'stub-key' });
    const status = await log.commands[0]!.handler({ rawInput: '' });
    assert.equal(status.kind, 'success');
    assert.match(status.text, /switches: plugin on · tools on · recall tool/);
    assert.match(status.text, /status: ready/);
    assert.match(status.text, new RegExp(`endpoint: ${stub.url}`));
    assert.match(status.text, /extraction: off/);
    assert.match(status.text, /agentarts help/);
  } finally {
    await stub.close();
  }
});

test('/agentarts help lists what the plugin does and what it does not', async () => {
  const { ctx, log } = makeCtx();
  applyMemoryFeatures(ctx, CONFIGURED('http://127.0.0.1:1', { recall: { mode: 'tool' } }), {
    STUB_MEMORY_KEY: 'stub-key',
  });

  const help = await log.commands[0]!.handler({ rawInput: 'help' });
  assert.equal(help.kind, 'success');
  assert.match(help.text, /what this plugin can do/);
  assert.match(help.text, /huawei_memory_search/);
  assert.match(help.text, /agent tools \(on\)/);
  assert.match(help.text, /not provided/);
  assert.match(help.text, /recall tool/);
  assert.match(help.text, /memory extraction \(off\)/);
  assert.match(help.text, /never re-reported/);
  assert.match(help.text, /status: ready/);
});
