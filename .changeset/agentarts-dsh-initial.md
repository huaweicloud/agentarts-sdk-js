---
'@huaweicloud/agentarts-dsh': minor
---

Initial release of `@huaweicloud/agentarts-dsh`: the DeepSeek Harness adapter that merges the former `dsh-agentarts-session-persistence` and `dsh-agentarts-memory` plugins into one Cordis plugin. AgentArts-backed DSH session persistence (bare session id, `skip_extract` rows, `dsh/v1` codec) plus switchable long-term memory features (search/save tools, auto/tool/off recall modes, post-session capture) writing into their own `memory-` prefixed session namespace with `is_force_extract` rows, so both message streams share one Space without mixing encodings.
