import { test } from 'vitest';
import assert from 'node:assert/strict';
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';

import { AgentArtsMemoryClient } from '../../../../packages/dsh-agentarts-memory/src/shared/agentarts-memory-client.js';

// Node 20/22 run their built-in undici 6.x Agent as the global dispatcher: it
// asserts a handler with `onConnect`/`onError` and calls the 6.x callbacks
// (`onHeaders` receives raw header arrays). This suite pins the client's
// request shim to that contract with a fake 6.x dispatcher, so the failure the
// GitHub review reproduced on Node 20/22 ("invalid onError method" on every
// data-plane request) cannot return silently. The MockAgent case guards the
// `isMockActive` body-unwrapping probe `fetch` performs on the dispatcher.

const json = { headers: { 'content-type': 'application/json' } };

test('the request shim works over a 6.x-style global dispatcher and handler', async (t) => {
  // Simulate Node 20/22: the global dispatcher is an undici 6 Agent whose
  // handler contract is onConnect/onHeaders/onData/onComplete/onError.
  const calls: string[] = [];
  const previous = getGlobalDispatcher();
  const six = {
    dispatch(options: any, handler: any) {
      calls.push('dispatch:' + options.method + ':' + options.path);
      if (typeof handler.onConnect !== 'function' || typeof handler.onError !== 'function') {
        throw new TypeError('invalid onError method');
      }
      // undici 6 hands the handler an abort function and raw header arrays.
      const abort = (err: unknown) => handler.onError(err);
      handler.onConnect(abort, null);
      handler.onHeaders(
        200,
        [Buffer.from('content-type'), Buffer.from('application/json')],
        () => {},
        'OK',
      );
      handler.onData(Buffer.from('{"ok":true}'));
      handler.onComplete([]);
      return true;
    },
  };
  setGlobalDispatcher(six as never);
  t.onTestFinished(() => setGlobalDispatcher(previous));

  const client = new AgentArtsMemoryClient(new URL('http://memory.example.test'), 'space', {
    getCredentials: async () => ({ authType: 'API_KEY' as const, apiKey: 'fixture' }),
  });
  const result = await client.getSession('session-1');
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(calls, ['dispatch:GET:/v1/core/spaces/space/sessions/session-1']);
});

test('the shim keeps cancellation working through the 6.x onConnect abort path', async (t) => {
  const previous = getGlobalDispatcher();
  let late = false;
  const six = {
    dispatch(_options: any, handler: any) {
      const abort = (err: unknown) => handler.onError(err);
      handler.onConnect(abort, null);
      // The response arrives after the caller already cancelled.
      setTimeout(() => {
        if (late) return;
        handler.onHeaders(
          200,
          [Buffer.from('content-type'), Buffer.from('application/json')],
          () => {},
          'OK',
        );
        handler.onData(Buffer.from('{}'));
        handler.onComplete([]);
      }, 20);
      return true;
    },
  };
  setGlobalDispatcher(six as never);
  t.onTestFinished(() => setGlobalDispatcher(previous));

  const controller = new AbortController();
  const reason = new Error('cancelled in flight');
  const client = new AgentArtsMemoryClient(new URL('http://memory.example.test'), 'space', {
    getCredentials: async () => ({ authType: 'API_KEY' as const, apiKey: 'fixture' }),
  });
  const pending = client.getSession('session-1', controller.signal);
  pending.catch(() => {});
  setTimeout(() => {
    late = true;
    controller.abort(reason);
  }, 5);
  // The abort listener wired in onConnect must destroy the request; the SDK
  // surface rejects with the caller's own reason (throwIfAborted in #request).
  await assert.rejects(pending, (error: unknown) => error === reason);
});

test('the shim strips redirect locations from raw 6.x header arrays', async (t) => {
  const previous = getGlobalDispatcher();
  let seen: unknown[] | undefined;
  const six = {
    dispatch(_options: any, handler: any) {
      const abort = (err: unknown) => handler.onError(err);
      handler.onConnect(abort, null);
      seen = [
        Buffer.from('content-type'),
        Buffer.from('application/json'),
        Buffer.from('location'),
        Buffer.from('http://elsewhere.example/leak'),
      ];
      handler.onHeaders(302, seen, () => {}, 'Found');
      handler.onData(Buffer.from('{}'));
      handler.onComplete([]);
      return true;
    },
  };
  setGlobalDispatcher(six as never);
  t.onTestFinished(() => setGlobalDispatcher(previous));

  const client = new AgentArtsMemoryClient(new URL('http://memory.example.test'), 'space', {
    getCredentials: async () => ({ authType: 'API_KEY' as const, apiKey: 'fixture' }),
  });
  // A 302 is an error-shaped response on the data plane; the request must
  // complete without following anywhere, and the location header must be gone
  // before the caller sees it.
  await client.getSession('session-1').catch(() => {});
  const names = (seen ?? []).filter((_, at) => at % 2 === 0).map((entry) => String(entry));
  assert.equal(names.includes('location'), false, 'location is stripped from raw headers');
});

test('a MockAgent global dispatcher keeps receiving unwrapped request bodies', async (t) => {
  // `fetch` only unwraps the request body for dispatchers whose `isMockActive`
  // probe it recognizes; the shim forwards the probe so MockAgent replies can
  // read the JSON body (regression: "[object AsyncGenerator]" parse errors).
  const previous = getGlobalDispatcher();
  const mock = new MockAgent();
  mock.disableNetConnect();
  setGlobalDispatcher(mock);
  t.onTestFinished(async () => {
    setGlobalDispatcher(previous);
    await mock.close();
  });
  const pool = mock.get('http://memory.example.test');
  let received: unknown;
  pool
    .intercept({
      path: '/v1/core/spaces/space/sessions/session-1/messages',
      method: 'POST',
    })
    .reply(
      200,
      (({ body }: { body: string }) => {
        received = JSON.parse(body);
        return { count: 1, messages: [] };
      }) as never,
      json,
    );
  const client = new AgentArtsMemoryClient(new URL('http://memory.example.test'), 'space', {
    getCredentials: async () => ({ authType: 'API_KEY' as const, apiKey: 'fixture' }),
  });
  await client.appendMessages('session-1', {
    prev_seq: 0,
    idempotency_key: 'fixture-key',
    messages: [],
  });
  assert.deepEqual(received, {
    prev_seq: 0,
    idempotency_key: 'fixture-key',
    messages: [],
  });
  mock.assertNoPendingInterceptors();
});
