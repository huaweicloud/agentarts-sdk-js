---
'@huaweicloud/dsh-agentarts-memory': minor
---

Add `@huaweicloud/dsh-agentarts-memory` for DSH session persistence, optional memory extraction from the same session log, semantic search and automatic recall. The plugin uses the original DSH session ID. Automatic recall and native search omit memory versions already visible in the session. Search returns counts for matches and omitted entries. The `huawei_memory_save` placeholder returns `saved: false` without writing to the service.
