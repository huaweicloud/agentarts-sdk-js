# DSH 消息编码映射（CODEC.md）

本文说明 `dsh-agentarts-memory` 插件如何把 DSH 会话事件编码为 AgentArts 记忆库 Messages 入参，以及如何解码恢复。实现位于 `src/persistence/message-codec.ts`（事件 ↔ Message 行映射）与 `src/shared/message-parts.ts`（通用行结构与校验），格式标识为 `dsh/v1`。编码规则由 `tests/unit/dsh/persistence/message-codec.test.ts` 看护，修改映射前先更新本文与测试。

## 总体规则

- 一条 DSH 事件编码为一行 Message。事件 `seq`（0 起始）即行内偏移 `offset`，服务端行号 `seq = offset + 1`。
- Message 行的 `id` 固定为 `hmsg-<offset>`，与事件 `seq` 一一对应。
- 写入使用 POST `/messages`，批次带 `prev_seq`（批首事件的 `seq`）与 `idempotency_key`；读取按 `seq` 升序分页，每页最多 100 行，单批次字节上限 2 MiB。
- 写入回执与范围回查逐行严格比较请求中的 `skip_extract` 布尔值；读取逐行校验 `seq` 连续性，要求 `skip_extract` 为布尔值，解码后再校验事件身份（见「解码与校验」）。
- 云端 Session id 为 DSH session id 原样，会话持久化与记忆提取共用这一个流。不同编码不能混写同一个 Session。`huawei_memory_save` 为占位工具，不创建 Session，也不写入消息。

## Message 行结构

| 字段 | 取值 | 说明 |
| --- | --- | --- |
| `id` | `hmsg-<offset>` | 插件生成，与服务端 `seq` 一一对应 |
| `role` | `user` / `assistant` / `tool` / `system` | 见「角色映射」 |
| `actor_id` / `assistant_id` | 与创建 Session 时一致 | static 模式由顶层配置和环境变量解析；provider 模式按 DSH 会话 id 从 `memoryIdentity` 服务解析（每个 writer 固定）。provider 模式校验写入回执和回查行的两项身份。读历史时允许没有这两个字段的消息行，但 Session 必须有匹配的身份 |
| `parts` | 投影段 + 数据段 | 见「parts 编码」 |
| `meta` | JSON 字符串 | `harness` 元数据，见下表 |
| `skip_extract` | `true` / `false` | 是否阻止记忆库对行做语义提取，见「skip_extract 判定」 |

`meta.harness` 字段：

| 字段 | 取值 | 说明 |
| --- | --- | --- |
| `codec` | `dsh/v1` | 与 Session `meta.harness.format` 一致，解码时校验 |
| `type` | 事件 `type` | 解码时与 `payload.type` 校验一致 |
| `encoding` | `projected` / `raw` | 本行使用的编码 |
| `visibility` | `dialogue` / `runtime` | 是否对话可见 |
| `extract` | `tool-call` / `tool-result`（可选） | 行首提取文本段的种类，见「skip_extract 判定」 |

## 角色映射

| 事件 `type` | `role` |
| --- | --- |
| `user/message` | `user` |
| `assistant/message` | `assistant` |
| `tool/call`、`tool/result` | `tool` |
| 其他（`turn/start`、`session/end-seed` 等） | `system` |

## parts 编码

每行 parts 由零或多个投影段加一个或多个数据段组成，数据段始终在末尾。数据段 `data.content` 是 JSON 字符串的分片：每片不超过 100 000 个 UTF-16 单元，且不在代理对中间切断，解码时按顺序拼接后解析。

### projected（投影编码）

满足投影条件时，正文内容映射为记忆库原生 part；剩余字段（剔除已投影内容后）序列化进数据段：

```json
{
  "parts": [
    { "type": "text", "text": "你好" },
    { "type": "data", "data": { "kind": "custom", "content": "{\"layout\":\"dsh.user.content\",\"rest\":{…}}" } }
  ]
}
```

四种 layout 与 part 类型：

| layout | 事件 | 原生 part | 映射内容 |
| --- | --- | --- | --- |
| `dsh.user.content` | `user/message` | `text` / `tool_call` × N | `data.content[]` 的 text 块与 tool-call 块 |
| `dsh.message.content` | `assistant/message` | `text` / `tool_call` × N | `data.message.content[]` 的 text 块与 tool-call 块 |
| `dsh.tool.call` | `tool/call` | `tool_call` × 1 | `data.callId`→`id`、`data.name`→`name`、`data.arguments` 原样 |
| `dsh.tool.result` | `tool/result` | `tool_result` × 1 | `data.message.toolCallId`→`tool_call_id`、首个 text 块的 `text`→`content` |

tool-call 块映射：`{ id, name, arguments }` → `{ type: 'tool_call', tool_call: { id, name, arguments } }`，`arguments` 保持字符串原样。`tool/result` 只投影恰好一个 text 块且 `toolCallId` 合法的消息。

投影成立需同时满足（任一不满足则整行回退 raw）：

- `content` 是非空数组，块类型只允许 `text` 与 `tool-call`；
- text 块满足 `textFits`：合法字符串（无孤立代理对）、无 NUL、不超过 100 000 个 Unicode 码点；
- tool-call 块的 `id`、`name` 匹配 `^[A-Za-z0-9_-]{1,64}$`，`arguments` 满足 `textFits`；
- `tool/call` 与 `tool/result` 分别只允许单一投影段；
- 投影段加数据段总数不超过 10（`PART_LIMIT`），超过时整行回退 raw。

### raw（原始编码）

不满足投影条件的事件（含 `turn/start` 等非消息事件、带 `reasoning` 块的消息、超限或含非法字符的内容、非法 tool-call 标识等）把完整 `payload` JSON 分片成数据段；开启抽取且选中的工具行在此之上于行首附带提取文本段（首个数据段位置为 1，见「skip_extract 判定」）：

```json
{ "parts": [ { "type": "data", "data": { "kind": "custom", "content": "{…完整 payload JSON…}" } } ] }
```

raw 行数据段超过 10 片（payload JSON 超过约 100 万字符）时，编码直接抛错，拒绝写入。

## 可见性（visibility）

`dialogue` 需全部满足，否则为 `runtime`：

- 本行为 projected 编码且 `role` 不是 `tool`；
- 存在非空白文本投影段；
- 事件 `surfaceOp === 'append'`；
- `user/message` 的 `data.source.kind === 'user'`；`assistant/message` 的 `data.interrupted` 不为真。

自动召回的 user 消息带有 `source.kind=agentarts-memory` 和 `source.form=recall`，其可见性为 `runtime`，保持 `skip_extract=true`。

## 召回引用

自动召回将实际写入的记忆引用放在 `user/message.data.source.memories`。原生搜索工具通过 `output.presentationMeta` 写入 `tool/result.data.meta.agentartsMemory.memories`。两处都是数组，随原事件的 `rest` 或 raw 数据保存，不增加事件、消息行或文本段，格式仍为 `dsh/v1`。

每条引用包含 `id`、`version`、`digest` 和 `contentDigest`。版本为记录更新时间或创建时间，按 UTC 排序，保留九位小数，不可用时为空串。`digest` 为完整渲染行的 SHA-256（UTF-8 输入、Base64 输出）；`contentDigest` 为归一化正文（空白折叠）的同一摘要，所有引用都携带——同 ID 且无版本可比时，仅当可见副本的 `contentDigest` 相同才判定重复，正文变化视为新条目。工具结果替换或投影后，即使原元数据仍在，也只采信仍能匹配当前正文的完整行。消息缺少引用仍可回放。

去重索引和读取游标不写入日志。恢复与 fork 只从仍在 DSH surface 上的节点重建，跳过被替换的历史和仅供日志使用的事件。

## skip_extract 判定

行级 `skip_extract` 由插件实例的抽取开关（`extract.enabled`，默认关闭）、事件类型白名单（`extract.types`，默认 user/message、assistant/message、tool/call、tool/result 四种全选，显式 `[]` 全部跳过）与单行条件共同决定，完整设计见 [EXTRACTION.md](EXTRACTION.md)：

| 条件 | skip_extract |
| --- | --- |
| 开关关闭、类型未选中，或写入 fork、seed 复制的历史 | `true` |
| 开启且类型选中，user/message / assistant/message 行为 projected、`visibility` 为 `dialogue` 且原生投影段全部为 `text` | `false` |
| 开启且类型选中，独立的 `tool/call` / `tool/result` 行附带合格的提取文本段 | `false`（`role=tool`、`visibility=runtime` 不变，不要求 `surfaceOp`） |
| 事件属于插件注册的记忆工具（调用或结果，含来源不明），或该行写入时身份检查未通过 | `true` |
| 其他所有行 | `true` |

`false` 行允许记忆库做语义提取，提取端应仅消费 text 投影段。user/assistant 行含推理、多模态或回退 raw 的保持 `true`；assistant/message 混合行（含工具调用块）保持 `true`，独立工具事件是同一调用的权威来源，避免重复提取。判定只在写入时进行：读取不依据当前配置重算，同一会话可以同时包含 `true` 和 `false`；切换或关闭配置不影响读取，也不会撤销已提交的 `false`。

### 提取文本段

选中的工具行在 parts 首位附加一个 `text` 段，确定性格式为：

- `tool/call`：`[dsh:tool-call id=<callId> name=<name>]` 换行 `<arguments>`；`arguments` 非字符串时按 JSON 序列化，缺失显示 `?`；
- `tool/result`：`[dsh:tool-result id=<toolCallId>]` 换行 `<正文>`；正文为消息中全部 text 块按换行连接（含错误结果），没有可用文本块时为 `(no textual content)`。

段内不含整个事件、内部 data、推理或二进制内容。文本先删除 NUL、把孤立代理对替换为 U+FFFD，再按码点截断：截断的段在末尾追加 `…[dsh:truncated]` 后缀，整段（含后缀）不超过 8000 个码点；只截断提取副本，持久化内容不受影响。读取按同一函数从解码后的事件重算并要求与存储段完全一致（含截断副本）；标记未知、段型不符、内容不一致的行不能作为 `false` 行恢复。带提取段的 raw 行首个数据段位置为 1，带提取段的 projected 行首个数据段位置大于 1。提取段放不下（parts 上限 10）时丢弃该段，行保持 `true`。

写入回执与范围回查逐行严格比较原请求的布尔值，标志不符不能确认成功。读取时每行 `skip_extract` 必须为布尔值；`false` 行的实际投影与解码事件须满足上述抽取条件，否则拒绝恢复。

## 解码与校验

`decodeMessage(row)` 逐层校验，任何不一致都会抛错并中止恢复：

1. 行身份：`meta.harness.codec === 'dsh/v1'`、`seq - 1` 为非负安全整数、`id === 'hmsg-' + (seq - 1)`、`parts` 是数组；
   - 行缺少 `dsh/v1` 元数据时按「外部行」处理：报 `Invalid runtime message identity` 并提示同一云端 Session 还有其他写入方，不再误报为 `skip_extract` 丢失；
2. 编码一致性：projected 行首个数据段位置必须大于 0（带提取段时大于 1）；raw 行首个数据段位置必须为 0（带提取段时为 1）；提取段必须是 `parts[0]` 的 text 段且 `meta.harness.extract` 与其种类一致；
3. 数据段形状：每段 `type === 'data'`、`data.kind === 'custom'`、`data.content` 为字符串，拼接后 JSON 可解析；
4. 行角色及投影 layout 必须匹配事件类型。事件身份：`payload.type === meta.harness.type` 且 `payload.seq === seq - 1`；
5. 投影还原：按 layout 把投影段写回 payload；段数与 `content` 块数不符、段类型不符时抛错，行首提取段不参与还原；
6. 提取标志：`skip_extract` 必须为布尔值；`false` 行的实际投影与解码事件须满足「skip_extract 判定」的抽取条件，无论标志为真或假，带提取文本段的行都须按同一函数重算并逐字一致，否则抛错并中止恢复。

解码产物：`{ id: 'dsh:<seq>', seq, type, timestamp: ISO(payload.time), payload }`。

## 演进约定

- 修改映射规则时同步修改本文与 `tests/unit/dsh/persistence/message-codec.test.ts`。
- 不兼容变更递增格式标识（`dsh/v2` …）：Session `meta.harness.format` 与行 `meta.harness.codec` 同步更换。插件遇到无法识别的格式时按 `Unsupported AgentArts runtime format` 拒绝。
