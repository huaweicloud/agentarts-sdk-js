# 知识库检索与切片查询

`KnowledgeBaseClient` 提供三个只读操作。已知知识库 ID 时，可以先按问题检索，再用命中的 `chunkId` 查询原文。需要浏览文档时可以直接分页列出切片。

## 快速开始

使用包含知识库模块的 `@huaweicloud/agentarts-sdk` 版本及 Node.js 20 或更高版本。通过环境变量提供 `HUAWEICLOUD_SDK_AK` 和 `HUAWEICLOUD_SDK_SK`，临时凭据还需 `HUAWEICLOUD_SDK_SECURITY_TOKEN`。示例从 `KB_ID` 读取已有知识库 ID。请使用有权读取该知识库的凭据。

```js
import { KnowledgeBaseClient, KnowledgeBaseAPIException } from '@huaweicloud/agentarts-sdk';

const kbId = process.env.KB_ID;
if (!kbId) throw new Error('请设置 KB_ID');

const client = new KnowledgeBaseClient();
try {
  const result = await client.search(kbId, '差旅费怎么报销？', {
    topK: 5,
    minScore: 0.3,
    rerank: true,
  });
  const first = result.searchResultList[0];
  if (first?.chunkId) {
    const chunk = await client.getChunk(kbId, first.chunkId);
    console.log(chunk.docName, chunk.title, chunk.chunkText);
  }

  const page = await client.listChunks(kbId, { offset: 0, limit: 10 });
  console.log(page.total, page.items.map((chunk) => chunk.id));
} catch (error) {
  if (error instanceof KnowledgeBaseAPIException) {
    console.error(error.statusCode, error.errorCode, error.retryable);
  }
  throw error;
} finally {
  await client.close();
}
```

## 方法与返回值

| 方法 | 参数 | Promise 解析后的结果 |
| --- | --- | --- |
| `search(knowledgeBaseId, query, options?)` | 查询文本长度 1～2048。`topK` 为 1～1000，`minScore` 为 0～1，`rerank` 控制重排。先截取前 K 条，再过滤低分结果 | `KnowledgeSearchResponse` 包含 `total` 和 `searchResultList: SearchHit[]` |
| `listChunks(knowledgeBaseId, options?)` | 按 `docId`、`chunkId` 精确过滤，按 `chunkTitle`、`chunkText` 连续文本过滤。`offset` 默认 0，范围 0～10000。`limit` 默认 10，范围 1～1000 | `ChunkListResponse` 包含 `total` 和 `items: ChunkInfo[]` |
| `getChunk(knowledgeBaseId, chunkId)` | 知识库 ID 和切片 ID | `ChunkInfo` 包含 `id`、`title`、`docId`、`docName`、`chunkText`、`createdAt`、`updatedAt` |

请求和返回模型使用 camelCase，调用 `toDict()` 可得到服务端的 snake_case 字段。未设置的检索选项会省略，显式传入的 `0` 和 `false` 会保留。命中结果的 `score`、`tags`、`imageIds`、`imagePaths` 等字段可能为 `null`。

## 配置和错误处理

- 客户端首次调用时加载凭据。区域可通过 `regionName` 或 `HUAWEICLOUD_SDK_REGION` 指定。知识库按区域使用专用域名 `https://knowledge-base.{region}.huaweicloud-agentarts.com`。例如，西南-贵阳一使用 `https://knowledge-base.cn-southwest-2.huaweicloud-agentarts.com`，知识库 ID 只需作为方法参数传入。
- 地址优先级依次为构造参数 `endpoint`、环境变量 `AGENTARTS_KNOWLEDGE_BASE_ENDPOINT` 和区域默认域名。知识库客户端忽略共享的 `AGENTARTS_CONTROL_ENDPOINT`。自定义地址应指向可信的知识库网关，无需附加 API 路径或查询串。
- 签名优先级依次为 `signMode`、`KB_SIGN_MODE` 和默认值 `v11`。知识库网关使用 V11 派生签名，默认服务名为 `apic`，签名包含查询参数。仅当目标网关明确支持普通 SDK 签名时才使用 `{ signMode: 'sdk' }`。升级后请清除旧示例中的 `KB_SIGN_MODE=sdk` 及共享控制面地址参数。
- `timeout` 单位为秒，默认 30。`verifySsl` 默认开启，可传 CA 文件路径。显式指定的 CA 文件无法读取时，客户端在发出请求前报错。
- `KnowledgeBaseAPIException` 提供 `statusCode`、`errorCode`、`errorMsg`、`isNetworkError` 和 `retryable`。网络失败时状态码为 0，错误码为 `NETWORK_ERROR`。HTTP 200 或 201 响应应返回 JSON 对象。媒体类型需为 `application/json`（忽略大小写和参数）。媒体类型不符、JSON 无法解析或顶层值不是对象时，错误码为 `PARSE_ERROR`。网络失败和 HTTP 429、500、502、503、504 会标记为可重试，客户端不会自动重试。
- `AsyncKnowledgeBaseClient` 与 `KnowledgeBaseClient` 都返回 Promise。前者也可用 `await client.aclose()` 释放资源。

## 对照 AgentArts Python SDK 的 HTTP 服务层

[Python PR #105](https://github.com/huaweicloud/agentarts-sdk-python/pull/105) 中的服务层与客户端有不同的返回约定。从 `@huaweicloud/agentarts-sdk/sdk/service` 导入 `KnowledgeBaseHttpService` 或 `AsyncKnowledgeBaseHttpService`，使用 `listChunks(id, options)`、`getChunk(id, chunkId)`、`search(id, data)` 可保留原始 JSON 和服务端新增字段。列表默认分页与客户端相同。服务层的检索请求体直接使用 `top_k`、`min_score` 等服务端字段。

```js
import { AsyncKnowledgeBaseHttpService } from '@huaweicloud/agentarts-sdk/sdk/service';

const service = new AsyncKnowledgeBaseHttpService();
try {
  const raw = await service.search('kb-123', { query: '报销流程', top_k: 5 });
  console.log(raw.search_result_list);
} finally {
  await service.aclose();
}
```

## 对照 Python v1 请求模型

需要按 [Python v1 接口](https://github.com/guohaodong27/huaweicloud-sdk-python-v3/commit/5d526fee8176b3f836ad5fe50cbc70341a164838) 直接构造请求时，可使用服务层。以下示例只发送指定的分页参数。

```ts
import { KnowledgeBaseHttpService } from '@huaweicloud/agentarts-sdk/sdk/service';
import { ListCoreKnowledgeBaseDocChunksRequest } from '@huaweicloud/agentarts-sdk/sdk/knowledge_base';

const service = new KnowledgeBaseHttpService();
try {
  const request = new ListCoreKnowledgeBaseDocChunksRequest({
    knowledgeBaseId: 'kb-123',
    limit: 20,
  });
  const page = await service.listCoreKnowledgeBaseDocChunks(request);
  console.log(page.total);
} finally {
  await service.close();
}
```

| 服务层方法 | 请求模型 | 响应模型 |
| --- | --- | --- |
| `listCoreKnowledgeBaseDocChunks` | `ListCoreKnowledgeBaseDocChunksRequest` | `ListCoreKnowledgeBaseDocChunksResponse` |
| `showCoreKnowledgeBaseDocChunk` | `ShowCoreKnowledgeBaseDocChunkRequest` | `ShowCoreKnowledgeBaseDocChunkResponse` |
| `searchCoreKnowledgeBase` | `SearchCoreKnowledgeBaseRequest`，其中 `body` 可传 `SearchCoreKnowledgeBaseRequestBody` 或相同字段的对象 | `SearchCoreKnowledgeBaseResponse` |
