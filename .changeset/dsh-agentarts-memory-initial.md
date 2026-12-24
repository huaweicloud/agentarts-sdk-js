---
'@huaweicloud/dsh-agentarts-memory': minor
---

Initial release of `@huaweicloud/dsh-agentarts-memory` (renamed from `@huaweicloud/agentarts-dsh`): one Cordis plugin combining AgentArts-backed DSH session persistence (bare session id, `dsh/v1` codec) with session-log memory extraction — eligible rows are written with `skip_extract=false` so the platform extracts memories from the one persisted stream; there is no separate capture push and no extraction session namespace, so the conversation is never reported twice — plus the switchable long-term memory features (search/save tools, auto/tool/off recall modes). The save tool's short-term memory writes stay in their own `memory-` prefixed session namespace.
