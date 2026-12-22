import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as sdk from '@huaweicloud/agentarts-sdk';

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubEnv('HUAWEICLOUD_SDK_AK', 'kb-test-ak');
  vi.stubEnv('HUAWEICLOUD_SDK_SK', 'kb-test-sk');
  vi.stubEnv('KB_SIGN_MODE', undefined);
  vi.stubEnv('AGENTARTS_KNOWLEDGE_BASE_ENDPOINT', undefined);
  vi.stubEnv('AGENTARTS_CONTROL_ENDPOINT', 'https://shared.example.com');
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test('the package exports both Python client entry points', () => {
  expect(sdk.KnowledgeBaseClient).toBeTypeOf('function');
  expect(sdk.AsyncKnowledgeBaseClient).toBeTypeOf('function');
});

const chunk = {
  id: 'c1',
  title: '差旅费',
  doc_id: 'd1',
  doc_name: '报销指南',
  chunk_text: '提交发票',
  created_at: '2026-11-01',
  updated_at: '2026-11-02',
};
const hit = {
  doc_id: 'd1',
  chunk_id: 'c1',
  title: '差旅费',
  chunk_text: '提交发票',
  update_date_time: '2026-11-02',
  doc_type: 'doc',
  file_path: '/文档',
  category: '财务',
  tags: ['出差'],
  score: 0,
  subtitle: '流程',
  repo_id: 'kb1',
  image_ids: ['i1'],
  image_paths: ['/i1'],
};

describe.each(['KnowledgeBaseClient', 'AsyncKnowledgeBaseClient'] as const)('%s', (name) => {
  test('uses the regional endpoint, default pagination and typed chunk results', async () => {
    const client = new sdk[name]({ regionName: 'cn-southwest-2' });
    fetchMock.mockResolvedValueOnce(Response.json({ total: 2, items: [chunk] }));
    const result = await client.listChunks('kb1');
    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.origin).toBe('https://knowledge-base.cn-southwest-2.huaweicloud-agentarts.com');
    expect(Object.fromEntries(url.searchParams)).toEqual({ offset: '0', limit: '10' });
    expect(result).toBeInstanceOf(sdk.ChunkListResponse);
    expect(result.total).toBe(2);
    expect(result.items[0]).toBeInstanceOf(sdk.ChunkInfo);
    expect(result.items[0].docName).toBe('报销指南');
    expect(result.toDict()).toEqual({ total: 2, items: [chunk] });

    fetchMock.mockResolvedValueOnce(Response.json(chunk));
    const detail = await client.getChunk('kb1', 'c1');
    expect(detail).toEqual(result.items[0]);
    expect(detail.toDict()).toEqual(chunk);
    await client.close();
  });

  test('converts all reference fields and only sends supplied options', async () => {
    const client = new sdk[name]();
    fetchMock.mockResolvedValueOnce(Response.json({ total: 1, search_result_list: [hit] }));
    const result = await client.search('kb1', '报销流程？', {
      topK: 5,
      minScore: 0,
      rerank: false,
    });
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
      query: '报销流程？',
      top_k: 5,
      min_score: 0,
      rerank: false,
    });
    expect(result).toBeInstanceOf(sdk.KnowledgeSearchResponse);
    expect(result.searchResultList[0]).toBeInstanceOf(sdk.SearchHit);
    expect(result.searchResultList[0]).toMatchObject({
      chunkId: 'c1',
      docId: 'd1',
      score: 0,
      imagePaths: ['/i1'],
      updateDateTime: '2026-11-02',
    });
    expect(result.toDict()).toEqual({ total: 1, search_result_list: [hit] });
    fetchMock.mockResolvedValueOnce(Response.json({}));
    const empty = await client.search('kb1', 'q', { topK: null, minScore: null, rerank: null });
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({ query: 'q' });
    expect(empty.searchResultList).toEqual([]);
    expect(empty.total).toBe(0);
    await client.close();
  });
});

test('credentials load on first use and are refreshed after aclose()', async () => {
  vi.stubEnv('HUAWEICLOUD_SDK_AK', undefined);
  const client = new sdk.AsyncKnowledgeBaseClient();
  await client.aclose();
  for (const ak of ['test-ak-one', 'test-ak-two']) {
    vi.stubEnv('HUAWEICLOUD_SDK_AK', ak);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const page = await client.listChunks('kb1');
    expect(page.toDict()).toEqual({ items: [], total: 0 });
    expect(new Headers(fetchMock.mock.lastCall?.[1]?.headers).get('authorization')).toContain(ak);
    await client.aclose();
  }
});

test('normalizes missing chunk fields and omits null fields on serialization', () => {
  const detail = sdk.ChunkInfo.fromDict({ doc_id: 'd', title: null });
  expect(detail.id).toBe('');
  expect(detail.title).toBeNull();
  expect(detail.toDict()).toEqual({ id: '', doc_id: 'd' });
});
