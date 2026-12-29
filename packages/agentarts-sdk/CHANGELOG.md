# @huaweicloud/agentarts-sdk

## 0.0.21

### Patch Changes

- agui
- Updated dependencies
  - @huaweicloud/huaweicloud-sdk-agentidentity@0.0.13

## 0.0.20

### Patch Changes

- ag-ui history api refactor
- Updated dependencies
  - @huaweicloud/huaweicloud-sdk-agentidentity@0.0.12

## 0.0.19

### Patch Changes

- e133203: Add bounded, value-free `detail` entries to AG-UI HTTP validation errors (`INVALID_INPUT`, resume failures and legacy text-length limits) while keeping the existing `error` code and HTTP status unchanged. `ProtocolHttpError` accepts an optional sanitized detail array; failures that are not `ProtocolHttpError` remain `INTERNAL_ERROR` without a message or stack.
- errormessage
- Updated dependencies
  - @huaweicloud/huaweicloud-sdk-agentidentity@0.0.11

## 0.0.18

### Patch Changes

- agui run id
- Updated dependencies
  - @huaweicloud/huaweicloud-sdk-agentidentity@0.0.10

## 0.0.17

### Patch Changes

- 27b6c3d: Add the AgentArts AG-UI history extension at `GET {path}/history`, returning paginated AG-UI messages with the same authentication and identity/session isolation as runs. `createAguiAgent` keeps a separate per-thread transcript of completed runs, bounded by `maxHistoryMessages` and `maxHistoryBytes`, and accepts an optional `readHistory` provider for host-authoritative history. Protocol requests now expose their full request target so handlers can read query parameters.
- agui history api
- Updated dependencies
  - @huaweicloud/huaweicloud-sdk-agentidentity@0.0.9

## 0.0.16

### Patch Changes

- Align the SDK release with `@huaweicloud/agentarts-protocol-agui@0.0.16`, which adds terminal token usage, public execution errors, and durable replay.

## 0.0.15

### Patch Changes

- e99d4d6: Support unsigned Playground plugin archives and configurable per-host limits for skills, plugins, MCP servers and allowed tools. Expose the same request parser for other transports. Preserve dynamic MCP and plugin tool names in Managed Chat stream events and history.

## 0.0.14

### Patch Changes

- ac9e8a5: 新增知识库客户端，支持语义检索、分页筛选文档切片和查询切片详情，支持 SDK 与 V11 控制面签名。
- 4152c7f: 新增运行时上下文的项目/工作区/渠道标识提取：`AgentArtsRuntimeContext` 增加
  `getProjectId()` / `getWorkspaceId()` / `getChannelId()`（含对应 set 与 clear），
  `AgentArtsRuntimeApp` 会从 `x-hw-agentarts-project-id`、`x-hw-agentarts-workspace-id`、
  `x-hw-agentarts-channel-id` 三个网关请求头提取并写入上下文。
- c3eb2b7: RuntimeClient 和 runtime CLI 新增 A2A 1.0 Agent Card 发现、JSON-RPC、HTTP+JSON 任务与消息调用，以及 AG-UI 1.0 事件流。

## 0.0.13

### Patch Changes

- 2c65e41: Support optional authenticated session scopes and additional allowed CORS header names in A2A and AG-UI. Keep default storage keys and per-principal quotas unchanged.

## 0.0.12

### Patch Changes

- b65d171: Support per-turn Playground configuration through `RuntimeClient.invokeChatPlayground`, the `runtime invoke-chat-playground` command, and the optional `startPlayground` server callback.

  Send a nonempty query with optional model settings, OBS-hosted skills, MCP gateways, browser tools and code interpreters. Model and tool credentials are referenced by outbound identity name.

- 16cc867: Fix FileProtocolStorage reads and recovery for values at the JSON node or depth limit by accounting for the storage envelope separately.

## 0.0.11

### Patch Changes

- 2150a75: Allow FileProtocolStorage callback deletion above record capacity. Add bounded, scope-filtered scan and validated remove maintenance methods for recovering existing data after reducing record or byte limits, while preserving normal list and write semantics.

## 0.0.10

### Patch Changes

- f6ed69c: Add a Managed Chat server with typed execution callbacks, approval resumption, interrupt control, and paginated history. Gate the generic invocation route on entrypoint registration and support a public gateway path prefix for A2A discovery.

## 0.0.9

### Patch Changes

- 支持运行时协议独立注销、A2A 与 AG-UI 同端口挂载，以及各协议的认证和额度隔离。

## 0.0.8

### Patch Changes

- 修复cli命令版本，更新模型管理API
- Updated dependencies
  - @huaweicloud/huaweicloud-sdk-agentidentity@0.0.8

## 0.0.7

### Patch Changes

- a2a ag-ui
- Updated dependencies
  - @huaweicloud/huaweicloud-sdk-agentidentity@0.0.7

## 0.0.6

### Patch Changes

- a2a ag-ui
- Updated dependencies
  - @huaweicloud/huaweicloud-sdk-agentidentity@0.0.6

## 0.0.5

### Patch Changes

- a2a ag-ui
- Updated dependencies
  - @huaweicloud/huaweicloud-sdk-agentidentity@0.0.5

## 0.0.4

### Patch Changes

- a2a ag-ui
- Updated dependencies
  - @huaweicloud/huaweicloud-sdk-agentidentity@0.0.4

## 0.0.3

### Patch Changes

- a2a ag-ui
- Updated dependencies
  - @huaweicloud/huaweicloud-sdk-agentidentity@0.0.3

## 0.0.2

### Minor Changes

- 23b9b85: Add opt-in A2A 1.0 JSON-RPC and AG-UI 1.0 SSE text adapters with an execution coordinator independent of transport subscriptions, shared execution capacity, authenticated principal isolation, bounded replay, cancellation and explicit CORS policy. Publish the adapters together with the SDK extension API; cloud gateway compatibility has not yet been verified.

  Add full A2A JSON-RPC/REST/gRPC services with multi-turn tasks, structured/file parts, extension negotiation, signed/extended cards and allowlisted webhooks. Add the full AG-UI producer with tools, state, interrupt/resume, reasoning/activity/subagents and official event verification/reduction. Provide replaceable atomic ProtocolStorage and bounded, optionally encrypted local persistence with explicit checkpoint recovery; one OS process per directory, without distributed ownership or a durable webhook outbox.

  Update the workspace Huawei Cloud core compatibility dependency to CommonJS-compatible uuid >=11.1.1, addressing GHSA-w5hq-g745-h8pq.

  Include protocol acceptance gates in the default suite. Normalize AG-UI input and forward-compatible versions before application execution; preserve open application payloads. Separate A2A routing tenants from authenticated identities, return typed JSON-RPC errors, reject terminal subscriptions, validate ProtoJSON aliases, and add authenticated filtered task listing with signed seek cursors.

  Sanitize all authentication-provider exceptions, including typed protocol errors and identity accessor failures, without changing framework-owned abort/timeout/capacity behavior. Add both protocol packages to the npm verification and publishing workflow, with coordinated-version guards and immutable checkout references.

### Patch Changes

- A2A AG-UI协议支持
- Updated dependencies
  - @huaweicloud/huaweicloud-sdk-agentidentity@0.0.2

## 0.0.1

### Patch Changes

- argentarts sdk init
- Updated dependencies
  - @huaweicloud/huaweicloud-sdk-agentidentity@0.0.1
