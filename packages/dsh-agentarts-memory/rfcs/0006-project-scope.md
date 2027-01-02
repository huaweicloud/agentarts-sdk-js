# RFC 0006 按项目隔离记忆

草案 · P1 · [提案目录](README.md)

同一用户可以在两个仓库中使用同一个助手。插件应在创建会话时确定项目归属，在提取、搜索、缓存和显式写入时保持同一范围。用户通用偏好仍可跨项目使用。

## 服务端条件

[创建 Session](https://support.huaweicloud.com/api-agentarts/CreateCoreSpaceSession.html) 支持 `scope`。项目维度 `project_id` 需要先在 Space 的 `custom_scope_keys` 中登记。策略决定每种记忆使用的 `scope_keys`。部署者应先确认策略和应用所需的键集合一致。

[搜索记忆](https://support.huaweicloud.com/api-agentarts/SearchCoreSpaceMemories.html) 要求查询 Scope 的键集合与记录完全相同。顶层身份字段与 Scope 内的同名条件分别生效，服务端取交集。省略 Scope 会扩大候选范围。下面是建议的策略配置，实际请求以部署者确认的策略为准。

| 记忆用途     | 策略的范围键                         | 检索时机           |
| ------------ | ------------------------------------ | ------------------ |
| 用户通用偏好 | `actor_id`                           | 首次有效输入       |
| 助手专属偏好 | `actor_id, assistant_id`             | 首次有效输入       |
| 项目事实     | `actor_id, project_id`               | 项目问题           |
| 项目编程经验 | `actor_id, assistant_id, project_id` | 任务开始或工具失败 |

同一任务只查询需要的范围。保留顶层用户和助手限制。通用偏好若需跨助手共享，需要另行确认授权和过滤规则。不得为提高命中率删除已有身份限制。

## 项目从哪里来

独立插件优先使用部署者配置的稳定项目 ID。单实例服务多个项目时，可增加按 DSH Session ID 查询的通用项目解析服务，保持 [memoryIdentity](../src/shared/identity.ts) 的职责和接口不变。两种方式都必须在首次创建会话前可用。模型、用户消息、未经信任的仓库内容和运行时当前目录都不能直接指定授权范围。

多个 worktree 可映射到同一项目。不同来源的同名仓库必须使用不同 ID。项目值为 1～64 个字符，不使用通配符、携带凭据的远端地址或本机绝对路径。

## 创建、恢复和检索

在 [journal.ts](../src/persistence/journal.ts) 中保留完整的 `meta.harness`。创建请求新增业务维度，以下仅列相关字段。

```json
{
  "id": "session-001",
  "actor_id": "user-123",
  "assistant_id": "dsh",
  "scope": { "project_id": "agentarts-sdk-js" }
}
```

`session_id` 和 `strategy_id` 由服务端确定，不写入创建请求的 Scope。创建响应缺少范围时，通过[查询 Session 详情](https://support.huaweicloud.com/api-agentarts/ShowCoreSpaceSession.html)核实。恢复、分支和子会话须重新核对归属。禁止把源项目历史复制到另一个项目。会话列表返回前也应核对每个候选的身份和范围。

项目经验搜索使用完整的策略键集合。

```json
{
  "actor_id": "user-123",
  "assistant_id": "dsh",
  "scope": {
    "actor_id": "user-123",
    "assistant_id": "dsh",
    "project_id": "agentarts-sdk-js"
  },
  "memory_type": "experience",
  "query": "构建并打包 DSH 插件",
  "only_actived": true
}
```

对 [RFC 0002](0002-active-only.md) 的缓存键、工具短引用和执行失败记录使用相同的范围标识。切换工作区不改变已打开会话的归属。若授权发生变化，拒绝新的项目操作，已接受的日志按原会话规则处理。

## 异常与验收

- 未配置项目隔离的部署保持原有会话路径。明确要求隔离的部署在创建前缺少项目、服务端拒绝 Scope 或恢复时范围不符时，返回可诊断的错误。不得静默重建无范围会话。
- 只缺少可选的项目记忆策略时，跳过该类召回。已验证的用户偏好仍可使用。对已有无 Scope 会话不推断所属项目，不自动补写或迁移。
- 使用同一用户、同一助手、不同项目预置相互冲突的构建步骤。覆盖首次创建、恢复、列表、分支、子会话、相同搜索词的缓存命中和显式写入。每一步都不得返回其他项目的内容。
- 在测试 Space 检查自定义维度登记、自动提取结果的实际 Scope、少键或多键的搜索结果，以及缺失配置时的错误。记录增加的请求数和首次响应时延。项目 ID 的配置名和通用解析服务签名留待接口评审。
