---
"@huaweicloud/agentarts-sdk": patch
"@huaweicloud/agentarts-protocol-agui": patch
---

Add the AgentArts AG-UI history extension at `GET {path}/history`, returning paginated AG-UI messages with the same authentication and identity/session isolation as runs. `createAguiAgent` keeps a separate per-thread transcript of completed runs, bounded by `maxHistoryMessages` and `maxHistoryBytes`, and accepts an optional `readHistory` provider for host-authoritative history. Protocol requests now expose their full request target so handlers can read query parameters.
