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

const cp = new ControlPlaneClient({ region: 'cn-southwest-2' });
const resp = await cp.getClient().listCoreRuntimes(new ListCoreRuntimesRequest());
console.log(resp.total);
```

生成方法均为异步（Promise），请求/响应类的构造方式与华为云 Node.js SDK 一致。

### 构造参数

| 参数 | 说明 | 默认 |
|---|---|---|
| `region` | region id | `HUAWEICLOUD_SDK_REGION` / `HUAWEICLOUD_REGION` / `OS_REGION_NAME` 链，最后回退 `cn-southwest-2` |
| `endpoint` | 控制面 endpoint | `AGENTARTS_CONTROL_ENDPOINT`，否则 `https://agentarts.{region}.myhuaweicloud.com` |
| `credential` | 华为云凭据 | 未传时由上游 SDK 从环境变量 AK/SK 解析 |
| `timeoutSeconds` | HTTP 超时（秒） | 30 |
| `retryTimes` | 连接类失败重试次数（0-30） | 0 |
| `ignoreSslVerification` | 跳过 TLS 证书校验 | false |

### 失败日志与重试

```ts
const resp = await cp.invoke('ListCoreRuntimes', () =>
  cp.getClient().listCoreRuntimes(new ListCoreRuntimesRequest()),
);
```

`invoke(operation, fn)` 对连接/超时类失败按 `retryTimes` 重试，并在最终失败时输出带 operation、endpoint、classification、status、request_id、exception 的诊断日志；服务端错误不重试。

## 使用约定

1. 生成的 Node client 返回服务端 JSON 的普通对象（字段为线上 snake_case 名称）；TypeScript 类型可能滞后于服务，读取时可按需类型断言。
2. 上游请求类尚未声明的字段（例如 CreateCoreRuntime 的 `invoke_config.url_match_type`）由 SDK/CLI 在内部补充，不属于公开 API；直接调用生成类时按上游现状使用。
3. UpdateCoreRuntime 对齐上游设计：更新只发送上游声明字段（`invoke_config` 仅 port/protocol），创建专属字段（network_config/agent_gateway_id/arch 等）不会在更新请求中发送。
4. 知识库（Knowledge Base）管理面接口上游暂未发布，待发布后升级 `@huaweicloud/huaweicloud-sdk-agentarts` 版本即可通过 `getClient()` 直接使用。
5. 已验证范围：单元测试 + 云端端到端（同 region ARM 构建机）：`init → build → push → deploy → invoke → destroy`，以及 memory、gateway CLI 管理命令。