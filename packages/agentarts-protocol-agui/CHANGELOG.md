# @huaweicloud/agentarts-protocol-agui

## 0.0.21

### Patch Changes

- agui
- Updated dependencies
  - @huaweicloud/agentarts-sdk@0.0.21

## 0.0.20

### Patch Changes

- 6425206: Record and return AG-UI events in the built-in history. `GET {path}/history`
  keeps its `{ messages, pageIdx, pageSize, totalPages }` JSON envelope, but each
  `messages` entry is now a validated event from the run stream rather than a
  reduced `Message`. Completed, failed and interrupted runs keep their terminal
  `RUN_FINISHED` / `RUN_ERROR` event, so an interrupted run's final prompt and
  interrupt outcome are returned. Trimming keeps whole runs and always retains the
  newest one. `readHistory` providers now return AG-UI events instead of messages.
- ag-ui history api refactor
- Updated dependencies
  - @huaweicloud/agentarts-sdk@0.0.20

## 0.0.19

### Patch Changes

- e133203: Add bounded, value-free `detail` entries to AG-UI HTTP validation errors (`INVALID_INPUT`, resume failures and legacy text-length limits) while keeping the existing `error` code and HTTP status unchanged. `ProtocolHttpError` accepts an optional sanitized detail array; failures that are not `ProtocolHttpError` remain `INTERNAL_ERROR` without a message or stack.
- errormessage
- Updated dependencies [e133203]
- Updated dependencies
  - @huaweicloud/agentarts-sdk@0.0.19

## 0.0.18

### Patch Changes

- a625332: Add opt-in AG-UI run lifecycle controls to `createAguiAgent`. `threadId` is now required for `replayByRunId` lookups. `detachOnDisconnect` keeps a run executing after its SSE connection closes, `attachRunning` lets a reconnect for the same thread and run replay retained events and continue streaming without executing again, and `POST {path}/stop` explicitly cancels an active run with the `agui.stop_result` envelope. Also raises the live event window and reports `HISTORY_LOST` when an attaching client falls behind.
- agui run id
- Updated dependencies
  - @huaweicloud/agentarts-sdk@0.0.18

## 0.0.17

### Patch Changes

- 27b6c3d: Add the AgentArts AG-UI history extension at `GET {path}/history`, returning paginated AG-UI messages with the same authentication and identity/session isolation as runs. `createAguiAgent` keeps a separate per-thread transcript of completed runs, bounded by `maxHistoryMessages` and `maxHistoryBytes`, and accepts an optional `readHistory` provider for host-authoritative history. Protocol requests now expose their full request target so handlers can read query parameters.
- 7264468: Add opt-in `replayByRunId` support to `createAguiAgent` so a retained run can be replayed as the existing snapshot stream by `runId` without resending the original input. Lookup stays inside the authenticated identity/platform-session scope, never executes the agent, returns `404 RUN_NOT_FOUND` for missing or evicted runs and `409` for running or ambiguous runs, and preserves strict validation when the option is disabled.
- agui history api
- Updated dependencies [27b6c3d]
- Updated dependencies
  - @huaweicloud/agentarts-sdk@0.0.17

## 0.0.16

### Patch Changes

- 0f87383: Support optional AG-UI terminal token usage and explicit public execution errors, including durable replay.
- Updated dependencies
  - @huaweicloud/agentarts-sdk@0.0.16

## 0.0.15

### Patch Changes

- Updated dependencies [e99d4d6]
  - @huaweicloud/agentarts-sdk@0.0.15

## 0.0.14

### Patch Changes

- Updated dependencies [ac9e8a5]
- Updated dependencies [4152c7f]
- Updated dependencies [c3eb2b7]
  - @huaweicloud/agentarts-sdk@0.0.14

## 0.0.13

### Patch Changes

- 2c65e41: Support optional authenticated session scopes and additional allowed CORS header names in A2A and AG-UI. Keep default storage keys and per-principal quotas unchanged.
- Updated dependencies [2c65e41]
  - @huaweicloud/agentarts-sdk@0.0.13

## 0.0.12

### Patch Changes

- Updated dependencies [b65d171]
- Updated dependencies [16cc867]
  - @huaweicloud/agentarts-sdk@0.0.12

## 0.0.11

### Patch Changes

- Updated dependencies [2150a75]
  - @huaweicloud/agentarts-sdk@0.0.11

## 0.0.10

### Patch Changes

- Updated dependencies [f6ed69c]
  - @huaweicloud/agentarts-sdk@0.0.10

## 0.0.9

### Patch Changes

- 支持运行时协议独立注销、A2A 与 AG-UI 同端口挂载，以及各协议的认证和额度隔离。
- Updated dependencies
  - @huaweicloud/agentarts-sdk@0.0.9

## 0.0.8

### Patch Changes

- 修复cli命令版本，更新模型管理API
- Updated dependencies
  - @huaweicloud/agentarts-sdk@0.0.8

## 0.0.7

### Patch Changes

- a2a ag-ui
- Updated dependencies
  - @huaweicloud/agentarts-sdk@0.0.7

## 0.0.6

### Patch Changes

- a2a ag-ui
- Updated dependencies
  - @huaweicloud/agentarts-sdk@0.0.6

## 0.0.5

### Patch Changes

- a2a ag-ui
- Updated dependencies
  - @huaweicloud/agentarts-sdk@0.0.5

## 0.0.4

### Patch Changes

- a2a ag-ui
- Updated dependencies
  - @huaweicloud/agentarts-sdk@0.0.4

## 0.0.3

### Patch Changes

- a2a ag-ui
- Updated dependencies
  - @huaweicloud/agentarts-sdk@0.0.3

## 0.0.2

### Minor Changes

- 23b9b85: Add opt-in A2A 1.0 JSON-RPC and AG-UI 1.0 SSE text adapters with an execution coordinator independent of transport subscriptions, shared execution capacity, authenticated principal isolation, bounded replay, cancellation and explicit CORS policy. Publish the adapters together with the SDK extension API; cloud gateway compatibility has not yet been verified.

  Add full A2A JSON-RPC/REST/gRPC services with multi-turn tasks, structured/file parts, extension negotiation, signed/extended cards and allowlisted webhooks. Add the full AG-UI producer with tools, state, interrupt/resume, reasoning/activity/subagents and official event verification/reduction. Provide replaceable atomic ProtocolStorage and bounded, optionally encrypted local persistence with explicit checkpoint recovery; one OS process per directory, without distributed ownership or a durable webhook outbox.

  Update the workspace Huawei Cloud core compatibility dependency to CommonJS-compatible uuid >=11.1.1, addressing GHSA-w5hq-g745-h8pq.

  Include protocol acceptance gates in the default suite. Normalize AG-UI input and forward-compatible versions before application execution; preserve open application payloads. Separate A2A routing tenants from authenticated identities, return typed JSON-RPC errors, reject terminal subscriptions, validate ProtoJSON aliases, and add authenticated filtered task listing with signed seek cursors.

  Sanitize all authentication-provider exceptions, including typed protocol errors and identity accessor failures, without changing framework-owned abort/timeout/capacity behavior. Add both protocol packages to the npm verification and publishing workflow, with coordinated-version guards and immutable checkout references.

### Patch Changes

- A2A AG-UI协议支持
- Updated dependencies [23b9b85]
- Updated dependencies
  - @huaweicloud/agentarts-sdk@0.0.2
