# DSH 会话消息参与记忆抽取

Cordis 配置 `extract.enabled` 默认为 `false`。环境变量 `DSH_AGENTARTS_MEMORY_EXTRACT_ENABLED` 非空时优先，接受 true、false、1、0，忽略大小写和首尾空格。其他非空值在初始化时报错。每个插件实例独立持有开关。

`extract.types` 从 user/message、assistant/message、tool/call、tool/result 中选择参与抽取的事件类型，未配置时四种全选，显式 `[]` 表示全部跳过；未知类型或非法配置在初始化时报错。环境变量 `DSH_AGENTARTS_MEMORY_EXTRACT_TYPES` 去首尾空格后非空时优先，英文逗号分隔，逐项去首尾空格并去重。各类型可独立选择。白名单只作用于新增普通事件：未选中的事件照常无损持久化并保持 `skip_extract=true`，不生成提取文本。不做工具名过滤，也不强制抽取。

开启且类型选中后：用户消息和未中断助手回复按 [CODEC.md](CODEC.md) 的 dialogue 条件参与抽取；独立的 `tool/call` 与 `tool/result` 事件（不要求 `surfaceOp`）也参与：行保持 `role=tool`、`visibility=runtime`，在同一行首个 part 附加明确标记的提取文本段，内容为调用 ID、工具名、原参数或关联 ID 与结果正文（含错误结果）；绝不把整个事件、内部 data、推理或二进制放进文本。超出长度上限时只截断提取副本并标注。原生投影失败的行改为「提取文本段 + raw 数据段」的组合；提取段放不下（parts 上限）时该行保持 `skip_extract=true`。以独立工具事件为权威来源：assistant/message 混合行（含工具调用块）不提取，避免同一调用重复进入记忆。工具参数与结果可能包含敏感内容，开启前应确认记忆库策略。

插件只改变新写入消息的 `skip_extract`（及随行的提取文本段）。记忆库根据策略和阈值决定何时抽取。会话日志流不发送 `is_force_extract`，不另发消息，不在关闭时复制对话，也不回填历史。本插件没有独立的对话补报路径（capture 已移除）：抽取只随会话日志这一个流发生，对话不会被重复上报；`huawei_memory_save` 写入的短时记忆走独立命名空间并带 `is_force_extract: true`（见 README 命名空间表），与对话流互不影响。

## 单行判定

| 条件 | skip_extract |
| --- | --- |
| 关闭抽取、类型未选中，或写入 fork、seed 的复制历史 | true |
| 开启且类型选中，user/message / assistant/message 投影为 dialogue 且原生投影段全部为 text | false |
| 开启且类型选中，独立的 tool/call / tool/result 行附带了合格的提取文本段 | false（role、visibility 不变） |
| 其他所有事件 | true |

## 写入、校验与恢复

- 同一批次可混合两种标志与多种类型。编码、请求体计量、发送和重试共享同一判定结果。保持原有位置、幂等键、单次范围回查和串行限制。
- POST 回执与范围回查逐行严格比较原请求的布尔值，保留身份、顺序和内容校验。标志不符不能确认成功。
- 历史读取不依据当前配置重算，兼容旧的全 true 和新旧混写日志。标志须为布尔值；false 行按读取侧规则校验（dialogue 条件，或提取文本段标记、类型、内容与原事件一致），不符则拒绝恢复。旧版插件只接受 true，降级后无法恢复含 false 或提取文本段的会话。
- 所有初始化路径复制历史时强制跳过（不生成提取文本段），子会话后续新增事件按开关与白名单判定。切换开关、类型或关闭开关不影响读取，也不会撤销已提交的抽取。
