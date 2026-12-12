---
"@huaweicloud/agentarts-protocol-managed-chat": minor
---

Add an explicit `trustedGateway` option to `mountManagedChatHttp`. When enabled, the container trusts an upstream managed gateway to have authenticated the caller and no longer requires or parses the client's original `Authorization` / IAM signature headers; `authenticate` is still invoked and must return a valid `ExecutionPrincipal`. The default remains direct mode, and both modes keep the existing session, error and SSE contracts.
