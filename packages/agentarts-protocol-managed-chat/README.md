# Managed Chat 服务端

Adapter 调用 `mountManagedChatHttp`，即可在 AgentArts 运行时容器中提供对话、中断和历史接口。提供 `startPlayground` 回调时还会挂载调试接口。客户端访问的公网地址多一段 `/runtimes/{runtime_name}/invocations`。部署使用 `PREFIX_MATCH`，由网关去掉这段前缀。

| 容器内接口 | Adapter 接入点 | 响应 |
| --- | --- | --- |
| `POST /v1/chat/completions` | 新轮次调用 `startChat`，携带问题的 `request_id` 和答案时调用 `answerQuestion` | 命名 SSE 事件 |
| `POST /v1/chat/playground` | `startPlayground` 接收本轮的请求配置、已鉴权的上下文和容器侧请求头 | 与普通对话相同的命名 SSE 事件 |
| `POST /v1/chat/interrupt` | `interrupt` 接收 `cancel`、`supplement`、`pause` 或 `resume`，省略 body 默认 `cancel` | 含 `request_id` 和 `ok` 的 JSON |
| `GET /v1/chat/history?page_idx=1` | `readHistory` 按当前会话读取指定页，每页 50 条、由新到旧 | `history.message`，末帧含 `status: "done"`，包括空页 |

## 在 Adapter 中挂载

```ts
import { AgentArtsRuntimeApp } from '@huaweicloud/agentarts-sdk/sdk/runtime';
import { mountManagedChatHttp, type ManagedChatCallbacks } from '@huaweicloud/agentarts-protocol-managed-chat';
import type { ProtocolAuthenticator } from '@huaweicloud/agentarts-sdk/sdk/runtime';

export function createApp(callbacks: ManagedChatCallbacks, authenticate: ProtocolAuthenticator) {
  const app = new AgentArtsRuntimeApp();
  mountManagedChatHttp(app, { ...callbacks, authenticate });
  return app;
}
```

实现参数和返回值见 `ManagedChatCallbacks` 及其引用的 TypeScript 类型。SDK 校验请求、编码 JSON 和 SSE。已配置技能、会话归属及待答选项由持有这些数据的 Adapter 核对。回调的 `ctx.principal` 来自你提供的鉴权函数，`ctx.sessionId` 来自必填的会话头。Adapter 按已验证的身份、会话和轮次查找执行或历史，客户端可设置的 `userId` 仅作附加信息。

### 直连与托管网关认证

`mountManagedChatHttp` 默认使用**直连模式**：容器侧先校验客户端原始 `Authorization` 及 IAM 签名头（`x-sdk-content-sha256`、`x-sdk-date`），再调用你提供的 `authenticate`。

当部署能保证 Managed Chat 容器路由只接收**已经过鉴权的可信网关**请求时，可显式开启**托管网关模式**：

```ts
mountManagedChatHttp(app, { ...callbacks, authenticate, trustedGateway: true });
```

托管模式下，客户端原始 `Authorization` 与 IAM 签名头由公网入口（网关）处理，容器侧既不要求也不按客户端凭据格式解析这些头（网关保留与否，处理结果一致）；`authenticate` 仍会被调用，且必须返回有效的 `ExecutionPrincipal`，拒绝时仍返回 401。该选项只决定是否强制校验原始认证头，本身不产生身份，也不会从会话头或用户标识头推断身份——信任边界由部署方负责。


- `startChat` 使用 `ctx.requestId` 标识新轮次。普通流返回异步事件迭代器。执行会在反问期间继续占用资源时，返回 `{ events, executionDone }`，其中 `executionDone` 在 DSH 轮次结束且清理完成后结算。SDK 据此持有执行名额。
- `startPlayground(body, ctx, headers)` 与 `startChat` 共用执行名额和事件格式。Adapter 可从容器侧请求头读取网关授权并核对本轮配置。技能下载地址可能带临时签名，写日志、事件和历史时请避免记录。调试中发出反问后，通过原有的 `answerQuestion` 恢复原轮次及其配置。
- 对 SSE 开始前的 Playground 错误，Adapter 可通过 `playgroundErrorMessages` 配置业务码及固定公开文案。匹配的 `ProtocolHttpError` 在 JSON 响应中附加 `error_code` 和 `error_msg`，保留原有的 HTTP 状态与 `code`、`message`。SDK 从该配置取公开文案，避免把异常消息或原因直接公开。
- 发出 `chat.ask_user_question` 后，SDK 结束当前 SSE，原轮次可以继续等待。同一轮可多次反问。Adapter 为每次反问分配独立的 `data.request_id`；同一事件里的一组问题共用这个 ID。SSE 外层 `id`（如提供）始终标识原轮次。
- 客户端在续答请求体中回传 SSE 中的问题 `request_id` 和 `source`。需要保留签名脱敏的 Playground 问题由 SDK 发放对外 ID，并在调用 `answerQuestion` 前恢复 Adapter 原来的问题 ID。回调的 `ctx.requestId` 与回调请求体的 `request_id` 一致。Adapter 按已验证身份、会话和问题查找待答记录，核对来源及选项，原子地消费有效答案，再返回 `{ turnId, events }`。其中 `turnId` 来自这条记录，供 SDK 关联新 SSE 的心跳、错误和最终事件。既有单次审批 Adapter 使用相同 ID 标识轮次和问题时，仍可直接返回事件迭代器。
- 挂载 Playground 后，SDK 按已验证的调用者、会话和已签发的问题查找续答。普通对话沿用 Adapter 的问题 ID。需要保留签名脱敏的 Playground 问题可以用 SSE 中的 ID 或 Adapter 原来的问题 ID 续答，两者共享脱敏规则和有效期。
- 启用 Playground 时，待答问题随 `executionDone` 失效。回调直接返回事件迭代器时，等待期限由 `playgroundQuestionTimeoutMs` 控制，默认为 5 分钟。到期后 SDK 通知 Adapter 取消等待。待答记录保存在当前协议实例的内存中，过期或无对应待答记录的续答返回 HTTP 404。
- Adapter 应监听本次启动或恢复回调的 `ctx.signal`。客户端断连、SDK 检测到已受理的事件流故障，或协议卸载时，该信号通知 Adapter 清理相应执行。正常发出反问时信号仍有效。卸载会等待迭代器清理和已登记的 `executionDone` 结算；Adapter 在收到取消后应确保这些清理能完成。
- `interrupt` 将控制指令交给 DSH，并返回受控轮次的 ID 和实际执行结果。回执可以省略 `data`。提供 `data.result` 时，它的 `intent` 必须与本次请求一致（省略请求体时为 `cancel`），否则 SDK 返回 HTTP 500。Adapter 将 DSH 的变化送入原事件流。暂停和恢复保持原连接，SDK 在空闲时每 10 秒发送 `keepalive`。取消和补充成功后，原流通过 `chat.interrupt_result` 收尾。控制和回答可在新轮次名额占满时进入。
- 查找待答记录等业务校验应在普通 `async` 回调中先完成，再返回事件源。此阶段抛出 `ProtocolHttpError`（从 SDK 的 `/sdk/runtime` 导入）会返回相应的 HTTP 状态及 `{ code, message }`，即使查找时间超过心跳间隔。SDK 在取得迭代器后启动心跳；`async function*` 的函数体要到首次读取才执行。SSE 开始后的执行错误以 `chat.error` 收尾。
- 同时挂载 A2A 或 AG-UI 时，分别使用各自的协议包。容器的健康检查为 `GET /ping`。

## 运行审批示例

包内的 [approval.ts](examples/approval.ts) 是可运行的单用户内存 Adapter。它保存一个待审批轮次，实现回答、取消和分页历史。生产 Adapter 将这些操作接到 DSH 和持久化数据。

安装本次交付的本地 SDK 和协议包后，在使用 Node.js 24 的 ESM 测试项目中运行：

```powershell
Copy-Item node_modules/@huaweicloud/agentarts-protocol-managed-chat/examples/approval.ts .
$env:AGENTARTS_DEMO_TOKEN = 'local-integration-test'
node approval.ts
```

在另一个终端中调用容器内接口：

```powershell
$headers = @{ Authorization = 'Bearer local-integration-test'; 'X-Hw-Agentarts-Session-Id' = 'demo-1' }
$uri = 'http://127.0.0.1:8080/v1/chat'
(Invoke-WebRequest "$uri/completions" -Method Post -Headers $headers -ContentType 'application/json' -Body '{"query":"Run the approved operation"}').Content
```

从 `chat.ask_user_question` 的 `data` 中复制本次审批的 `request_id`，再发送答案。第二次 SSE 的 `chat.final.data.request_id` 应等于第一条 SSE 的外层 `id`，表示继续的是原轮次。

```powershell
$answer = @{ request_id = '<第一条 SSE 返回的 request_id>'; source = 'permission_interrupt'; status = 'answered'; answers = @(@{ selected_options = @('Allow') }) } | ConvertTo-Json -Depth 5
(Invoke-WebRequest "$uri/completions" -Method Post -Headers $headers -ContentType 'application/json' -Body $answer).Content
(Invoke-WebRequest "$uri/history?page_idx=1" -Headers $headers).Content
```

## Playground 资源限制

宿主可在注册时传入 `playgroundLimits`。以下示例沿用上文的 `app`、`authenticate` 和 `callbacks`，替换原来的挂载调用。`callbacks` 须实现 `startPlayground`。技能和插件上限分别调到 100，其他字段沿用默认值。

```ts
import { createPlaygroundRequestParser, mountManagedChatHttp } from '@huaweicloud/agentarts-protocol-managed-chat';

const playgroundLimits = { maxSkills: 100, maxPlugins: 100 };
mountManagedChatHttp(app, { ...callbacks, authenticate, playgroundLimits });

// 其他传输协议在启动时创建同配置的解析器，逐次校验请求。
const parse = createPlaygroundRequestParser(playgroundLimits);
const body = parse({ query: '检查代码', plugins: [] });
```

| 配置 | 对应数组 | 默认上限 |
| --- | --- | ---: |
| `maxPlugins` | `plugins` | 10 |
| `maxSkills` | `skills` | 50 |
| `maxMcpServers` | `tools.mcp_config` | 50 |
| `maxAllowedTools` | `allowed_tools` | 100 |

上限必须是非负安全整数，0 只允许省略或传空数组。宿主负责读取部署环境变量并转换为数字。每个实例在注册时固定配置，请求体不能覆盖上限。直接使用 `parsePlaygroundRequest(body)` 时采用默认上限。普通对话接口的限制保持不变。

插件只接受不带签名和凭据的 HTTPS 对象直链。技能仍支持预签名地址。网关应在转发前校验资源权限，并同步调整自身的数量限制。

## MCP 与插件工具事件

`chat.tool_call` 的 `tool_call.name` 和 `chat.tool_update`、`chat.tool_result` 的 `tool_name` 支持内置工具、MCP 和插件的实际名称（1 至 256 个字符，不含空白和控制字符）。例如 `mcp__gateway-wqs__gaodemcp_maps_geo` 或 `code-linter.check`。同一次调用使用相同的 `tool_call_id`，历史记录保留调用和结果中的名称。宿主仍须独立校验执行权限，并在发送事件前清理敏感参数和结果。
