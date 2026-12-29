import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { AgentArtsMemoryClient } from '../../../../packages/dsh-agentarts-memory/src/shared/agentarts-memory-client.js';
import { RECORD, startStub } from './stub.js';
import { apply, Config, type DshConfig } from '../../../../packages/dsh-agentarts-memory/src/index.js';
import { makeCtx, configured, userMessage } from './plugin-fixture.js';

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

test.for([
  // { status, code, parks } — the HTTP classification and cooldown matrix.
  { status: 500, code: 'server', parks: true },
  { status: 400, code: 'request', parks: false },
  { status: 401, code: 'unauthorized', parks: false },
  { status: 403, code: 'unauthorized', parks: false },
] as const)('a %status classifies as %code and cooldown behavior follows', async ({ status, code, parks }, t) => {
  const stub = await startStub({ status, body: { error_code: 'test-code' } });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(ctx, configured(stub.url));
  await assert.rejects(log.tools[0].execute({ query: 'q' }, undefined), {
    name: 'MemoryError',
    code,
  });
  // Parked: the immediate retry is refused with the parking message; not
  // parked: a request error classifies again on a real second request.
  if (parks) {
    await assert.rejects(log.tools[0].execute({ query: 'q' }, undefined), /paused briefly/);
    assert.equal(stub.requests.length, 1);
  } else {
    await assert.rejects(log.tools[0].execute({ query: 'q' }, undefined), {
      name: 'MemoryError',
      code,
    });
    assert.equal(stub.requests.length, 2, 'a non-parking failure lets the next request out');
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
test('a host-cancelled tool search returns the host reason unchanged, neither parking nor warning', async (t) => {
  // The host aborts a slow in-flight search — with the default reason and
  // with a custom one (an identity the DSH pipeline recognizes): the tool
  // must rethrow exactly that value in both cases, not a MemoryError whose
  // name the pipeline cannot identify as a cancellation.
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
  const search = log.tools.find((tool) => tool.name === 'huawei_memory_search')!;
  for (const abort of [
    // (label, abort) — the default reason carries the AbortError name; a
    // custom one keeps its own identity. DSH recognizes either as a cancel.
    ['default', (controller: AbortController) => controller.abort()],
    ['custom', (controller: AbortController) => controller.abort(new Error('user navigated away'))],
  ] as const) {
    const [label, trigger] = abort;
    const controller = new AbortController();
    const pending = search.execute({ query: 'q' }, { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 50));
    trigger(controller);
    const failure = await pending.then(
      () => assert.fail('expected rejection'),
      (error: any) => error,
    );
    assert.equal(failure, controller.signal.reason, `the ${label} reason is handed back verbatim`);
    assert.equal(
      failure instanceof Error && failure.name,
      label === 'default' ? 'AbortError' : 'Error',
    );
    assert.equal(log.warns.filter((w) => /memory search failed/.test(w)).length, 0);
    // And the scope was never parked: the next request goes straight out.
    const immediate = await search.execute({ query: 'q' }, undefined);
    assert.equal((immediate as any).total, 1, 'the scope was never parked');
  }
  assert.equal(stub.requests.length, 4);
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

test('an operator timeout on the explicit tool uses safe wording and never parks', async (t) => {
  // The first search is cut by a deadline we fire ourselves once the request
  // is on the wire (no wall-clock race); the retry then runs under the real,
  // generous timeout so the "never parks" half is observable.
  let slow = true;
  const controller = new AbortController();
  const timeout = vi
    .spyOn(AbortSignal, 'timeout')
    .mockReturnValueOnce(controller.signal);
  t.onTestFinished(() => timeout.mockRestore());
  const stub = await startStub({
    delayMs: () => (slow ? 400 : 0),
    beforeResponse: () => {
      // The request reached the server: fire the operator deadline now.
      if (slow) controller.abort(new DOMException('timed out', 'TimeoutError'));
      return Promise.resolve();
    },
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
  const search = log.tools.find((tool) => tool.name === 'huawei_memory_search')!;
  const failure = await search.execute({ query: 'q' }, undefined).then(
    () => assert.fail('expected rejection'),
    (error: any) => error,
  );
  assert.equal(failure.code, 'timeout');
  assert.match(failure.message, /timed out/);
  assert.equal(log.warns.filter((w) => /memory search failed/.test(w)).length, 0);
  // The local deadline is not a backend fault: the next request is admitted
  // under the real (unmocked) timeout.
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
  // The first resolution ignores the signal and never settles — we fire the
  // deadline ourselves as soon as it is entered (no wall-clock race); the
  // second answers normally under the real, generous timeout so the
  // "scope not occupied" half is observable.
  const controller = new AbortController();
  const timeout = vi
    .spyOn(AbortSignal, 'timeout')
    .mockReturnValueOnce(controller.signal);
  t.onTestFinished(() => timeout.mockRestore());
  let calls = 0;
  const resolve = vi.fn(() => {
    if (calls++ === 0) {
      queueMicrotask(() => controller.abort(new DOMException('timed out', 'TimeoutError')));
      return new Promise(() => {});
    }
    return { actorId: 'P' };
  });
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
      memory: { timeoutMs: 5000, recall: { mode: 'off' } },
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
      memory: { timeoutMs: 5000, recall: { mode: 'off' } },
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
  // key resolution ignores the abort and never settles. We fire the operator
  // deadline as soon as the stalled lookup is entered (no wall-clock race);
  // the tool must still return with the safe fixed timeout wording.
  await new Promise((resolve) => setTimeout(resolve, 1200));
  state.stalling = true;
  const controller = new AbortController();
  const timeout = vi
    .spyOn(AbortSignal, 'timeout')
    .mockReturnValueOnce(controller.signal);
  t.onTestFinished(() => timeout.mockRestore());
  service.resolve = () => {
    // Only the stalled lookup fires the deadline; a later (recovered) call
    // resolves normally.
    if (!state.stalling) return Promise.resolve({ value: 'stub-key' });
    queueMicrotask(() => controller.abort(new DOMException('timed out', 'TimeoutError')));
    return new Promise(() => {});
  };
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
  // admitted under the real (unmocked) budget and really reaches the data
  // plane.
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
          timeoutMs: 5000,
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
  // resolution never settles and ignores the abort. We fire the recall budget
  // as soon as the stalled lookup is entered (no wall-clock race): the hook
  // must still return the original decision — nothing injected, no new
  // diagnostic — and the probe is released, not left occupying the scope.
  await new Promise((resolve) => setTimeout(resolve, 1200));
  state.stalling = true;
  const controller = new AbortController();
  const timeout = vi
    .spyOn(AbortSignal, 'timeout')
    .mockReturnValueOnce(controller.signal);
  t.onTestFinished(() => timeout.mockRestore());
  service.resolve = () => {
    // Only the stalled lookup fires the budget; a later (recovered) call
    // resolves normally.
    if (!state.stalling) return Promise.resolve({ value: 'stub-key' });
    queueMicrotask(() => controller.abort(new DOMException('timed out', 'TimeoutError')));
    return new Promise(() => {});
  };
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
