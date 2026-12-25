/**
 * The memory-search wire shapes and the calls that use them, against a local
 * stub of the AgentArts Memory data plane. No SDK internals, no network:
 * every assertion here runs on any machine.
 */

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import {
  buildSearchBody,
  normalizeHit,
  normalizeSearchResponse,
} from '../../../../packages/dsh-agentarts-memory/src/memory/search-shape.js';
import { MemoryError } from '../../../../packages/dsh-agentarts-memory/src/memory/failure.js';
import { classifyFailure } from '../../../../packages/dsh-agentarts-memory/src/memory/failure.js';
import { resolveConfig } from '../../../../packages/dsh-agentarts-memory/src/memory/memory-config.js';
import {
  AgentArtsMemoryClient,
  resolveMemoryEndpoint,
} from '../../../../packages/dsh-agentarts-memory/src/shared/agentarts-memory-client.js';
import { CredentialProvider } from '../../../../packages/dsh-agentarts-memory/src/shared/credential-provider.js';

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
  contentType: string | undefined;
  body: any;
}

/**
 * Start a stub server that records requests and answers with one canned body.
 *
 * @param options - status, body, delay, extra headers, and a per-request body
 *   override keyed by the request url
 */
async function startStub(
  options: {
    status?: number;
    body?: unknown;
    delayMs?: number;
    headers?: Record<string, string>;
    responseFor?: (url: string | undefined) => unknown;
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
      requests.push({
        method: request.method,
        url: request.url,
        authorization: request.headers.authorization,
        contentType: request.headers['content-type'],
        body: raw === '' ? undefined : JSON.parse(raw),
      });
      const send = () => {
        response.writeHead(status, {
          'content-type': 'application/json',
          ...(options.headers ?? {}),
        });
        response.end(
          status === 204
            ? undefined
            : JSON.stringify(options.responseFor?.(request.url) ?? body),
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

// Empty config env keeps a developer's exported AGENTARTS_MEMORY_* out of the
// assertions; the client below carries only the stub key.
const clientFor = (url: string, space = 'space-1') =>
  new AgentArtsMemoryClient(
    resolveMemoryEndpoint(url),
    space,
    new CredentialProvider({ authType: 'API_KEY', apiKey: 'stub-key' }),
  );

test('buildSearchBody matches the SDK filter shape', () => {
  const body = buildSearchBody({
    query: 'q',
    topK: 3,
    minScore: 0.3,
    strategyType: 'semantic',
    actorId: 'dsh-user',
    assistantId: 'dsh',
  });
  assert.deepEqual(body, {
    query: 'q',
    strategy_type: 'semantic',
    actor_id: 'dsh-user',
    assistant_id: 'dsh',
    top_k: 3,
    min_score: 0.3,
    only_actived: false,
    rerank: true,
  });
});

test('buildSearchBody omits empty optional fields', () => {
  const body = buildSearchBody({
    query: 'q',
    topK: 5,
    minScore: 0.4,
    actorId: '',
    assistantId: '',
  });
  assert.ok(!('actor_id' in body));
  assert.ok(!('assistant_id' in body));
  assert.ok(!('strategy_type' in body));
});

test('normalizeHit reads the {record, score} shape', () => {
  assert.deepEqual(normalizeHit({ record: RECORD, score: 0.87 }), {
    id: 'mem-1',
    content: RECORD.content,
    score: 0.87,
    strategyType: 'user_preference',
  });
});

test('normalizeHit also reads a flat record', () => {
  const hit = normalizeHit({ id: 'm-2', content: 'flat', score: 0.5 });
  assert.equal(hit.id, 'm-2');
  assert.equal(hit.content, 'flat');
  assert.equal(hit.score, 0.5);
});

test('normalizeHit never throws on junk', () => {
  assert.deepEqual(normalizeHit(undefined), { id: '', content: '', score: 0, strategyType: '' });
  assert.deepEqual(normalizeHit({ record: 'text' }), {
    id: '',
    content: '',
    score: 0,
    strategyType: '',
  });
});

test('normalizeSearchResponse accepts records and results envelopes', () => {
  assert.equal(normalizeSearchResponse({ records: [{ record: RECORD, score: 0.9 }] }).length, 1);
  assert.equal(normalizeSearchResponse({ results: [{ record: RECORD, score: 0.9 }] }).length, 1);
  assert.equal(normalizeSearchResponse({}).length, 0);
  assert.equal(normalizeSearchResponse(undefined).length, 0);
  // Entries without text are dropped rather than surfaced as empty memories.
  assert.equal(
    normalizeSearchResponse({ results: [{ record: { id: 'x' }, score: 0.9 }] }).length,
    0,
  );
});

test('searchMemories sends the Bearer header and the expected body', async () => {
  const stub = await startStub();
  try {
    const config = resolveConfig({ spaceId: 'space-1', apiKeyEnv: 'STUB_KEY', endpoint: stub.url }, {});
    const hits = normalizeSearchResponse(
      await clientFor(stub.url).searchMemories(
        buildSearchBody({
          query: 'typescript 项目',
          topK: config.recall.topK,
          minScore: config.recall.minScore,
          actorId: config.actorId,
          assistantId: config.assistantId,
          rerank: config.rerank,
        }),
      ),
    );
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.content, RECORD.content);

    const [request] = stub.requests;
    assert.equal(request!.method, 'POST');
    assert.equal(request!.url, '/v1/core/spaces/space-1/memories/search');
    assert.equal(request!.authorization, 'Bearer stub-key');
    assert.equal(request!.contentType, 'application/json');
    assert.equal(request!.body.query, 'typescript 项目');
    assert.equal(request!.body.actor_id, 'dsh-user');
    assert.equal(request!.body.top_k, 5);
    assert.equal(request!.body.min_score, 0.35);
  } finally {
    await stub.close();
  }
});

test('AGENTARTS_MEMORY_RERANK=0 turns reranking off in the search body', () => {
  const body = buildSearchBody({ query: 'q', rerank: false });
  assert.equal(body.rerank, false);
});

test('deleteMemory issues a DELETE on the record path', async () => {
  const stub = await startStub({ status: 204 });
  try {
    await clientFor(stub.url).deleteMemory('mem-9');
    const [request] = stub.requests;
    assert.equal(request!.method, 'DELETE');
    assert.equal(request!.url, '/v1/core/spaces/space-1/memories/mem-9');
  } finally {
    await stub.close();
  }
});

test('classifyFailure reads the backend error_code from a transport failure', async () => {
  const stub = await startStub({
    status: 400,
    body: { error_code: 'AgentArts.01020001', error_msg: 'Invalid UUID string' },
  });
  try {
    try {
      await clientFor(stub.url).searchMemories(buildSearchBody({ query: 'q' }));
      assert.fail('expected the transport to throw');
    } catch (error) {
      const classified = classifyFailure(error, 'memory search');
      assert.ok(classified instanceof MemoryError);
      assert.equal(classified.code, 'http');
      assert.match(classified.message, /AgentArts\.01020001/);
      assert.match(classified.message, /Invalid UUID string/);
    }
  } finally {
    await stub.close();
  }
});

test('classifyFailure maps a severed connection (status 0) to network', async () => {
  try {
    await clientFor('http://127.0.0.1:1').searchMemories(buildSearchBody({ query: 'q' }));
    assert.fail('expected the transport to throw');
  } catch (error) {
    const classified = classifyFailure(error, 'memory search');
    assert.equal(classified.code, 'network');
  }
});

test('classifyFailure maps timeouts and aborts by name', () => {
  const timeout = classifyFailure(new Error('x', { cause: undefined }), 'memory search');
  assert.equal(timeout.code, 'network');
  const named = classifyFailure(Object.assign(new Error('too slow'), { name: 'TimeoutError' }), 'memory search');
  assert.equal(named.code, 'timeout');
  const aborted = classifyFailure(Object.assign(new Error('stopped'), { name: 'AbortError' }), 'memory search');
  assert.equal(aborted.code, 'aborted');
  const passthrough = classifyFailure(new MemoryError('unconfigured', 'no key'), 'memory search');
  assert.equal(passthrough.code, 'unconfigured');
});

test('a slow search is cut by the caller-supplied deadline signal', async () => {
  const stub = await startStub({ delayMs: 300 });
  try {
    try {
      await clientFor(stub.url).searchMemories(
        buildSearchBody({ query: 'q' }),
        AbortSignal.timeout(100),
      );
      assert.fail('expected the deadline to fire');
    } catch (error) {
      const classified = classifyFailure(error, 'memory search');
      assert.equal(classified.code, 'timeout');
    }
  } finally {
    await stub.close();
  }
});

test('a client without credentials fails at construction, not mid-call', () => {
  assert.throws(
    () =>
      new CredentialProvider({
        authType: 'API_KEY',
        env: {},
        allowLocalFallback: false,
      }),
    /HUAWEICLOUD_SDK_MEMORY_API_KEY/,
  );
});
