# A2A / AG-UI 协议实现

> 复验发现的四项 A2A 缺陷已修复。详见 [复验报告与修复记录](runtime_protocols_revalidation.md)。

提供两个可选协议包，基础 SDK 不加载协议依赖。完整业务协议入口分别是 `createA2aService()` 和 `createAguiAgent()`；原有 `createA2aAdapter()` / `createAguiAdapter()` 保持文本模式兼容，不能用文本适配器验收完整能力。两个协议包纳入与主包相同的 npm 发布流程（顺序与版本约定见 [CONTRIBUTING](../../../CONTRIBUTING.md)），云端透传未验收。

## 已实现能力

| 方面 | A2A 1.0 | AG-UI 1.0 |
| --- | --- | --- |
| 传输 | 官方 JSON-RPC、HTTP+JSON REST、gRPC，共享任务引擎 | HTTP/SSE，官方 schema、分块转换、时序验证与客户端 reducer |
| 基础 | 发现、发送、流式发送、查询、过滤分页、取消、活跃任务订阅 | 生命周期、文本、错误、取消；完成 run 的快照重放与可选断连保活 |
| 续接 | 同一 taskId 的 INPUT_REQUIRED / AUTH_REQUIRED 多轮消息，context、历史和 checkpoint | 新 runId + 相同 threadId 的 interrupt/resume，校验答案覆盖、重复与过期；可选的运行中接入 |
| 运行生命周期 | — | 可选断连保活与运行中接入；`POST {path}/stop` 显式取消活跃 run |
| 内容 | text/raw/url/data parts，文件 artifacts、append/lastChunk，MIME 协商 | 文本和多模态输入、工具调用/参数/结果、共享状态快照与 JSON Patch |
| 扩展事件 | 扩展 URI 协商、required 校验和激活；业务解释扩展语义 | reasoning、activity、step、subagent、CUSTOM、RAW；包括官方 chunk 转换 |
| Card / 推送 | 认证扩展 Card、签名/验签工具；Webhook 配置 CRUD/分页与投递 | 由应用回调产生业务结果与中断 |
| 持久化 | 身份隔离的任务、幂等索引、checkpoint、推送配置 | 身份隔离的线程、近期 run 快照、状态、checkpoint、待处理 interrupts、独立线程历史 |
| 扩展路由 | — | AgentArts `GET {path}/history`、`POST {path}/stop`（非 AG-UI 标准；历史分页返回 AG-UI 事件） |
| 调试回放 | — | `replayByRunId` 按 `threadId`+`runId` 取回已保留 run 的快照，默认关闭 |

基于 `@a2a-js/sdk@1.3.0` 和 `@ag-ui/core/client/encoder@1.0.5`。这是具体版本的实现及本地互操作验收，不代表通过官方完整 TCK 或支持后续所有协议版本。A2A 不提供 0.3 兼容绑定。

## 调用已部署的运行时

从 `@huaweicloud/agentarts-sdk/sdk/service` 导入 `RuntimeClient`、`A2aAgentCard`、`A2aRequest`、`A2aSendResult`、`A2aTask`、`A2aStreamEvent`、`RunAgentInput` 和 `AguiEvent`。调用方只提供网关数据面基址、运行时名称、平台会话 ID 和协议对象。SDK 固定生成一层 `/runtimes/{runtimeName}/invocations`，不会向 Card 中声明的远端地址自动转发凭据。

| 客户端调用 | 网关剥离前缀后容器收到的请求 | 返回值 |
| --- | --- | --- |
| `getA2aAgentCard` | GET `/.well-known/agent-card.json` | Agent Card |
| `invokeA2a` 默认 JSONRPC | POST `/a2a` | 解包后的 result 或事件流 |
| HTTP+JSON 发送消息 | POST `/a2a/rest/message:send` 或 `message:stream` | 任务或消息，流式时返回事件流 |
| HTTP+JSON 查询、列举 | GET `/a2a/rest/tasks/{id}` 或 `/a2a/rest/tasks` | 任务或分页结果 |
| HTTP+JSON 取消、订阅 | POST `/a2a/rest/tasks/{id}:cancel` 或 `{id}:subscribe` | 任务或事件流 |
| `invokeAgui` | POST `/ag-ui` | AG-UI 事件流 |

例如网关接收 `GET /runtimes/demo/invocations/.well-known/agent-card.json`，按 `PREFIX_MATCH` 转发到容器的 `GET /.well-known/agent-card.json`。部署时保留容器默认短路径，并按下文配置 Card 的 `publicPathPrefix`。直接运行容器示例时，需要在前面接入执行上述转发的网关才能运行此客户端。

### 运行客户端示例

[TypeScript 示例](../../../packages/agentarts-sdk/examples/runtime-protocol-client.ts) 包含独立的 A2A 和 AG-UI 调用。先安装仓库依赖，设置 `AGENTARTS_RUNTIME_DATA_ENDPOINT`（如 `https://gateway.example.com`）、`AGENTARTS_RUNTIME_NAME` 和 `AGENTARTS_PROTOCOL_TOKEN`（仅令牌值）。可选的 `AGENTARTS_ENDPOINT_NAME` 选择发布的 Endpoint。以下命令从仓库根目录执行，Node.js 22.18 及以上可直接运行此 TypeScript 文件。

```sh
pnpm build
pnpm typecheck
node packages/agentarts-sdk/examples/runtime-protocol-client.ts a2a
node packages/agentarts-sdk/examples/runtime-protocol-client.ts rest
node packages/agentarts-sdk/examples/runtime-protocol-client.ts agui
```

Bearer 凭据由构造参数 `accessToken` 提供，单次请求可用 `options.bearerToken` 覆盖。IAM 调用使用 `signMode: SignMode.V11_HMAC_SHA256`、`regionId` 和 SDK 凭据配置，不能混用 Bearer。公共选项还包括 `userId`、`endpoint` 和以秒计的 `timeout`。默认 POST 为 900 秒，GET 使用客户端超时。平台会话 ID 写入 `x-hw-agentarts-session-id`，协议里的 `contextId`、`taskId`、`threadId`、`runId` 由应用独立管理。

A2A 使用 `A2A-Version: 1.0`，方法为 `SendMessage`、`SendStreamingMessage`、`GetTask`、`ListTasks`、`CancelTask` 和 `SubscribeToTask`。参数采用 JSON 格式的协议字段。JSON-RPC 的 `id` 省略时自动生成，任务 ID 用 `params.id`。在第四个参数传入 `{ binding: 'HTTP+JSON' }` 可切换传输，路由租户通过 `params.tenant` 指定。AG-UI 使用请求体的 `protocolVersion`，默认值为 `1.0`。仅在调用 `invokeAgui` 时加载 `@ag-ui/core` 的校验模块。

```ts
const events = await client.invokeA2a(runtime, sessionId, {
  method: 'SendStreamingMessage',
  params: { message: { messageId: randomUUID(), role: 'ROLE_USER', parts: [{ text: '你好' }] } },
});
for await (const event of events) {
  if ('statusUpdate' in event) console.log(event.statusUpdate.status.state);
}
```

### 错误和关闭

- HTTP 非 2xx 抛出 `APIException`，读取 `statusCode`、`errorCode`。建立响应前超时或网络失败时 `statusCode` 为 0。
- HTTP 200 中的 JSON-RPC 错误和不合法的事件抛出 `RuntimeProtocolError`。JSON-RPC 错误保留 `code`、`message` 和 `data`。HTTP+JSON 流内错误的 `details` 可从 `data` 读取。AG-UI 开始和完成事件的 `threadId`、`runId` 必须与请求一致。AG-UI 的 `RUN_ERROR`、A2A 的失败状态作为协议事件交付。
- AG-UI HTTP 校验错误保留 `error` 字段与 HTTP 状态码；经过审核的校验错误附带公开的 `message` 与 `detail`（最多 8 条，每条只含字段路径、`code` 与不超过 200 字符的固定文案；文本长度类错误还带 `limit`/`actual`），不包含请求值、凭据或上游异常文本。非 `ProtocolHttpError` 只返回 `{"error":"INTERNAL_ERROR"}`。
- 流读取失败或缺少结束事件时抛出 `RuntimeStreamError`。A2A 返回直接消息、任务终态或等待输入/授权时，本次事件流结束。AG-UI 以 `RUN_FINISHED` 或 `RUN_ERROR` 结束。
- `for await` 中的 `break` 或显式 `await events.return(undefined)` 会释放连接，包括尚未开始或正在等待下一帧的情况。若需取消 A2A 任务，调用 `invokeA2a(runtime, sessionId, { method: 'CancelTask', params: { id } })`。

**验证范围**　本地 `tests/acceptance/full_protocols.test.ts` 用剥离前缀的 HTTP 网关连接仓库的 A2A 和 AG-UI 服务，覆盖发现、发送、单任务查询、列表、取消和事件流。可用 `pnpm test:protocol` 复验。真实云网关的 GET/POST 放行、路径与查询参数转发、会话头透传、IAM 鉴权及 SSE 缓冲行为仍待联调。

## 完整 API 的使用

可运行示例：[protocol_agent/full.ts](../../../examples/protocol_agent/full.ts)，命令见该目录 README。它通过一次 `app.run()` 在 8000 同时提供 AG-UI、A2A Agent Card、JSON-RPC 和 REST，两者共用运行时和本地存储。

使用 `app.registerProtocol(createAguiAgent(options))` 或 `mountA2aHttp(app, options)` 获取注销句柄。
`await handle.dispose()` 先停止对应路由接收新请求，再等待该协议收尾。重新挂载时创建新实例。
两者共用 `maxConcurrency`。设置 AG-UI 的 `maxRequests` 可启用独立 HTTP 请求额度，A2A HTTP 默认拥有独立的 64 个请求额度。同一个认证回调最多同时处理 64 次认证。当 A2A 与 AG-UI 同时注册并共用这个回调时，各最多占用其中 32 个。只有一类协议使用该回调时，可以使用完整的 64 个名额。A2A 独立服务在同一进程中参与相同的额度分配。认证超时或请求中断后，额度会在回调实际结束时释放。无需真实模型或云凭据。

```ts
import { AgentArtsRuntimeApp, FileProtocolStorage } from '@huaweicloud/agentarts-sdk/sdk/runtime';
import { createAguiAgent, EventType } from '@huaweicloud/agentarts-protocol-agui';

const runtime = new AgentArtsRuntimeApp({ maxConcurrency: 4 });
const storage = new FileProtocolStorage('./.agentarts-protocol');
runtime.use(createAguiAgent({
  authenticate, storage,
  execute(input, context) {
    context.emit({ type: EventType.STATE_SNAPSHOT, snapshot: { stage: 'ready' } });
    if (!context.checkpoint)
      return context.interrupt([{ id: 'approval', reason: 'confirmation' }], { stage: 'approval' });
    context.emitText('Resumed');
    return { result: { done: true } };
  },
}));
runtime.run('127.0.0.1', 8000);
```

`authenticate` 必须验证凭据并返回服务端解析的 `{ tenantId, subject }`。身份不能来自请求体、taskId/threadId 或客户端声明的路由 tenant。A2A Card 的路由 tenant 与身份 tenant 独立校验。

`createA2aService({ runtime, authenticate, agentCard, storage, execute })` 返回 `http`（可传给 Node createServer 或挂载于 Express）、`grpcDefinition`、`grpcService`、`handler` 和 `close()`。HTTP 默认路径是 `/a2a`、`/a2a/rest`、`/.well-known/agent-card.json`。Card 必须显式声明真实 URL、绑定、版本及认证方式；HTTPS 为默认要求，仅回环开发允许 HTTP。A2A 请求使用 `A2A-Version: 1.0`。

在使用 `PREFIX_MATCH` 并剥离路径前缀的网关后部署时，`createA2aService()` 和 `mountA2aHttp()` 接受 `publicPathPrefix`。例如，网关剥离 `/runtimes/demo/invocations`，容器配置 `rpcPath: '/a2a'` 和 `restPath: '/a2a/rest'`，则 Card 的 JSON-RPC、HTTP+JSON 地址分别以 `/runtimes/demo/invocations/a2a` 和 `/runtimes/demo/invocations/a2a/rest` 结尾。容器继续在 `cardPath` 提供发现文档，AG-UI 也在容器配置的 `path`（默认 `/ag-ui`）接收请求。省略 `publicPathPrefix` 时，Card 使用原有路径。仅注册协议的 Runtime 仍可通过内部 `GET /ping` 检查健康状态，调用 `app.entrypoint(...)` 后才启用 `POST /invocations`。

文本模式的 `createA2aAdapter()` 也接受 `publicPathPrefix`。该接口用 `path` 设置容器内的 JSON-RPC 路径，Card 对外公布 `publicPathPrefix + path`。

```ts
import * as grpc from '@grpc/grpc-js';
// service 是 createA2aService() 的返回值；Card 同时声明实际 GRPC 地址。
const server = new grpc.Server();
server.addService(service.grpcDefinition, service.grpcService);
// 生产环境配置 TLS；不要使用 createInsecure() 暴露公网端口。
server.bindAsync('127.0.0.1:8002', credentials, onBound);
```

gRPC 服务器、TLS 与监听端口由宿主应用管理；SDK 注册认证后的官方绑定。HTTP/REST/gRPC、AG-UI 和既有 HTTP/WS 共享同一 runtime 的执行名额。`runtime.shutdown()` 同时关闭所有已注册协议引擎；应用还须关闭自己创建的监听器。

## 执行与业务边界

A2A 执行器接收官方 typed `Message`，可返回字符串或 `{ state, artifacts, checkpoint }`。`context.emitArtifact(artifact, append)` 持久化并发布产物；`setStatus()` 设置最终/等待状态，在执行真正结束后发布。`saveCheckpoint()` 显式保存恢复点。遇到 INPUT_REQUIRED / AUTH_REQUIRED，后续用户消息携带同一个 taskId 进入同一任务；终态不允许继续。若上一轮仍在投递最后一批 Webhook，续接暂时返回操作错误，投递批次结束后可重试。取消已暂停的任务也会推送状态更新。

AG-UI 执行器接收未经文本扁平化的完整校验输入，`context.emit()` 接收官方 Event，`emitText()` 提供文本便捷接口；生命周期由适配器管理，不能由业务重复发送。`callTool()` 只能引用本次输入声明的工具，发布调用供前端执行；前端在后续输入中回传 tool 消息。`toolResult()` 可发布服务端受控工具的结果。SDK 不自动执行客户端提供的函数、代码或工具参数。

`context.interrupt(interrupts, checkpoint)` 结束当前 run 为 interrupt；客户端使用新 runId、相同 threadId，并传入 `resume: [{ interruptId, status: 'resolved', payload }]` 或 cancelled。待处理中断必须全部回答；已过期项不能 resolved。`context.resume`、`checkpoint` 与 `state` 提供恢复输入。状态仍需按业务权限校验；协议校验不等于业务授权。

完整模式保留 system/developer/tool 等合法消息角色。对外应用必须自行决定这些输入的信任等级，不能把客户端内容当作服务端可信策略。扩展、工具、附件消费与业务副作用由回调实现；协议层提供类型、传输与状态契约，不会自动赋予应用某个外部服务的能力。

### AG-UI 历史读取（AgentArts 扩展）

`createAguiAgent` 另外注册 `GET {path}/history`（默认 `GET /ag-ui/history`）。这不属于 AG-UI 1.0 标准，返回的 `messages` 中每一项都是与实时流相同结构的 AG-UI 事件对象（`RUN_STARTED`、`REASONING_*`、`TEXT_MESSAGE_*`、`TOOL_CALL_*`、`CUSTOM`、`RUN_FINISHED` 等），而不是归约后的 `Message`。客户端可以用处理实时流的同一套 AG-UI reducer 回放历史。为兼容历史响应结构，事件仍放在 `messages` 字段中。

内置历史在记录的 `RUN_STARTED` 中附带一个仅含 `threadId`、`runId` 和该 run 输入 `messages` 的 `input` 投影（`tools`/`context` 为空，不包含 `state`、`resume`、`forwardedProps`），使 AG-UI reducer 能按消息 id 合并用户消息；实时流中的 `RUN_STARTED` 不变。该投影计入历史体积预算，客户端每轮重发完整会话会更快触发裁剪。

```http
GET /ag-ui/history?threadId=<id>&pageIdx=1&pageSize=20
Authorization: Bearer <token>
```

响应为 `{ messages, pageIdx, pageSize, totalPages }`。`threadId` 必填；`pageIdx` 从 1 开始，默认 1、最大 10000；`pageSize` 默认 50、范围 1 至 1000，按历史条目（即事件）计数。`totalPages` 为 1 至 10000，空会话返回一个空页。每页按时间从旧到新排列；页边界可能落在一次 run 的事件中间，客户端应按页序读取并拼接后再回放。

接口复用运行入口的认证与会话解析；历史按已验证身份、平台会话和 `threadId` 隔离，查询参数不能改变身份。只读接口不参与 run 或 resume 状态机，也不提供活跃 run 的网络重连；活跃 run 接入见下文的生命周期选项。

未提供 `readHistory`（别名 `history`）时，协议层把每次已完成、失败或中断 run 的服务端校验事件流记录在该线程的独立存储 scope 中，不受“仅保留最近 8 个 run”限制；记录包含终止事件 `RUN_FINISHED` / `RUN_ERROR` 以及完整的 interrupt outcome。默认复用 `storage`，可用 `historyStorage` 单独限制配额。历史写入是尽力而为，失败不会改变 run 结果。历史记录计入所选存储的条数上限，线程较多时应为历史单独配置存储，避免挤占 run 的保留空间。

一个线程历史是一条存储记录。`maxHistoryMessages`（默认 1000，表示历史事件条数）与 `maxHistoryBytes`（默认 2 MiB）超出时按完整 run 从最旧开始丢弃，并始终保留最新的 run 及其终止事件，设为 0 表示不限制；这样超长对话仍然可读 newest 部分，且不会破坏 run 事件配对。存储层还会对整条记录施加自身的节点与字节预算；写入被拒绝时按完整 run 从最旧开始继续丢弃（最少保留最新一轮），保证历史持续记录新 run 而不是停止更新。

也可以由宿主提供 `readHistory(query, { principal, signal, session })`，返回一页 `{ messages, totalPages }` 或该线程完整的有序事件数组，由协议层校验并按需分页；单页事件数不得超过请求的 `pageSize`，无效事件会被拒绝。`principal` 是已验证的租户与主体，`session` 是不可逆的作用域摘要而非平台会话 ID；需要原始平台会话 ID 的宿主可从运行时上下文读取（`AgentArtsRuntimeContext.getSessionId()`）。数据源可以是宿主的会话持久化记录，避免依赖客户端本次回传的 `input.messages`。若历史需要显示用户消息，provider 返回的 `RUN_STARTED` 也应包含相应的 `input.messages`（或等效的消息事件）。

### 按 runId 回放（AgentArts 扩展）

`createAguiAgent({ replayByRunId: true })` 开启调试用的 run 回放，默认关闭。环境变量等开关由宿主自行读取后传入该选项；鉴权与身份/平台会话隔离不变。

```http
POST /ag-ui
Authorization: Bearer <token>

{ "threadId": "...", "runId": "..." }
```

命中后返回原有快照流：`RUN_STARTED`、`MESSAGES_SNAPSHOT`、`STATE_SNAPSHOT`，最后是 `RUN_FINISHED` 或 `RUN_ERROR`，不会调用 `execute`。

- `threadId` 是存储主键，必须提供；查询限定在当前已验证身份、平台会话和 namespace 内。
- 开启后放宽 `messages`/`state`/`tools` 等输入必填项和指纹比较；请求带 `messages` 字段且规范化指纹不同时回放并记录警告。关闭时保持原有校验与 `409 RUN_CONFLICT` 行为。
- 仅查询形式（请求没有 `messages` 字段）且 runId 未被保留时返回 `404 RUN_NOT_FOUND`，不会启动新 run。带完整 `RunAgentInput` 且 runId 未保留时仍按新 run 执行；空 `messages` 数组仍属于正常输入路径。缺少 `threadId` 时返回 `400 INVALID_INPUT`。
- run 仍为 `running` 时，默认返回 `409 RUN_INTERRUPTED`，不暴露不完整的进行中快照；开启 `attachRunning` 并命中当前进程内活跃 run 时改为接入续流，见下文。
- 仅能查询当前保留窗口内的 run（每个线程最多 8 条）；被淘汰的 run 返回 `404`。这里只做快照回放，不提供 token 级或持久化事件回放。

### 断连保活、运行中接入与显式中止（AgentArts 扩展）

`createAguiAgent` 提供两个默认关闭的生命周期选项，环境变量等开关由宿主读取后传入：

- `detachOnDisconnect`：HTTP 连接关闭时只结束当前 SSE 订阅，不取消执行；run 继续运行并正常落盘为 `success`。默认 `false`，即断连取消。
- `attachRunning`：允许 `threadId` 和 `runId` 相同的请求接入当前活跃 run，而不是返回 `409 RUN_ALREADY_ACTIVE`。完整 AG-UI 输入仍校验规范化指纹；同时开启 `replayByRunId` 时允许用 `{ threadId, runId }` 定位并放宽指纹比较。接入只订阅已有事件流，不再次调用 `execute`。

接入流从已保留的第 1 个事件开始补发并继续接收直到终态。事件保留窗口默认最多 8192 条、字节上限取 `maxOutputBytes` 与 512 KiB 的较大值；超出时以 `RUN_ERROR` / `HISTORY_LOST` 明确告知，不会静默丢失。`executionTimeoutMs` 仍是硬超时。`live` 状态在进程内维护，多副本部署需要会话粘性或共享活跃状态。

无法接入活跃 run 时，`409 RUN_ALREADY_ACTIVE` 响应同时返回该活跃 run 的标识：`{"error":"RUN_ALREADY_ACTIVE","threadId":"t-1","runId":"r-1"}`。调用方可据此调用 `POST {path}/stop` 显式取消。即使开启 `attachRunning`，使用不同 `runId` 的新请求仍返回该响应。旧文本适配器对活跃的 `threadId`+`runId` 请求也返回相同字段。

`POST {path}/stop`（默认 `/ag-ui/stop`，playground 为 `/ag-ui/playground/stop`）只执行 cancel，不引入 `intent` 字段：

```http
POST /ag-ui/stop
Authorization: Bearer <token>
Content-Type: application/json

{ "threadId": "t-1", "runId": "r-1" }
```

- 活跃 run：取消并等待落盘，返回 `200`，`{"request_id":"...","ok":true,"data":{"result":{"event_type":"agui.stop_result","threadId":"t-1","runId":"r-1","success":true,"outcome":{"type":"cancelled"}}}}`。
- 已结束 run：返回 `200`，`{"request_id":"...","ok":false,"data":{"result":{"event_type":"agui.stop_result","success":false,"message":"No active run"}}}`。
- runId 不存在：`404 RUN_NOT_FOUND`。接口复用运行入口的认证与平台会话解析；不负责取消已经以 interrupt 结束的暂停轮次。

`attachRunning` 与 `detachOnDisconnect` 为独立选项；通常同时开启。未开启时保持原有关闭连接即取消、活跃 run 返回冲突的语义。

文件 url 和 AG-UI provider/file 来源保持为引用，不自动下载、不读本地路径。需要消费文件时，应在业务侧增加大小、类型、来源与权限控制。structured data 支持 null；二进制 raw 使用官方 protobuf/ProtoJSON 编码。

## 可替换存储及恢复

`ProtocolStorage` 的 `get(scope,key)`、`update(scope,key,change)`、`list(scope)` 可替换。update 必须对同一键原子执行，change 为纯函数；scope 由 namespace 与认证身份构成。不同逻辑 Agent 共用存储时应配置不同 namespace，并在重启间保持该值稳定。

内置 `MemoryProtocolStorage` 与 `FileProtocolStorage`。拒绝符号链接目录与记录、危险 JSON 键及非 JSON 对象。写入时同步文件并原子替换。POSIX 上目录默认 0700、记录 0600，替换后同步目录。Windows 上应将存储放在仅运行账户可访问且可修改的目录，权限由 ACL 管理，SDK 不校验 ACL，也不执行目录 fsync。支持可选 32 字节 AES-256-GCM 密钥。配置密钥时拒绝读未加密记录；密钥应由环境/密钥管理服务提供，不能提交到代码仓。

默认最多 1024 条记录、单条 4 MiB、总量 64 MiB；A2A 幂等索引也计入记录数，每身份默认最多 64 个任务。满容量时拒绝写入，不能无限使用磁盘；应用需制定保留/归档策略。AG-UI 保留最近至多 8 个 run 并按记录大小淘汰旧 run，旧 run 淘汰后不保证永久幂等；A2A 历史也有大小上限。AG-UI 内置线程历史另用每个线程一条记录（独立 scope，按线程 id 定位），同样计入所选存储的条数、单条与总量限额；可用 `historyStorage` 隔离配额，历史过长时受单条记录大小限制。

### 文件存储超限后的维护

条数与总字节限额按整个目录计算，不是每个 scope 独立配额。调低条数限额导致已有记录数超限时，普通 `list(scope)` 仍抛出 `CAPACITY`，不会悄悄返回部分结果；新增/覆盖写入继续执行原有容量检查。`update(scope,key,() => undefined)` 可在条数或总字节超限时删除，但仍受普通读取预算限制。

`FileProtocolStorage` 额外提供 `scan(scope, options)` 与 `remove(scope,key,options)`，不改变自定义 `ProtocolStorage` 的必选接口。维护读取预算独立于写入限制，适合调低单条大小限制后的清理；`remove` 先验证/解密记录，再删除，返回是否存在。错误密钥、损坏记录、身份不匹配和符号链接均不会被当成可安全删除的记录。

```ts
// 暂停该目录的业务写入，由应用决定哪些记录可回收。
let after: string | undefined;
do {
  const page = await storage.scan<MyRecord>(scope, {
    after,
    limit: 100,
    maxScanEntries: 100_000,
    maxBytes: 8 * 1024 * 1024,
    maxRecordBytes: 4 * 1024 * 1024,
  });
  for (const { key, value } of page.records) {
    if (canDiscard(value)) {
      await storage.remove(scope, key, { maxRecordBytes: 4 * 1024 * 1024 });
    }
  }
  after = page.nextCursor;
} while (after !== undefined); // 空 records 也可能仍有下一页
```

- `limit` 默认 100、最多 10000，限制每页候选文件数量，包含其他 scope 的候选；只返回指定 scope 的记录。
- `maxScanEntries` 默认 100000。每次从目录迭代读取，超过此目录项预算会明确报 `INPUT_LIMIT`，不返回部分成功；大目录可显式增大预算。所有目录项（包括非记录文件）都计入。
- `maxBytes` 默认 8 MiB，限制每页读取的编码文件字节总量（含其他 scope）。预算用尽时返回继续游标；若下一个文件单独超过预算，则报 `INPUT_LIMIT`，需显式增大预算才能前进。
- `maxRecordBytes` 默认 4 MiB，复用现有读取校验：编码文件最多 `2 * maxRecordBytes + 4096` 字节，解码后的记录信封最多 `maxRecordBytes + 4096` 字节，记录值 `value` 的 JSON UTF-8 编码必须独立满足 `maxRecordBytes`（包括 JSON 引号、转义等开销），不能占用信封预留空间。普通读取也执行对应的值大小校验。JSON 深度、复杂度、加密及身份校验不放宽。旧记录更大时，为 `scan/remove` 显式指定足够但有限的预算；普通写入限额不变。
- 游标按文件名排序，不依赖数组下标，删除已扫描页面不会跳过后续已有记录。每页与同目录的写入/删除共享进程内队列；整个分页过程不是快照。并发新写入可能落在游标之前，完整维护时应暂停写入，或在写入结束后从头重扫。
- 每页最多保留 `limit + 1` 个文件名；每页会重新扫描目录，所以完整维护耗时随页数和目录大小增长。此接口面向受控维护，不应替代业务查询。

SDK 不自动决定保留策略，也不跨 scope 回收。若本 scope 清理后仍满额，应由有权限的应用维护其他 scope；不能以此接口绕过正常写入额度。A2A 任务与幂等记录、AG-UI checkpoint 和运行状态的关联保留规则由应用负责。


已结束/等待的任务与线程可在重启后查询和续接；进程在执行中崩溃后，A2A 将遗留 owner 的任务转为 INPUT_REQUIRED，等待显式后续消息从 checkpoint 继续；AG-UI 使用新 runId 恢复业务 checkpoint。同一个旧 running runId 返回冲突。不会自动重放未知副作用；业务必须设计幂等键与恢复点，不能承诺外部副作用 exactly-once。

FileProtocolStorage 的协调范围是**一个 OS 进程、一个目录**，可在该进程中创建多个 storage 实例。它不支持多个进程同时写同一目录。多副本仍需另行实现数据库原子性、分布式所有权/租约、事件通道与集群容量控制，不能只换存储就宣称多实例可用。

## 安全与资源约束

认证默认 5 秒、每认证器最多 64 个实际未结束调用；异常完全脱敏。HTTP 默认 1 MiB / 10 秒及 64 个活跃协议请求。CORS 仅支持配置的精确来源；OPTIONS 不执行 Agent。旧 `/invocations`、`/ws` 若启用，应另行保护。

完整执行默认 120 秒协作取消，只有实际执行/清理完成才释放名额。A2A 断流不取消任务，应显式 CancelTask；AG-UI 断流请求取消。慢消费者丢失历史会得到显式错误。AG-UI 累计输出默认 1 MiB，事件窗口 256 条 / 512 KiB，单条事件也受窗口字节上限约束；A2A 单条产物 512 KiB、产物总计 1 MiB、事件窗口及累计输出各 2 MiB。协议事件通过官方 schema 与时序校验，状态 JSON Patch 禁止原型修改。

成功结果先持久化再发布终态；持久化失败返回协议错误，不伪报成功。回调必须响应 signal 并结束资源清理，SDK 不能强制终止任意用户 JavaScript 或回滚外部事务。

Webhook 必须显式配置 allowedOrigins；默认 HTTPS，仅显式本机测试允许回环 HTTP。拒绝私网/元数据地址、URL 内凭据、重定向；每次 DNS 解析后锁定 IP，限制 DNS 与 HTTP 超时、并发、请求/响应大小。配置持久化。投递使用有界并发，任务在当前批次等待可用名额及投递结果，因此慢回调会增加同步等待时间。失败脱敏记录，当前没有跨重启持久化 outbox 或 exactly-once 保证。接收方须幂等处理，并通过任务查询补偿。Basic/Bearer 凭据只用于对应 allowlist 目的地。

Card 签名通过 `signCard` 在最终能力声明后生成；导出官方 `generateAgentCardSignature` / `verifyAgentCardSignature`。密钥选择和可信公钥解析属于部署配置，不自动访问任意 jku 地址。扩展 Card 默认要求认证，公共 Card 也默认认证，公开发现需显式 publicAgentCard。

## 验证与发布

运行 `pnpm typecheck`、`pnpm test`、`pnpm test:protocol`、`pnpm test:integration`、`pnpm build`。详见 [验收记录](runtime_protocols_validation.md)。默认测试包含协议验收及既有 SDK/CLI 测试。

四个包按 identity → SDK → A2A → AG-UI 协调发布，实际发布前应用 changeset 并通过版本校验。当前没有执行发布。

未提供云端测试地址，本轮不包含 AgentArts 网关路径、SSE 透传、实际凭据/模型与 TLS 部署验收；也不包含多实例/分布式验收。

规范参考：[A2A 1.0](https://a2a-protocol.org/latest/specification/)、[AG-UI](https://docs.ag-ui.com/spec/1.0)。

## 可选的平台会话隔离与跨域会话头

`createA2aService`、`mountA2aHttp`、`createAguiAgent` 以及两个简化适配器都接受以下选项。两个选项独立生效。请同时升级核心 SDK 和使用的协议包。

```ts
import type { ProtocolSessionOptions } from '@huaweicloud/agentarts-sdk/sdk/runtime';

const sessionOptions: ProtocolSessionOptions = {
  async resolveSessionScope({ headers, signal }, principal) {
    const id = headers['x-hw-agentarts-session-id'];
    if (id === undefined) return undefined;
    // verifyOwnership 由应用实现，必须核对租户、主体和会话归属。
    if (typeof id !== 'string' || !await verifyOwnership(principal, id, signal)) {
      throw new Error('Denied');
    }
    return id;
  },
  extraAllowedHeaders: ['x-hw-agentarts-session-id'],
};
// 将 ...sessionOptions 和 allowedOrigins: ['https://app.example.com'] 传给协议工厂。
```

SDK 先认证，再调用解析器，在访问协议状态前完成两步。两步共享认证超时和取消信号。解析器应返回稳定的非空标识（最多 256 个字符，不含控制字符）。返回 undefined 表示无平台会话，仍可使用原生协议字段续聊。归属校验失败必须抛错，不能返回 undefined。会话头本身不能证明身份。A2A gRPC 从文本元数据获取请求头。

未配置解析器时沿用原有键。启用后，无头请求、有头请求和旧记录分开，原有记录不会自动迁移。A2A 在同一主体的存储分区内按会话区分任务和消息键，所有会话及原有任务共同计入该主体配额。查询、取消、订阅、推送配置和分页必须使用原会话。AG-UI 按会话隔离线程、重放、运行占用、检查点及中断恢复。调用方应在重试、查询和重启后保持相同的会话映射。

仅在浏览器需直接发送额外请求头时配置 extraAllowedHeaders。名称按 HTTP 头名校验，统一小写并去重，不允许通配符。原有来源、方法及默认头限制继续生效。由网关注入会话头时可以省略该选项。
