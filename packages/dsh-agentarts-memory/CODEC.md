# DSH 消息编码映射（CODEC.md）

本文说明 `dsh-agentarts-memory` 插件如何把 DSH 会话事件编码为 AgentArts 记忆库 Messages 入参，以及如何解码恢复。实现位于 `src/persistence/message-codec.ts`（事件 ↔ Message 行映射）与 `src/shared/message-parts.ts`（通用行结构与校验），格式标识为 `dsh/v1`。编码规则由 `tests/unit/dsh/persistence/message-codec.test.ts` 看护，修改映射前先更新本文与测试。

## 总体规则

- 一条 DSH 事件编码为一行 Message。事件 `seq`（0 起始）即行内偏移 `offset`，服务端行号 `seq = offset + 1`。
- Message 行的 `id` 固定为 `hmsg-<offset>`，与事件 `seq` 一一对应。
- 写入使用 POST `/messages`，批次带 `prev_seq`（批首事件的 `seq`）与 `idempotency_key`；读取按 `seq` 升序分页，每页最多 100 行，单批次字节上限 2 MiB。
- 写入回执与范围回查逐行严格比较请求中的 `skip_extract` 布尔值；读取逐行校验 `seq` 连续性，要求 `skip_extract` 为布尔值，解码后再校验事件身份（见「解码与校验」）。
- 云端 Session id 为 DSH session id 原样，会话持久化与记忆提取共用这一个流。不同编码不能混写同一个 Session。`huawei_memory_save` 为占位工具，不创建 Session，也不写入消息。

## Session 来源

新建 Session 时，`meta.harness.source` 记录创建该 Session 的构建信息。普通创建、seed 和 fork 使用同一规则，fork 的来源反映创建子会话的进程。恢复已有 Session 时只读其来源。

| 字段 | 来源 |
| --- | --- |
| `source.plugin.version` | 当前插件随包分发的 `package.json` |
| `source.plugin.commit` | 插件 manifest 的 `gitHead`（如果提供），取前 7 位小写十六进制字符 |
| `source.host.version` | DSH 启动器的 `profileContext.runtimeVersion`；旧版从 host 安装锚点解析 `dsh-app-boot` manifest，或使用锚点处的 DSH CLI manifest。嵌入式宿主没有可用版本时为 `null` |
| `source.host.commit` | 与运行版本一致的 host manifest 中的 `gitHead`（如果提供），取前 7 位小写十六进制字符 |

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
| `extract` | `tool-call` / `tool-result`（仅旧数据） | 旧版提取文本段标记，见「旧版行的读取兼容」；新写入不产生 |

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

不满足投影条件的事件（含 `turn/start` 等非消息事件、带 `reasoning` 块的消息、超限或含非法字符的内容、非法 tool-call 标识等）把完整 `payload` JSON 分片成数据段，新写入的 raw 行 `skip_extract` 保持 `true`（旧版带 `extract` 标记的 raw 行可为 `false`，见「旧版行的读取兼容」）：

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

引用可附带 `presentation` 供界面使用。`contentOffset` 以引用的 `start` 为起点，按 UTF-16 单元定位正文。`strategyType`、`createdAt` 和 `updatedAt` 按记录可用字段写入，时间使用 Unix 毫秒。旧引用缺少这些字段仍可读取，去重仍由位置、版本和摘要决定。

去重索引和读取游标不写入日志。恢复与 fork 只从仍在 DSH surface 上的节点重建，跳过被替换的历史和仅供日志使用的事件。

## skip_extract 判定

行级 `skip_extract` 由插件实例的抽取开关（`extract.enabled`，默认开启）、事件类型白名单（`extract.types`，默认 user/message 和 assistant/message，显式 `[]` 全部跳过）与单行条件共同决定，资格表与完整设计见 [EXTRACTION.md](EXTRACTION.md)「单行判定」：

新写入的 `false` 行供记忆库提取标准 `text`、`tool_call` 和 `tool_result` 投影。工具参数与结果在原生 part 中按映射保存，由平台提取。所有新写 raw 行均跳过，包括无法无损投影的多块工具结果。assistant/message 混合行（含工具调用块）保持 `true`，独立工具事件是同一调用的权威来源。判定只在写入时进行，读取不依据当前配置重算；切换配置不会撤销已提交的提取。带旧版 `meta.harness.extract` 标记的行（无论 raw 还是 projected、无论标志真假）不适用上述原生资格，读取时按「旧版行的读取兼容」的冻结规则校验。

写入回执与范围回查逐行严格核对原请求的布尔值。读取时每行 `skip_extract` 必须为布尔值；新写 `false` 行按「skip_extract 判定」的原生资格校验投影和解码事件，带旧版标记的行按「旧版行的读取兼容」校验，不受标志真假影响。

## 解码与校验

`decodeMessage(row)` 逐层校验，任何不一致都会抛错并中止恢复：

1. 行身份：`meta.harness.codec === 'dsh/v1'`、`seq - 1` 为非负安全整数、`id === 'hmsg-' + (seq - 1)`、`parts` 是数组；
   - 行缺少 `dsh/v1` 元数据时按「外部行」处理：报 `Invalid runtime message identity` 并提示同一云端 Session 还有其他写入方，不再误报为 `skip_extract` 丢失；
2. 编码一致性：projected 行首个数据段位置必须大于 0（旧版带提取段时大于 1）；raw 行首个数据段位置必须为 0（旧版带提取段时为 1）；
3. 数据段形状：每段 `type === 'data'`、`data.kind === 'custom'`、`data.content` 为字符串，拼接后 JSON 可解析；
4. 行角色及投影 layout 必须匹配事件类型。事件身份：`payload.type === meta.harness.type` 且 `payload.seq === seq - 1`；
5. 投影还原：按 layout 把投影段写回 payload；段数与 `content` 块数不符、段类型不符时抛错（旧版行首提取段不参与还原）；
6. 提取标志：`skip_extract` 必须为布尔值。无旧版标记的 `false` 行按「skip_extract 判定」的原生资格校验投影和解码事件；带旧版 `extract` 标记的行无论标志真假都改按「旧版行的读取兼容」重算提取段校验。不符均抛错并中止恢复。

解码产物：`{ id: 'dsh:<seq>', seq, type, timestamp: ISO(payload.time), payload }`。

## 旧版行的读取兼容

`dsh/v1` 未发布期间，早期写入的工具行（`meta.harness.extract` 为 `tool-call` / `tool-result`）在 parts 首位携带一段确定性提取文本，格式已冻结（raw 布局与 projected 布局均存在，`skip_extract` 可为 `false`）：

- `tool/call`：`[dsh:tool-call id=<callId> name=<name>]` 换行 `<arguments>`；`arguments` 非字符串时按 JSON 序列化，缺失显示 `?`；
- `tool/result`：`[dsh:tool-result id=<toolCallId>]` 换行 `<正文>`；正文为消息中全部 text 块按换行连接（含错误结果），没有可用文本块时为 `(no textual content)`。

段内不含整个事件、内部 data、推理或二进制内容。文本先删除 NUL、把孤立代理对替换为 U+FFFD，再按码点截断：截断的段在末尾追加 `…[dsh:truncated]` 后缀，整段（含后缀）不超过 8000 个码点；只截断提取副本，持久化内容不受影响。

读取按同一冻结函数从解码后的事件重算并要求与存储段逐字一致（含截断副本）；标记未知、段型不符、内容不一致的行不能恢复，无论 `skip_extract` 真假。带提取段的 raw 行首个数据段位置为 1，带提取段的 projected 行首个数据段位置大于 1，投影段从第二段起还原。旧版标记行（含 `skip_extract=false` 的 raw 行）与新写原生投影行可在同一 Session 混存；新写入一律使用原生 `tool_call` / `tool_result` 投影，不产生该标记。旧格式样本见 `tests/unit/dsh/persistence/legacy-codec-samples.json`（由 6bae905 的编码器生成）。

## 演进约定

- 修改映射规则时同步修改本文与 `tests/unit/dsh/persistence/message-codec.test.ts`。
- 当前 `dsh/v1` 是未发布的首版格式，最终工具行使用原生投影，读取兼容「旧版行的读取兼容」描述的提取文本段布局。正式发布后的不兼容变更递增格式标识（`dsh/v2` …）：Session `meta.harness.format` 与行 `meta.harness.codec` 同步更换。插件遇到无法识别的格式时按 `Unsupported AgentArts runtime format` 拒绝。
