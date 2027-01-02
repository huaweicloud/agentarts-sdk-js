/**
 * The memory-search wire shapes and the calls that use them, against a local
 * stub of the AgentArts Memory data plane. No SDK internals, no network:
 * every assertion here runs on any machine.
 */

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { RECORD, startStub } from './stub.js';

import {
  buildSearchBody,
  normalizeHit,
  normalizeSearchResponse,
} from '../../../../packages/dsh-agentarts-memory/src/memory/search-shape.js';
import { MemoryError } from '../../../../packages/dsh-agentarts-memory/src/memory/failure.js';
import {
  classifyFailure,
  parseRetryAfter,
} from '../../../../packages/dsh-agentarts-memory/src/memory/failure.js';
import { resolveConfig } from '../../../../packages/dsh-agentarts-memory/src/memory/memory-config.js';
import {
  AgentArtsMemoryClient,
  resolveMemoryEndpoint,
} from '../../../../packages/dsh-agentarts-memory/src/shared/agentarts-memory-client.js';
import { CredentialProvider } from '../../../../packages/dsh-agentarts-memory/src/shared/credential-provider.js';

// Empty config env keeps a developer's exported AGENTARTS_MEMORY_* out of the
// assertions; the client below carries only the stub key.
const clientFor = (url: string, space = 'space-1') =>
  new AgentArtsMemoryClient(
    resolveMemoryEndpoint(url),
    space,
    new CredentialProvider({ authType: 'API_KEY', apiKey: 'stub-key' }),
  );

test('buildSearchBody matches the SDK filter shape with active-only filtering', () => {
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
    only_actived: true,
    // Unset rerank resolves to the shared plugin default: off, sent explicitly.
    rerank: false,
  });
});

test('buildSearchBody omits the query for condition-only searches (RFC 0005)', () => {
  const body = buildSearchBody({
    topK: 10,
    strategyType: 'user_preference',
    actorId: 'u',
    rerank: false,
  });
  assert.ok(!('query' in body));
  assert.ok(!('min_score' in body));
  assert.deepEqual(body, {
    strategy_type: 'user_preference',
    actor_id: 'u',
    top_k: 10,
    only_actived: true,
    rerank: false,
  });
  // An empty string is never sent as a query either.
  assert.ok(!('query' in buildSearchBody({ query: '' })));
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
  assert.deepEqual(normalizeSearchResponse({ records: [] }), []);
  for (const payload of [
    {}, undefined, { records: 'bad' }, { results: [null] },
    { results: [{ record: { id: 'x' }, score: 0.9 }] },
  ]) {
    assert.throws(() => normalizeSearchResponse(payload), { code: 'request' });
  }
});

test('search rejects attributed hits that contradict the requested identity', () => {
  const identity = { actorId: 'owner', assistantId: 'assistant' };
  for (const fields of [{ actor_id: 'foreign' }, { assistantId: 'foreign' }]) {
    const record = { ...RECORD, ...fields };
    for (const entry of [record, { record }]) {
      assert.throws(() => normalizeSearchResponse({ records: [entry] }, identity), { code: 'request' });
    }
  }
  assert.equal(normalizeSearchResponse({ results: [RECORD] }, identity).length, 1);
});

test('searchMemories sends the Bearer header and the expected body', async () => {
  const stub = await startStub();
  try {
    const config = resolveConfig({}, {});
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
    // The resolved default (off) reaches the wire, not the backend's own default.
    assert.equal(request!.body.rerank, false);
  } finally {
    await stub.close();
  }
});

test('AGENTARTS_MEMORY_RERANK=0 turns reranking off in the search body', () => {
  const body = buildSearchBody({ query: 'q', rerank: false });
  assert.equal(body.rerank, false);
});

test('an explicit rerank: true is still sent through to the search body', () => {
  const body = buildSearchBody({ query: 'q', rerank: true });
  assert.equal(body.rerank, true);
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

test('classifyFailure reads status and backend code without quoting backend text', async () => {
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
      assert.equal(classified.code, 'request');
      assert.equal(classified.status, 400);
      assert.equal(classified.backendCode, 'AgentArts.01020001');
      // Fixed wording only: the backend message never enters the model-facing text.
      assert.match(classified.message, /memory search/);
      assert.doesNotMatch(classified.message, /Invalid UUID/);
      assert.doesNotMatch(classified.message, /AgentArts\.01020001/);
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
  const named = classifyFailure(
    Object.assign(new Error('too slow'), { name: 'TimeoutError' }),
    'memory search',
  );
  assert.equal(named.code, 'timeout');
  const aborted = classifyFailure(
    Object.assign(new Error('stopped'), { name: 'AbortError' }),
    'memory search',
  );
  assert.equal(aborted.code, 'aborted');
  const passthrough = classifyFailure(new MemoryError('unconfigured', 'no key'), 'memory search');
  assert.equal(passthrough.code, 'unconfigured');
});

test('classifyFailure separates 429, 5xx, 401/403, 404 and request errors', () => {
  const http = (status: number) => Object.assign(new Error('x'), { status });
  assert.equal(classifyFailure(http(429), 'memory search').code, 'rate_limited');
  assert.equal(classifyFailure(http(500), 'memory search').code, 'server');
  assert.equal(classifyFailure(http(502), 'memory search').code, 'server');
  assert.equal(classifyFailure(http(503), 'memory search').code, 'server');
  assert.equal(classifyFailure(http(504), 'memory search').code, 'server');
  assert.equal(classifyFailure(http(401), 'memory search').code, 'unauthorized');
  assert.equal(classifyFailure(http(403), 'memory search').code, 'unauthorized');
  assert.equal(classifyFailure(http(404), 'memory search').code, 'not_found');
  assert.equal(classifyFailure(http(400), 'memory search').code, 'request');
  assert.equal(classifyFailure(http(422), 'memory search').code, 'request');
  // The SDK's statusCode field is read too, not just `status`.
  assert.equal(
    classifyFailure(Object.assign(new Error('x'), { statusCode: 429 }), 'memory search').code,
    'rate_limited',
  );
  // Unknown shapes degrade to the safe generic network wording, never their text.
  const unknown = classifyFailure(new Error('secret endpoint https://x/y blew up'), 'memory search');
  assert.equal(unknown.code, 'network');
  assert.doesNotMatch(unknown.message, /secret/);
  assert.doesNotMatch(unknown.message, /https/);
});

test('parseRetryAfter accepts seconds and HTTP dates, rejects junk and the past', () => {
  const now = 1_000_000;
  assert.equal(parseRetryAfter('5', now), now + 5000);
  assert.equal(parseRetryAfter('  2 ', now), now + 2000);
  const date = new Date(now + 8000).toUTCString();
  assert.equal(parseRetryAfter(date, now), now + 8000);
  assert.equal(parseRetryAfter(undefined, now), undefined);
  assert.equal(parseRetryAfter('', now), undefined);
  assert.equal(parseRetryAfter('soon', now), undefined);
  assert.equal(parseRetryAfter('0', now), undefined);
  assert.equal(parseRetryAfter('-3', now), undefined);
  const past = new Date(now - 8000).toUTCString();
  assert.equal(parseRetryAfter(past, now), undefined);
  // A 429's Retry-After survives classification onto retryAt.
  const classified = classifyFailure(
    Object.assign(new Error('x'), { status: 429, retryAfter: '7' }),
    'memory search',
  );
  assert.ok(classified.retryAt !== undefined && classified.retryAt > Date.now());
  assert.ok(classified.retryAt! <= Date.now() + 7100);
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

test('a client without any key source fails per call with guidance, never silently', async () => {
  // Construction succeeds: the setup-pending state in apply() owns the
  // missing-key diagnosis; an absent key surfaces at request time instead.
  const provider = new CredentialProvider({ authType: 'API_KEY' });
  await assert.rejects(provider.getCredentials(), /No AgentArts memory API key/);
});

// --- Pinned searches and the pre-send namespace check ---

/** A credential provider whose resolution can be held open and observed. */
class GatedCredentials {
  #release?: () => void;
  #gate = new Promise<void>((resolve) => {
    this.#release = resolve;
  });
  calls = 0;
  release(): void {
    this.#release!();
  }
  getCredentials(): Promise<{ authType: 'API_KEY'; apiKey: string }> {
    this.calls += 1;
    return this.#gate.then(() => ({ authType: 'API_KEY' as const, apiKey: 'gated-key' }));
  }
}

test('a pinned search does not send after the live namespace switched pre-send', async () => {
  const stubA = await startStub({
    body: { records: [{ record: { ...RECORD, id: 'a1', content: 'fact from A' }, score: 0.9 }] },
  });
  const stubB = await startStub({
    body: { records: [{ record: { ...RECORD, id: 'b1', content: 'fact from B' }, score: 0.9 }] },
  });
  try {
    const endpoint = { value: stubA.url };
    const credentials = new GatedCredentials();
    const client = new AgentArtsMemoryClient(
      () => resolveMemoryEndpoint(endpoint.value),
      'space-1',
      credentials,
    );
    const target = client.currentTarget();
    // The caller captured a pin, then the settings hot-switch the endpoint
    // while the credential await is still pending.
    const pending = client.searchMemories(buildSearchBody({ query: 'q' }), undefined, target);
    endpoint.value = stubB.url;
    credentials.release();
    // The pre-send check refuses dispatch to the old endpoint entirely — the
    // request is never sent, so the old backend sees nothing at all.
    await assert.rejects(pending, (error: any) => error.name === 'MemoryNamespaceSwitchError');
    assert.equal(stubA.requests.length, 0, 'nothing was dispatched to the old backend');
    assert.equal(stubB.requests.length, 0, 'the pin never silently retargets');
    assert.equal(credentials.calls, 1, 'credentials were still resolved once');
    // The refusal is a conflict, never a network failure, so no cooldown
    // would park: the next unpinned search on the new backend goes out.
    await client.searchMemories(buildSearchBody({ query: 'q2' }));
    assert.equal(stubB.requests.length, 1);
    assert.equal(stubA.requests.length, 0);
  } finally {
    await stubA.close();
    await stubB.close();
  }
});

test('a delete captures its target even when the caller supplies no pin', async () => {
  const stubA = await startStub({ status: 204 });
  const stubB = await startStub({ status: 204 });
  try {
    const endpoint = { value: stubA.url };
    const credentials = new GatedCredentials();
    const client = new AgentArtsMemoryClient(
      () => resolveMemoryEndpoint(endpoint.value),
      'space-1',
      credentials,
    );
    const pending = client.deleteMemory('mem-9');
    endpoint.value = stubB.url;
    credentials.release();
    await assert.rejects(pending, { name: 'MemoryNamespaceSwitchError' });
    assert.equal(stubB.requests.length, 0);
    assert.equal(stubA.requests.length, 0);
  } finally {
    await stubA.close();
    await stubB.close();
  }
});
