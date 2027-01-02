import { createServer, type IncomingHttpHeaders } from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { BasicCredentials } from '@huaweicloud/huaweicloud-sdk-core';
import { DerivedAKSKSigner } from '@huaweicloud/huaweicloud-sdk-core/auth/DerivedAKSKSigner.js';
import { AKSKSigner } from '@huaweicloud/huaweicloud-sdk-core/auth/AKSKSigner.js';
import * as sdk from '@huaweicloud/agentarts-sdk';
import * as services from '@huaweicloud/agentarts-sdk/sdk/service';

const received: { method: string; url: URL; headers: IncomingHttpHeaders; body: string }[] = [];
const server = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  received.push({
    method: req.method!,
    url: new URL(req.url!, endpoint),
    headers: req.headers,
    body: Buffer.concat(chunks).toString('utf8'),
  });
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end('{}');
});
let endpoint: string;

beforeAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
});
afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
});

beforeEach(() => {
  received.length = 0;
  vi.stubEnv('HUAWEICLOUD_SDK_AK', 'kb-test-ak');
  vi.stubEnv('HUAWEICLOUD_SDK_SK', 'kb-test-sk');
  vi.stubEnv('HUAWEICLOUD_SDK_SECURITY_TOKEN', 'kb-test-token');
  vi.stubEnv('KB_SIGN_MODE', undefined);
  vi.stubEnv('AGENTARTS_KNOWLEDGE_BASE_ENDPOINT', undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test('the knowledge base endpoint accepts a dedicated override and prefers explicit URLs', () => {
  const regionName = 'cn-southwest-301';
  expect(new services.KnowledgeBaseHttpService({ regionName }).endpoint).toBe(
    'https://knowledge-base.cn-southwest-301.huaweicloud-agentarts.com',
  );
  vi.stubEnv('AGENTARTS_KNOWLEDGE_BASE_ENDPOINT', 'kb.example.com/proxy/');
  expect(new services.KnowledgeBaseHttpService().endpoint).toBe('https://kb.example.com/proxy');
  expect(new services.KnowledgeBaseHttpService({ endpoint }).endpoint).toBe(endpoint);
});

test.each(['KnowledgeBaseHttpService', 'AsyncKnowledgeBaseHttpService'] as const)(
  '%s defaults to V11 and allows explicit SDK signing',
  async (name) => {
    const service = new services[name]({ endpoint, regionName: 'cn-southwest-2' });
    await service.listChunks('k1');
    await service.close();
    expect(received[0].headers.authorization).toMatch(/^V11-HMAC-SHA256 .*\/cn-southwest-2\/apic,/);

    vi.stubEnv('KB_SIGN_MODE', 'v11');
    const legacy = new services[name]({ endpoint, signMode: 'sdk' });
    await legacy.listChunks('k1');
    await legacy.close();
    expect(received[1].headers.authorization).toMatch(/^SDK-HMAC-SHA256 /);
  },
);

test.each(['sdk', 'v11'] as const)(
  '%s signs exactly the three requests received on the wire',
  async (mode) => {
    vi.stubEnv('KB_SIGN_MODE', mode);
    const regionName = 'cn-southwest-301';
    const client = new sdk.KnowledgeBaseClient({ endpoint: endpoint + '/proxy/', regionName });
    await client.listChunks('k1', {
      docId: 'd1',
      chunkId: 'c1',
      chunkText: '中文 +&',
      chunkTitle: "题目!'()*",
      offset: 12,
      limit: 15,
    });
    await client.getChunk('k1', 'c1');
    await client.search('k1', '查询🙂', { topK: 3, minScore: 0.5, rerank: true });
    await client.close();

    expect(received.map(({ method, url }) => [method, url.pathname])).toEqual([
      ['GET', '/proxy/v1/core/knowledge-bases/k1/chunks'],
      ['GET', '/proxy/v1/core/knowledge-bases/k1/chunks/c1'],
      ['POST', '/proxy/v1/core/knowledge-bases/k1/search'],
    ]);
    expect([...received[0].url.searchParams]).toHaveLength(6);
    expect(Object.fromEntries(received[0].url.searchParams)).toEqual({
      doc_id: 'd1',
      chunk_id: 'c1',
      chunk_text: '中文 +&',
      chunk_title: "题目!'()*",
      offset: '12',
      limit: '15',
    });
    expect(received[0].url.search).toContain('%20%2B%26');
    expect(received[1].url.search).toBe('');
    expect(JSON.parse(received[2].body)).toEqual({
      query: '查询🙂',
      top_k: 3,
      min_score: 0.5,
      rerank: true,
    });
    const creds = new BasicCredentials().withAk('kb-test-ak').withSk('kb-test-sk');
    creds.processDerivedAuthParams('apic', regionName);
    const signer = mode === 'sdk' ? AKSKSigner : DerivedAKSKSigner;
    for (const { method, url, headers, body } of received) {
      expect(headers['x-security-token']).toBe('kb-test-token');
      expect(headers['user-agent']).toContain('agentarts-sdk');
      const digest = createHash('sha256').update(body).digest('hex');
      expect(headers['x-sdk-content-sha256']).toBe(digest);
      const signed = signer.sign(
        {
          method,
          endpoint: url.origin + url.pathname,
          headers: {
            'Content-Type': 'application/json',
            'X-Sdk-Date': headers['x-sdk-date'],
            'X-Sdk-Content-Sha256': digest,
          },
          queryParams: Object.fromEntries(url.searchParams),
        },
        creds,
      ) as Record<string, string>;
      expect(headers.authorization).toBe(signed.Authorization);
    }
  },
);

test('low-level operations accept the Python request models and custom V11 service scope', async () => {
  vi.stubEnv('KB_SIGN_MODE', 'sdk');
  const service = new services.KnowledgeBaseHttpService({
    endpoint,
    regionName: 'test-region',
    signMode: 'v11',
    derivedService: 'custom',
  });
  const knowledgeBaseId = 'k1';
  await service.listCoreKnowledgeBaseDocChunks(
    new sdk.ListCoreKnowledgeBaseDocChunksRequest({ knowledgeBaseId, limit: 4 }),
  );
  await service.showCoreKnowledgeBaseDocChunk(
    new sdk.ShowCoreKnowledgeBaseDocChunkRequest({ knowledgeBaseId, chunkId: 'c1' }),
  );
  const body = new sdk.SearchCoreKnowledgeBaseRequestBody({ query: '问题', topK: 8 });
  await service.searchCoreKnowledgeBase(
    new sdk.SearchCoreKnowledgeBaseRequest({ knowledgeBaseId, body }),
  );
  expect(received[0].headers.authorization).toContain('/test-region/custom,');
  expect(received[0].url.search).toBe('?limit=4');
  expect(received[1].url.pathname.endsWith('/chunks/c1')).toBe(true);
  expect(JSON.parse(received[2].body)).toEqual({ query: '问题', top_k: 8 });
  await service.close();
});

test('Python service methods return unmodified JSON, keeping wire fields and list defaults', async () => {
  const replies = [
    { total: 1, items: [{ id: 'c', doc_id: 'd', extra: true }] },
    { id: 'c', doc_name: '原文', chunk_text: '正文' },
    { total: 1, search_result_list: [{ chunk_id: 'c', score: 0 }] },
  ];
  const send = vi.fn<typeof fetch>();
  for (const data of replies) send.mockResolvedValueOnce(Response.json(data));
  vi.stubGlobal('fetch', send);
  const service = new services.KnowledgeBaseHttpService({ endpoint });
  expect(await service.listChunks('k', { docId: 'd', chunkTitle: '中文 标题' })).toEqual(
    replies[0],
  );
  const url = new URL(String(send.mock.calls[0][0]));
  expect(Object.fromEntries(url.searchParams)).toEqual({
    doc_id: 'd',
    chunk_title: '中文 标题',
    offset: '0',
    limit: '10',
  });
  expect(await service.getChunk('k', 'c')).toEqual(replies[1]);
  const body = { query: '问题', top_k: 3, min_score: 0, rerank: false };
  expect(await service.search('k', body)).toEqual(replies[2]);
  expect(JSON.parse(String(send.mock.calls[2][1]?.body))).toEqual(body);
  await service.close();
});

test('search keeps hits when the JSON media type has mixed case and parameters', async () => {
  const data = { total: 1, search_result_list: [{ chunk_id: 'c1', score: 0.8 }] };
  vi.stubGlobal('fetch', async () =>
    Response.json(data, { headers: { 'Content-Type': 'Application/JSON; charset=utf-8' } }),
  );
  const client = new sdk.KnowledgeBaseClient({ endpoint });
  try {
    const result = await client.search('kb1', 'q');
    expect(result.total).toBe(1);
    expect(result.searchResultList[0]).toMatchObject({ chunkId: 'c1', score: 0.8 });
  } finally {
    await client.close();
  }
});

test.each([
  ['text/html', '<html>not a search result</html>'],
  ['application/jsonp', '{}'],
  ['application/json', 'null'],
  ['application/json', '[]'],
  ['application/json', 'false'],
])('search rejects a successful %s response without a JSON object: %s', async (type, body) => {
  vi.stubGlobal(
    'fetch',
    async () => new Response(body, { status: 201, headers: { 'Content-Type': type } }),
  );
  const client = new sdk.KnowledgeBaseClient({ endpoint });
  try {
    await expect(client.search('kb1', 'q')).rejects.toMatchObject({
      name: 'KnowledgeBaseAPIException',
      statusCode: 201,
      errorCode: 'PARSE_ERROR',
      retryable: false,
    });
  } finally {
    await client.close();
  }
});

test('AsyncKnowledgeBaseHttpService exposes the same wire methods and aclose', async () => {
  const service = new services.AsyncKnowledgeBaseHttpService({ endpoint, regionName: 'region-1' });
  expect(service.region).toBe('region-1');
  await Promise.all([
    service.listChunks('k'),
    service.getChunk('k', 'c'),
    service.search('k', { query: 'q' }),
  ]);
  expect(received.map(({ url }) => url.pathname).sort()).toEqual([
    '/v1/core/knowledge-bases/k/chunks',
    '/v1/core/knowledge-bases/k/chunks/c',
    '/v1/core/knowledge-bases/k/search',
  ]);
  await service.aclose();
});

test('an unreadable custom CA fails before any request leaves the process', async () => {
  const client = new sdk.KnowledgeBaseClient({ endpoint, verifySsl: './missing-kb-ca.pem' });
  await expect(client.listChunks('k')).rejects.toMatchObject({ code: 'ENOENT' });
  expect(received).toHaveLength(0);
  await client.close();
});

test('rejects unsupported signing modes before sending a request', async () => {
  vi.stubEnv('KB_SIGN_MODE', 'unsupported');
  const client = new sdk.KnowledgeBaseClient({ endpoint });
  await expect(client.listChunks('k1')).rejects.toThrow(/sign.mode/i);
  expect(received).toHaveLength(0);
});

test('IDs stay in one path segment and dot segments cannot change the API path', async () => {
  const client = new sdk.KnowledgeBaseClient({ endpoint });
  await client.getChunk('k/#', 'c?1');
  expect(received[0].url.pathname).toBe('/v1/core/knowledge-bases/k%2F%23/chunks/c%3F1');
  await expect(client.getChunk('k', '..')).rejects.toThrow(TypeError);
  await expect(client.search('', 'q')).rejects.toThrow(TypeError);
  expect(received).toHaveLength(1);
  await client.close();
});

test.each([
  [400, '{"error_code":"KB.1","error_msg":"bad query"}', 'KB.1', false],
  [429, 'throttled', 'UNKNOWN_ERROR', true],
  [503, 'unavailable', 'UNKNOWN_ERROR', true],
  [200, '{', 'PARSE_ERROR', false],
  [0, '', 'NETWORK_ERROR', true],
] as const)(
  'maps HTTP status %i with retry guidance',
  async (statusCode, text, errorCode, retryable) => {
    vi.stubGlobal('fetch', async () => {
      if (!statusCode) throw new Error('offline');
      return new Response(text, {
        status: statusCode,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const client = new sdk.KnowledgeBaseClient({ endpoint });
    const request = client.search('kb1', 'q');
    await expect(request).rejects.toBeInstanceOf(sdk.KnowledgeBaseAPIException);
    await expect(request).rejects.toMatchObject({
      statusCode,
      errorCode,
      retryable,
      isNetworkError: statusCode === 0,
    });
    if (statusCode === 400) await expect(request).rejects.toMatchObject({ errorMsg: 'bad query' });
    await client.close();
  },
);
