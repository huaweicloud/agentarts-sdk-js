import { test } from 'vitest';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

import { AgentArtsMemoryClient } from '../../../../packages/dsh-agentarts-memory/src/shared/agentarts-memory-client.js';
import { SessionStoreError } from '../../../../packages/dsh-agentarts-memory/src/shared/session-store-error.js';

// Real loopback HTTP failure tests for the memory client's retry contract:
// only GET and idempotency-keyed message posts are replayed, at most five
// requests per round with jittered exponential backoff honoring Retry-After;
// cancellation propagates immediately and permanent errors never retry.
// Ported from the reviewed session-persistence plugin suite.

const SPACE = 'sp-e2e';
const API_KEY = 'fixture-key';
const sessionPath = (id: string): string => `/v1/core/spaces/${SPACE}/sessions/${id}`;
const messagesPath = (id: string): string => `${sessionPath(id)}/messages`;

function client(endpoint: string): AgentArtsMemoryClient {
  // A static credential provider: no metadata service, no refresh races.
  return new AgentArtsMemoryClient(new URL(endpoint), SPACE, {
    getCredentials: async () => ({ authType: 'API_KEY', apiKey: API_KEY }),
  });
}

interface RequestRecord {
  method: string;
  path: string;
  authorization: string;
  body: string;
  at: number;
}

interface Behavior {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
  delayMs?: number;
  destroy?: boolean;
}

// One loopback server per test with programmable per-request behaviors.
async function withServer(
  behavior: (record: RequestRecord) => Behavior | undefined,
  run: (memory: AgentArtsMemoryClient, requests: RequestRecord[]) => Promise<void>,
): Promise<void> {
  const requests: RequestRecord[] = [];
  const server: Server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      body += chunk;
    });
    request.on('end', async () => {
      const record: RequestRecord = {
        method: request.method!,
        path: request.url!,
        authorization: request.headers.authorization!,
        body,
        at: Date.now(),
      };
      requests.push(record);
      let result: Behavior | undefined;
      try {
        result = behavior(record) ?? { status: 200, body: {} };
      } catch (error) {
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error_code: 'TEST_BUG', error_msg: String(error) }));
        return;
      }
      if (result.delayMs) await delay(result.delayMs);
      if (result.destroy) {
        response.socket?.destroy();
        return;
      }
      const headers = { 'content-type': 'application/json', ...result.headers };
      response.writeHead(result.status ?? 200, headers);
      const payload =
        result.body === undefined
          ? '{}'
          : typeof result.body === 'string'
            ? result.body
            : JSON.stringify(result.body);
      response.end(payload);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    await run(client(endpoint), requests);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const okBody = { items: [] };
const statusBody = (status: number, extra: Partial<Behavior> = {}): Behavior => ({
  status,
  body: { error_code: 'THROTTLED', error_msg: `HTTP ${status}` },
  ...extra,
});

// Validation helper for assert.rejects: unavailable with the expected status.
function assertUnavailable(error: unknown, status: number): boolean {
  assert.ok(
    error instanceof SessionStoreError,
    `expected SessionStoreError, got ${(error as Error)?.constructor?.name}`,
  );
  assert.equal(error.kind, 'unavailable');
  assert.equal(error.status, status);
  return true;
}

function assertKind(error: unknown, kind: SessionStoreError['kind'], status?: number): boolean {
  assert.ok(
    error instanceof SessionStoreError,
    `expected SessionStoreError, got ${(error as Error)?.constructor?.name}`,
  );
  assert.equal(error.kind, kind);
  if (status !== undefined) assert.equal(error.status, status);
  return true;
}

// ------------------------------------------------------------ happy path

test('a first-attempt success issues exactly one request', async () => {
  await withServer(
    () => ({ status: 200, body: okBody }),
    async (memory, requests) => {
      assert.deepEqual(await memory.listSessions({ limit: 10 }), okBody);
      assert.equal(requests.length, 1);
      assert.equal(requests[0]!.path, `/v1/core/spaces/${SPACE}/sessions?limit=10`);
      assert.equal(requests[0]!.authorization, `Bearer ${API_KEY}`);
    },
  );
});

// ------------------------------------------------------------ GET retries

test('a GET succeeds on the second request after a 503', async () => {
  let hits = 0;
  await withServer(
    () => (hits++ === 0 ? statusBody(503) : { status: 200, body: okBody }),
    async (memory, requests) => {
      assert.deepEqual(await memory.getSession('s1'), okBody);
      assert.equal(requests.length, 2);
      assert.equal(requests[1]!.path, sessionPath('s1'), 'the retry reuses the identical path');
    },
  );
});

test('a GET exhausts five requests and reports unavailable', async () => {
  await withServer(
    () => statusBody(503),
    async (memory, requests) => {
      await assert.rejects(memory.getSession('s1'), (error: SessionStoreError) =>
        assertUnavailable(error, 503),
      );
      assert.equal(requests.length, 5, 'at most five requests per round');
      assert.deepEqual(
        requests.map((r) => r.path),
        Array(5).fill(sessionPath('s1')),
      );
      assert.ok(
        requests[1]!.at - requests[0]!.at >= 200,
        'first backoff (250ms base) is not skipped',
      );
      assert.ok(
        requests[2]!.at - requests[1]!.at >= 400,
        'second backoff (500ms base) is not skipped',
      );
      assert.ok(requests[3]!.at - requests[2]!.at >= 900);
      assert.ok(requests[4]!.at - requests[3]!.at >= 1900);
    },
  );
});

for (const status of [408, 429, 500, 502, 503, 504]) {
  test(`a GET treats HTTP ${status} as unavailable and retries`, async () => {
    let hits = 0;
    await withServer(
      () => (hits++ === 0 ? statusBody(status) : { status: 200, body: okBody }),
      async (memory, requests) => {
        assert.deepEqual(await memory.listMessages('s1', { offset: 0, limit: 100 }), okBody);
        assert.equal(requests.length, 2);
      },
    );
  });
}

// ------------------------------------------------------- network failures

test('a refused connection maps to unavailable after five attempts', async () => {
  // Port 1 is reserved and refuses connections; nothing listens on it.
  const memory = client('http://127.0.0.1:1');
  await assert.rejects(memory.getSession('s1'), (error: SessionStoreError) =>
    assertUnavailable(error, 0),
  );
});

test('a server that destroys the connection mid-response maps to unavailable and retries', async () => {
  let hits = 0;
  await withServer(
    (record) => {
      if (record.method === 'GET' && hits++ === 0)
        return { status: 200, body: okBody, destroy: true };
      return { status: 200, body: okBody };
    },
    async (memory, requests) => {
      assert.deepEqual(await memory.getSession('s1'), okBody);
      assert.equal(requests.length, 2, 'the severed response is replayed once');
    },
  );
});

// ------------------------------------------------------------ POST retries

test('an idempotency-keyed message POST retries and replays the identical body', async () => {
  const batch = {
    prev_seq: 0,
    idempotency_key: 'fixture-batch-key',
    messages: [
      { id: 'hmsg-0', role: 'user', parts: [{ type: 'text', text: '你好' }], skip_extract: true },
    ],
  };
  let hits = 0;
  await withServer(
    (record) => {
      if (record.method !== 'POST') return;
      hits++;
      return hits === 1
        ? statusBody(503)
        : { status: 201, body: { count: 1, messages: batch.messages } };
    },
    async (memory, requests) => {
      const receipt = (await memory.appendMessages('s1', batch)) as { count: number };
      assert.equal(receipt.count, 1);
      assert.equal(requests.length, 2);
      assert.equal(
        requests[0]!.body,
        requests[1]!.body,
        'the retry sends the byte-identical request body',
      );
      const parsed = JSON.parse(requests[0]!.body) as { idempotency_key: string; prev_seq: number };
      assert.equal(parsed.idempotency_key, 'fixture-batch-key');
      assert.equal(parsed.prev_seq, 0);
      assert.deepEqual(
        requests.map((r) => r.path),
        [messagesPath('s1'), messagesPath('s1')],
      );
    },
  );
});

test('a message POST exhausts five requests and reports unavailable', async () => {
  const batch = {
    prev_seq: 5,
    idempotency_key: 'k',
    messages: [{ id: 'hmsg-5', role: 'user', parts: [], skip_extract: true }],
  };
  await withServer(
    (record) =>
      record.method === 'POST'
        ? statusBody(503, { headers: { 'retry-after': '0' } })
        : { status: 200, body: okBody },
    async (memory, requests) => {
      await assert.rejects(memory.appendMessages('s1', batch), (error: SessionStoreError) =>
        assertUnavailable(error, 503),
      );
      assert.equal(requests.length, 5);
      assert.equal(requests[4]!.body, requests[0]!.body);
    },
  );
});

test('after a failed message POST the same client can still look a message up', async () => {
  const batch = {
    prev_seq: 0,
    idempotency_key: 'k',
    messages: [{ id: 'hmsg-0', role: 'user', parts: [], skip_extract: true }],
  };
  let posts = 0;
  await withServer(
    (record) => {
      if (record.method === 'POST') {
        posts++;
        return statusBody(503, { headers: { 'retry-after': '0' } });
      }
      if (record.method === 'GET' && record.path === `${messagesPath('s1')}/hmsg-0`) {
        return {
          status: 200,
          body: { id: 'hmsg-0', seq: 1, role: 'user', parts: [], skip_extract: true },
        };
      }
      return { status: 200, body: okBody };
    },
    async (memory) => {
      await assert.rejects(memory.appendMessages('s1', batch), (error: SessionStoreError) =>
        assertUnavailable(error, 503),
      );
      assert.equal(posts, 5);
      const row = (await memory.getMessage('s1', 'hmsg-0')) as { id: string; seq: number };
      assert.equal(row.id, 'hmsg-0');
      assert.equal(row.seq, 1);
    },
  );
});

// ------------------------------------------------- methods that never retry

test('session creation is never replayed on 503', async () => {
  await withServer(
    () => statusBody(503),
    async (memory, requests) => {
      await assert.rejects(
        memory.createSession({ id: 'new-session', meta: {} }),
        (error: SessionStoreError) => assertUnavailable(error, 503),
      );
      assert.equal(requests.length, 1, 'no retry for creation');
      assert.equal(requests[0]!.method, 'POST');
      assert.equal(requests[0]!.path, `/v1/core/spaces/${SPACE}/sessions`);
      assert.equal(requests[0]!.body, JSON.stringify({ id: 'new-session', meta: {} }));
    },
  );
});

test('a session collection POST 404 maps to request_failed, keeping the status', async () => {
  await withServer(
    () => statusBody(404),
    async (memory, requests) => {
      await assert.rejects(
        memory.createSession({ id: 'new-session', meta: {} }),
        (error: SessionStoreError) => assertKind(error, 'request_failed', 404),
      );
      assert.equal(requests.length, 1, 'no retry for creation');
      assert.equal(requests[0]!.method, 'POST');
      assert.equal(requests[0]!.path, `/v1/core/spaces/${SPACE}/sessions`);
    },
  );
});

test('session deletion is never replayed on 503', async () => {
  await withServer(
    () => statusBody(503),
    async (memory, requests) => {
      await assert.rejects(memory.deleteSession('doomed'), (error: SessionStoreError) =>
        assertUnavailable(error, 503),
      );
      assert.equal(requests.length, 1, 'no retry for deletion');
      assert.equal(requests[0]!.method, 'DELETE');
      assert.equal(requests[0]!.path, sessionPath('doomed'));
    },
  );
});

// ---------------------------------------------------- permanent errors

for (const [status, kind] of [
  [400, 'request_failed'],
  [401, 'request_failed'],
  [403, 'request_failed'],
  [404, 'not_found'],
  [409, 'conflict'],
  [413, 'request_failed'],
] as const) {
  test(`HTTP ${status} is never retried (${kind})`, async () => {
    await withServer(
      () => ({ status, body: { error_code: 'PERMANENT', error_msg: `HTTP ${status}` } }),
      async (memory, requests) => {
        await assert.rejects(memory.getSession('s1'), (error: SessionStoreError) =>
          assertKind(error, kind, status),
        );
        assert.equal(requests.length, 1, 'permanent errors surface on the first request');
      },
    );
  });
}

test('a 400 with a duplicate message id maps to duplicate_message without retry', async () => {
  await withServer(
    () => ({
      status: 400,
      body: { error_code: 'X', error_msg: 'Message id already exists: hmsg-0' },
    }),
    async (memory, requests) => {
      await assert.rejects(memory.getSession('s1'), (error: SessionStoreError) =>
        assertKind(error, 'duplicate_message', 400),
      );
      assert.equal(requests.length, 1);
    },
  );
});

// ------------------------------------------------------------ Retry-After

test('Retry-After seconds are honored as the wait', async () => {
  await withServer(
    () => statusBody(503, { headers: { 'retry-after': '1' } }),
    async (memory, requests) => {
      await assert.rejects(memory.getSession('s1'), (error: SessionStoreError) =>
        assertUnavailable(error, 503),
      );
      assert.equal(requests.length, 5);
      // Retry-After (1s) exceeds the jittered base (~250-500ms, then ~0.5-1s),
      // so both gaps must sit at or above one second.
      assert.ok(requests[1]!.at - requests[0]!.at >= 1000, 'first wait honors Retry-After');
      assert.ok(requests[2]!.at - requests[1]!.at >= 1000, 'second wait honors Retry-After');
    },
  );
});

test('a Retry-After past 30 seconds ends the round after the first request', async () => {
  await withServer(
    () => statusBody(503, { headers: { 'retry-after': '120' } }),
    async (memory, requests) => {
      await assert.rejects(memory.getSession('s1'), (error: SessionStoreError) =>
        assertUnavailable(error, 503),
      );
      assert.equal(requests.length, 1, 'no early retry past a 30s server demand');
      assert.ok(
        Date.now() - requests[0]!.at < 5000,
        'the client does not wait for the long demand',
      );
    },
  );
});

test('an HTTP-date Retry-After is honored', async () => {
  // A fresh date per response. HTTP dates carry whole seconds, so a demand
  // three seconds out waits between two and three seconds after truncation.
  await withServer(
    () =>
      statusBody(503, { headers: { 'retry-after': new Date(Date.now() + 3000).toUTCString() } }),
    async (memory, requests) => {
      await assert.rejects(memory.getSession('s1'), (error: SessionStoreError) =>
        assertUnavailable(error, 503),
      );
      assert.equal(requests.length, 5, 'all retries ran inside the 30s cap');
      assert.ok(requests[1]!.at - requests[0]!.at >= 1900, 'first wait honors the HTTP date');
      assert.ok(requests[2]!.at - requests[1]!.at >= 1900, 'second wait honors the fresh date');
    },
  );
});

// ---------------------------------------------------------- cancellation

test('cancellation during the first request aborts it and sends nothing further', async () => {
  let hits = 0;
  await withServer(
    () => {
      hits++;
      return { status: 200, body: okBody, delayMs: 200 };
    },
    async (memory, requests) => {
      const controller = new AbortController();
      const reason = new Error('client cancelled');
      const pending = memory.listMessages('s1', {
        offset: 0,
        limit: 10,
        signal: controller.signal,
      });
      // The abort surfaces as the journal's own reason (throwIfAborted), not as a
      // transport error that the retry loop would consume.
      const rejection = assert.rejects(pending, (error: unknown) => error === reason);
      setTimeout(() => controller.abort(reason), 20);
      await rejection;
      assert.equal(hits, 1, 'the in-flight request was aborted and nothing retried');
      assert.equal(requests.length, 1);
    },
  );
});

test('cancellation during a backoff wait stops the retry loop with the abort reason', async () => {
  const controller = new AbortController();
  const reason = new Error('cancelled during backoff');
  await withServer(
    () => statusBody(503),
    async (memory, requests) => {
      const pending = memory.getSession('s1', controller.signal);
      pending.catch(() => {});
      // Wait until the first failure is recorded, then cancel mid-backoff.
      await delay(40);
      controller.abort(reason);
      await assert.rejects(pending, (error: unknown) => error === reason);
      assert.equal(requests.length, 1, 'the queued retry never left');
    },
  );
});

test('an already-cancelled signal issues no request at all', async () => {
  await withServer(
    () => ({ status: 200, body: okBody }),
    async (memory, requests) => {
      const controller = new AbortController();
      const reason = new Error('cancelled up front');
      controller.abort(reason);
      await assert.rejects(
        memory.getSession('s1', controller.signal),
        (error: unknown) => error === reason,
      );
      assert.equal(requests.length, 0);
    },
  );
});

// ------------------------------------------------------ auth/config errors

test('a credential provider failure is not retried', async () => {
  const failing = new AgentArtsMemoryClient(new URL('http://127.0.0.1:1'), SPACE, {
    getCredentials: async () => {
      throw new Error('bad credential config');
    },
  });
  await assert.rejects(failing.getSession('s1'), /bad credential config/);
});

test('message POSTs without a usable idempotency key are not repeated', async () => {
  await withServer(
    () => statusBody(503),
    async (memory, requests) => {
      for (const key of [undefined, '', '  ']) {
        await assert.rejects(
          memory.appendMessages('s1', { idempotency_key: key, messages: [] }),
          (error: SessionStoreError) => assertUnavailable(error, 503),
        );
      }
      assert.equal(requests.length, 3);
    },
  );
});

test('a recovery range GET never starts another retry loop', async () => {
  await withServer(
    () => statusBody(503),
    async (memory, requests) => {
      await assert.rejects(
        memory.listMessages('s1', { offset: 12, limit: 100, recovery: true }),
        (error: SessionStoreError) => assertUnavailable(error, 503),
      );
      assert.equal(requests.length, 1);
    },
  );
});
