# 管理面 API 调用方式（ControlPlaneClient / 上游生成 SDK）

## 变更说明

为降低管理面接口的长期维护成本，AgentArts SDK 的管理面调用（创建、查询、更新、删除云上资源）不再由自研高层客户端逐接口包装，而是**复用华为云上游生成包** `@huaweicloud/huaweicloud-sdk-agentarts`，通过 `ControlPlaneClient` 暴露生成的 `AgentArtsClient`。新增管理面 OpenAPI 只需升级依赖版本即可使用。

- 数据面（Agent 调用、流式输出、文件上传下载、Memory session/message 等）**调用方式不变**。
- 存量高层客户端（`RuntimeClient` / `GatewayClient` / Memory 相关客户端）保留为兼容层，签名与行为不变，计划后续下线。
- CLI 内部已全部切换到该通道，命令参数与输出语义保持不变，开发者无感知。

## 基本用法

```ts
import { ControlPlaneClient } from '@huaweicloud/agentarts-sdk';
import { ListCoreRuntimesRequest } from '@huaweicloud/huaweicloud-sdk-agentarts';

const cp = await ControlPlaneClient.create({ region: 'cn-southwest-2' });
const resp = await cp.getClient().listCoreRuntimes(new ListCoreRuntimesRequest());
console.log(resp.total);
```

生成方法均为异步（Promise），请求/响应类的构造方式与华为云 Node.js SDK 一致。

### 构造参数

| 参数 | 说明 | 默认 |
|---|---|---|
| `region` | region id | `HUAWEICLOUD_SDK_REGION` / `HUAWEICLOUD_REGION` / `OS_REGION_NAME` 链，最后回退 `cn-southwest-2` |
| `endpoint` | 控制面 endpoint | `AGENTARTS_CONTROL_ENDPOINT`，否则 `https://agentarts.{region}.myhuaweicloud.com` |
| `credential` | 显式凭据；未传时 `ControlPlaneClient.create()` 走环境 → profile → 元数据凭据链 | 由 `create()` 解析 |
| `timeoutSeconds` | HTTP 超时（秒） | 30 |
| `retryTimes` | 连接/超时类失败重试次数（0-30） | 0 |
| `ignoreSslVerification` | 跳过 TLS 证书校验 | false |
| `caPath` | 启用校验时使用的私有 CA 证书文件路径 | — |

### 失败日志与重试

```ts
const resp = await cp.invoke('ListCoreRuntimes', () =>
  cp.getClient().listCoreRuntimes(new ListCoreRuntimesRequest()),
);
```

`invoke(operation, fn)` 对连接/超时类失败按 `retryTimes` 重试，并在最终失败时输出带 operation、endpoint、classification、status、request_id、exception 的诊断日志；服务端错误不重试。

## 各服务管理面方法

具体方法名、请求类/响应类与新的调用方式示例，请参见对应服务的使用指导：

- [Runtime 使用指导](runtime_user_guide.md)（Agent 运行时、访问方式、版本/规格、标签）
- [Memory 使用指导](memory_user_guide.md)（记忆空间、API Key）
- [Gateway 使用指导](gateway_user_guide.md)（网关、网关目标）
- [Tools 使用指导](tools_user_guide.md)（代码解释器）

新增管理面 API 的调用方式与升级上游依赖的方法见[如何新增和调用管理面 API](management_plane_api_extension.md)。