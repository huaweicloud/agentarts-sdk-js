# @huaweicloud/agentarts-protocol-managed-chat

## 0.1.9

### Patch Changes

- agui
- Updated dependencies
  - @huaweicloud/agentarts-sdk@0.0.21

## 0.1.8

### Patch Changes

- ag-ui history api refactor
- Updated dependencies
  - @huaweicloud/agentarts-sdk@0.0.20

## 0.1.7

### Patch Changes

- errormessage
- Updated dependencies [e133203]
- Updated dependencies
  - @huaweicloud/agentarts-sdk@0.0.19

## 0.1.6

### Patch Changes

- agui run id
- Updated dependencies
  - @huaweicloud/agentarts-sdk@0.0.18

## 0.1.5

### Patch Changes

- agui history api
- Updated dependencies [27b6c3d]
- Updated dependencies
  - @huaweicloud/agentarts-sdk@0.0.17

## 0.1.4

### Patch Changes

- Updated dependencies
  - @huaweicloud/agentarts-sdk@0.0.16

## 0.1.3

### Patch Changes

- e99d4d6: Support unsigned Playground plugin archives and configurable per-host limits for skills, plugins, MCP servers and allowed tools. Expose the same request parser for other transports. Preserve dynamic MCP and plugin tool names in Managed Chat stream events and history.
- Updated dependencies [e99d4d6]
  - @huaweicloud/agentarts-sdk@0.0.15

## 0.1.2

### Patch Changes

- Updated dependencies [ac9e8a5]
- Updated dependencies [4152c7f]
- Updated dependencies [c3eb2b7]
  - @huaweicloud/agentarts-sdk@0.0.14

## 0.1.1

### Patch Changes

- 9a639c0: Expose forwarded headers to Playground start callbacks and allow applications to publish selected pre-stream Playground error codes with fixed public messages.
- Updated dependencies [2c65e41]
  - @huaweicloud/agentarts-sdk@0.0.13

## 0.1.0

### Minor Changes

- 4dab0c8: Add an explicit `trustedGateway` option to `mountManagedChatHttp`. When enabled, the container trusts an upstream managed gateway to have authenticated the caller and no longer requires or parses the client's original `Authorization` / IAM signature headers; `authenticate` is still invoked and must return a valid `ExecutionPrincipal`. The default remains direct mode, and both modes keep the existing session, error and SSE contracts.

### Patch Changes

- b65d171: Support per-turn Playground configuration through `RuntimeClient.invokeChatPlayground`, the `runtime invoke-chat-playground` command, and the optional `startPlayground` server callback.

  Send a nonempty query with optional model settings, OBS-hosted skills, MCP gateways, browser tools and code interpreters. Model and tool credentials are referenced by outbound identity name.

- Updated dependencies [b65d171]
- Updated dependencies [16cc867]
  - @huaweicloud/agentarts-sdk@0.0.12

## 0.0.11

### Patch Changes

- Updated dependencies [2150a75]
  - @huaweicloud/agentarts-sdk@0.0.11

## 0.0.10

### Patch Changes

- f6ed69c: Add a Managed Chat server with typed execution callbacks, approval resumption, interrupt control, and paginated history. Gate the generic invocation route on entrypoint registration and support a public gateway path prefix for A2A discovery.
- Updated dependencies [f6ed69c]
  - @huaweicloud/agentarts-sdk@0.0.10
