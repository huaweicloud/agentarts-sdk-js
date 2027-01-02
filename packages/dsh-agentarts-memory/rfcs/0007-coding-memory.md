# RFC 0007 按任务检索编程经验和技术观察

草案 · P1 · [提案目录](README.md)

构建任务优先需要成功步骤，代码定位优先需要文件和符号线索。插件应区分这两类记忆，让模型在较少的工具调用中找到适用信息。

## 类型与现状

[程序记忆策略](https://support.huaweicloud.com/highcode-agentarts/agentarts_10_003.html)在编程场景中可根据工具执行过程生成观察记录，再从完整轮次中整理经验。部署者应确认 Space 已启用相应策略，且提取结果包含所需类型。只开启插件召回不会生成这类记录。

[搜索接口](https://support.huaweicloud.com/api-agentarts/SearchCoreSpaceMemories.html)区分 `strategy_type` 与 `memory_type`。`procedural` 策略可返回 `procedural`、`experience` 和 `observation`。同时传两种过滤条件时取交集。[插件的搜索结果](../src/memory/search-shape.ts) 当前只保留策略类型，[SDK 的 MemorySearchFilter](../../agentarts-sdk/src/sdk/memory/inner/config.ts) 也没有列出全部编程记忆类型。

## 任务选择

| 任务信号                 | 首选查询                  | 缺少可用命中时的候选     |
| ------------------------ | ------------------------- | ------------------------ |
| 构建、打包、执行已知流程 | `memory_type=experience`  | `memory_type=procedural` |
| 查找入口、文件或符号     | `memory_type=observation` | `strategy_type=semantic` |
| 修复已知错误             | `memory_type=experience`  | `memory_type=episode`    |
| 代码审查、执行检查清单   | `memory_type=procedural`  | `memory_type=experience` |

1. 复用 [RFC 0003](0003-query.md) 的已清洗查询。按显式目标、命令和错误特征选择一类。信号冲突时只做一次普通的范围内搜索。无需额外模型调用。
2. 每次任务查询先请求一类。过滤、去重后没有可用内容且仍有时间和请求配额时，最多追加一次候选查询。权限拒绝、超时或项目范围不明确时直接结束。工具失败路径遵循 [RFC 0008](0008-failure-recall.md) 更严格的次数上限。
3. 对每次请求应用 [项目范围](0006-project-scope.md) 和活跃状态。保留 `memory_type`、`strategy_id`、`session_id`、`scope`、时间和必要的 `meta` 字段用于本地筛选。缺少类型的记录不作为已验证的经验，归属不明的记录不展示。
4. 分类型保留服务端排序。`min_score` 在重排前生效，不假设不同查询的返回分数可以直接比较。优先选择与当前技术栈、版本和错误相符的结果，合并重复事实，再按 [RFC 0009](0009-budget.md) 取舍。

主动搜索可增加受限的 `memory_type` 枚举。校验它与 `strategy_type` 的组合，不允许模型传入用户、项目或策略实例来扩大范围。实际响应仍按公开的 `record.content` 文本处理。文档中的 XML 示例不能作为固定返回结构。

## 经验如何呈现

用户要求“打包插件”时，可提供“在根目录构建 SDK，再进入插件目录打包”。如果记录没有验证结果，标为历史做法。若当前工作区已更换包管理器，优先遵循现有配置。观察记录中的旧路径只用于引导定位，模型仍应检查文件是否存在。

## 验收

- 用同一 `procedural` 策略下三种记录验证请求过滤、响应归一化和工具枚举。覆盖策略未启用、无匹配、非法组合、缺少字段和过期路径。
- 在相同代码快照上分别执行构建、定位、故障修复和审查任务。比较通用检索与分类检索的首次通过率、重复目录扫描次数、模型请求次数和 token 消耗。
- 单独记录候选查询的收益与延迟。若补充查询无法提高验收通过率或减少探索，保留首选查询即可。
