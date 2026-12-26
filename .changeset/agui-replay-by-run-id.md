---
"@huaweicloud/agentarts-protocol-agui": patch
---

Add opt-in `replayByRunId` support to `createAguiAgent` so a retained run can be replayed as the existing snapshot stream by `runId` without resending the original input. Lookup stays inside the authenticated identity/platform-session scope, never executes the agent, returns `404 RUN_NOT_FOUND` for missing or evicted runs and `409` for running or ambiguous runs, and preserves strict validation when the option is disabled.
