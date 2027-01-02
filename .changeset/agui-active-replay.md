---
"@huaweicloud/agentarts-protocol-agui": patch
---

Honor `replayByRunId` when an active run's input fingerprint differs, attaching to the live run with a warning instead of returning `409 RUN_CONFLICT`.
