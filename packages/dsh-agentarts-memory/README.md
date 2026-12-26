# AgentArts DSH memory

DeepSeek Harness (DSH) 的 AgentArts 记忆插件：会话事件持久化到云端，记忆直接从
会话日志提取，检索结果按需注入对话。一条会话流、一套部署配置，平台身份按
`identity.mode` 取静态配置或按会话由 `memoryIdentity` 服务解析：

- **会话持久化（始终启用）**：把 DSH 会话事件日志实时写入 AgentArts 记忆库的
  `/messages`，支持跨进程恢复、fork 与列表。DSH 事件与 Messages 入参的编码映射见
  [CODEC.md](CODEC.md)。
- **记忆提取（`extract.*`，默认关闭）**：与持久化共用同一个会话流——合格的行写入
  `skip_extract: false`，平台直接从会话日志提取长期记忆。**没有第二条上报路径，没有
  独立的提取会话命名空间，对话只上传一次**（设计详见 [EXTRACTION.md](EXTRACTION.md)）。
- **长期记忆（`memory.*`，可开关）**：华为云 AgentArts Memory 的共享跨会话长期记忆
  ——`huawei_memory_search` 检索工具、三种召回模式（auto / tool / off，默认 tool）。
  `huawei_memory_save` 当前为占位 no-op：写入记忆将改用专门的记忆写入接口，不再走
  会话消息流（add_messages）。

## 云端 Session：一条对话流

会话持久化与记忆提取**共用**裸 DSH session id 这一个流：持久化写日志，抽取以
`skip_extract` 标记随行生效，不存在对话的第二份拷贝。Session 创建与每条消息行都带
平台身份（`actor_id` / `assistant_id`），平台侧按此归属提取的记忆：

| | 会话持久化 + 记忆提取 |
| --- | --- |
| Session id | `<dsh session id>`（原样） |
| Message 行 id | `hmsg-<offset>` |
| 行元数据 | `meta.harness`（`codec: dsh/v1`） |
| 提取标记 | `skip_extract`（按行判定，见 EXTRACTION.md） |
| 身份标记 | `actor_id` / `assistant_id`（创建 Session 与每行） |

## 安装与启动

插件支持 Node.js 20 及以上版本。使用 Node 20 时，当前依赖 `undici` 要求至少 20.18.1。从源码构建
时在 `agentarts-sdk-js` 根目录运行 `pnpm install --frozen-lockfile`，再到本包目录
运行 `pnpm build`。

```bash
dsh plugin --profile tui add /absolute/path/to/huaweicloud-dsh-agentarts-memory-0.1.0.tgz
export AGENTARTS_MEMORY_DATA_ENDPOINT=https://memory.cn-southwest-2.huaweicloud-agentarts.com
export AGENTARTS_MEMORY_SPACE_ID='your-space-id'
dsh --profile tui
```

## 环境变量

| 变量 | 必填 | 含义 | 默认值 |
| --- | --- | --- | --- |
| `AGENTARTS_MEMORY_SPACE_ID` | ✅ | 记忆库 Space ID | — |
| `AGENTARTS_MEMORY_DATA_ENDPOINT` | ✅ | 数据面地址（HTTPS origin 或域名） | — |
| `HUAWEICLOUD_SDK_MEMORY_API_KEY` | ✅（API_KEY 认证） | 数据面 API Key（Bearer）；也是记忆功能的 Bearer key | — |
| `HUAWEICLOUD_SDK_REGION` |  | IAM 认证区域；也读 `HUAWEICLOUD_REGION`、`OS_REGION_NAME` | `cn-southwest-2` |
| `AGENTARTS_MEMORY_USER_ID` | ⚠️ | 平台身份 `actor_id`：持久化建 Session、每条消息行与记忆检索共用；**必须与写入方的 actor id 一致**，否则召回静默返回空。仅 `identity.mode: static` 使用；provider 模式下忽略 | `dsh-user` |
| `AGENTARTS_MEMORY_RERANK` |  | 记忆搜索重排：`1`/`true` 开，`0`/`false` 关 | 开 |
| `DSH_AGENTARTS_MEMORY_EXTRACT_ENABLED` |  | 记忆提取总开关，非空时优先于 Cordis：true/false/1/0 | 未设置（用 Cordis `extract.enabled`） |
| `DSH_AGENTARTS_MEMORY_EXTRACT_TYPES` |  | 参与提取的事件类型白名单，英文逗号分隔、去空格、去重；空白视为未设置；空项（如尾随逗号）或未知类型在初始化时报错 | 未设置（四种全选） |

在 Cordis 配置中选择 `authType: API_KEY`（默认）或 `authType: IAM`。`endpoint` 与
`spaceId` 优先读取非空环境变量，其次读取 Cordis 配置。`apiKey` 是秘密字段，显式非
空值优先于环境变量，建议通过环境变量注入。

**IAM 模式**：插件从 [AgentArts 运行时 metadata
服务](https://support.huaweicloud.com/highcode-agentarts/agentarts_10_226.html) 获取
临时 AK/SK 与 `SecurityToken`，进程内缓存并在到期前刷新，用 V11 签名调用数据面。
会话持久化与记忆功能共用这一个传输与凭据链，IAM 下全部可用。

## 插件配置

环境变量优先；patch 行内的值只是本地运行的 fallback 与行为开关：

```yaml
- id: dsh-agentarts-memory
  name: '@huaweicloud/dsh-agentarts-memory'
  config:
    authType: API_KEY
    identity:
      mode: static              # static | provider（见「平台身份」）
    actorId: ''                   # static 模式平台身份 actor_id; fallback: $AGENTARTS_MEMORY_USER_ID
    assistantId: dsh              # 平台身份 assistant_id，两层共用；provider 未给出时也回退此值
    extract:
      enabled: false             # 记忆提取总开关（默认关闭）
      # types:                   # 未设置：四种事件全选；[]：全部跳过
    memory:
      enabled: true               # 总开关：false 时只有会话持久化
      timeoutMs: 5000
      rerank: true                # fallback: $AGENTARTS_MEMORY_RERANK
      recall:
        mode: tool                # auto | tool | off（默认 tool）
        timeoutMs: 1000           # 模型前的搜索截止时间
        topK: 5
        minScore: 0.35
        tokenBudget: 600
        cacheMs: 60000
        minQueryChars: 8
      tools:
        enabled: true
```

旧版 `memory` 下的 `actorId`、`assistantId`、`spaceId` 和 `endpoint` 会被忽略。

### 平台身份

默认使用 `identity.mode: static`。独立 DSH 可继续通过环境变量或顶层配置指定身份，
默认值为 `dsh-user` 和 `dsh`。此模式不会查询身份服务，适合一个实例使用一对固定身份。

多用户宿主可设置 `identity.mode: provider`。宿主应在插件初始化前注册 Cordis 服务
`memoryIdentity`。插件包导出 `MemoryIdentity`、`MemoryIdentityProvider` 和服务名常量
`MEMORY_IDENTITY_SERVICE`。以下示例假定宿主已将经过授权的会话归属写入 `bindings`。

```ts
const provider: MemoryIdentityProvider = {
  async resolve(sessionId) {
    return bindings.get(sessionId)
  },
}
ctx.provide('memoryIdentity', provider)
```

- 宿主负责调用方授权，在首次检查、创建或恢复会话前按 DSH 原始 Session ID 提供绑定。
  对复用的会话，宿主也要在接受新输入前确认用户没有变化。插件查询的是会话归属，无法
  从 Session ID 判断请求者是谁。`list` 可返回所有能确认绑定的会话，宿主须另行限制访问。
- 服务缺失或没有 `resolve` 方法时插件初始化失败。返回值必须包含非空 `actorId`。
  `assistantId` 缺省时使用插件配置。此模式忽略顶层 `actorId` 和环境变量指定的用户。
  宿主应让查询及时完成，并为外部依赖设置超时，避免阻塞写入和召回。
- 创建或打开时固定写入身份，排队和重试始终沿用该身份。候选提取事件在入队时发起
  绑定检查。检查失败或绑定变更时，日志仍按原身份持久化，该事件跳过提取。
  `flush` 和 `close` 等待已入队事件的检查和写入。检索与自动召回在使用缓存前再次
  确认绑定。绑定缺失、冲突或查询失败时，显式检索返回 `MemoryError`（`conflict`），
  自动召回跳过。
- 打开和读取历史前核对存储的 `actor_id` 和 `assistant_id`。绑定无法解析时返回
  `SESSION_IDENTITY_UNBOUND`，缺少历史用户时返回 `SESSION_IDENTITY_UNATTRIBUTED`，
  身份不一致时返回 `SESSION_IDENTITY_CONFLICT`。`stat` 和 `list` 隐藏无法确认的会话。
  缺少身份的旧会话需先迁移。
- 创建 fork 或子代理时，只有新 ID 明确返回 `undefined` 才允许继承父会话身份。
  查询异常、结果非法或父子身份冲突时拒绝创建。继承仅对本次写入句柄有效。
  关闭后重新打开时，宿主须能按派生会话自己的 ID 解析身份。

配置行 ID 保持为 `dsh-agentarts-memory`，已有的按 ID 配置无需迁移。
如果同一 profile 还加载了旧包 `@agentarts/dsh-agentarts-memory`，即使旧行已禁用，
两行同名也会使 **Plugins** 列表中的开关不可用。移除旧包的加载项后即可使用该开关。

## 记忆功能能做什么 / 不能做什么

| 能力 | 开关 | 行为 |
| --- | --- | --- |
| 记忆提取 | `extract.enabled` / `extract.types` | 开启后合格的新增行写 `skip_extract: false`，平台从会话日志提取；关闭时全部行保持 `true`。判定规则见 [EXTRACTION.md](EXTRACTION.md) |
| 记忆功能整体 | `memory.enabled` | `false` 时什么都不注册，只有会话持久化（含提取开关） |
| 工具 | `memory.tools.enabled` | `huawei_memory_search`（语义检索）。`huawei_memory_save` 当前为 no-op 占位：不写任何云路径，仅确认收到；记忆写入将改用专门接口 |
| 召回 | `memory.recall.mode` | 默认 `tool`：不注入，告知模型记忆存在，由它决定何时搜索。`auto`：仅在每轮第一步获准进入后搜索并前置注入最佳命中。`off`：无召回、无提示 |

召回是尽力而为：所有失败路径静默放行（召回跳过），云服务故障永远不会打断对话。
召回用独立的短截止时间（`recall.timeoutMs`，默认 1000ms，因为它挡在模型前面）；
检索用 `timeoutMs`（5000ms）。开启提取后，工具参数与结果可能进入记忆，请先确认
记忆库的敏感内容策略。

插件不提供来源回溯或删除工具，也不控制平台侧的记忆合并与去重。

### 有效上下文内的召回去重

自动召回和 `huawei_memory_search` 共享当前 DSH Session 的可见记忆。相同 ID 的记忆只在版本更新后补充，旧缓存命中不会覆盖已注入的新版本。检索仍然执行，自动召回的查询缓存仍按 `cacheMs` 生效。每次都用当前上下文过滤命中，再计算自动注入预算。

- 版本取 `updated_at`，缺失或无法解析时取 `created_at`。两者都不可用时版本为空，按 ID 去重，有时间的版本优先。缺失 ID 时用归一化正文的摘要代替 ID。不同 ID 即使正文相同也独立处理。
- 单次返回同一 ID 多条时保留最新版本，同版本取最高分。工具输出的 `total` 是合并后、按上下文过滤前的命中数，`already_in_context` 是已在上下文中的条数，`results` 只包含剩余条目，每项增加 `version`。例如命中 3 条且都已可见时，返回 `{"total":3,"already_in_context":3,"results":[]}`，模型会收到已在上下文中的提示。
- 仅已提交且仍保留完整召回行的消息参与去重。预算截断、未提交或已被压缩移除的条目可以再次召回。摘要转述、旧版无引用消息、程序调用（PTC）中仅写入子调用日志的内容均不计入。程序自行打印或改写的结果若没有随最终消息保留引用，也无法按 ID 识别。
- 会话恢复、插件重载和 fork 后，首次有命中时按有效上下文重建索引。未关联 Session 的独立工具调用只合并本次命中。

## 会话持久化要点

- 记忆库端点需支持 `prev_seq`。多进程共用一个 Space 时，每个会话由一个进程写入。
- 首次写入 fork 历史失败时会尝试清理本次创建的会话（需要
  `agentarts:memorySpace:deleteCoreSpaceSession` 权限）。删除接口仅按 ID 定位，
  响应丢失后该 ID 可能已被其他实例重建，因此即使超时、429 或 5xx 也不会自动重发
  DELETE。清理结果无法确认时错误会包含会话 ID、原始写入与清理原因——先核实再处理。
- IAM 模式的数据面授权项与委托配置见
  [记忆库身份策略参考](https://support.huaweicloud.com/api-agentarts/Permission5_0.html)。

## 测试

```sh
# monorepo 根目录
pnpm vitest run tests/unit/dsh
```

## 设计注记

- **自动召回**在 `agent/pre-step` 中等待后续插件的决定。拒绝或清空消息时不检索。
  检索使用获准进入的用户文本，保留其他插件的消息改写和请求选项。
- **注入消息**使用 `role=user`、`source.kind=agentarts-memory` 和 `source.form=recall`。
  该消息可随会话恢复，但不作为用户输入再次提取。
- **会话索引**由 `src/memory/context.ts` 按需维护。普通追加只读取新增事件，单节点替换撤销旧引用并核对新正文。范围压缩或无法定位的内容投影变化按当前有效节点分段重建。索引只驻留内存，引用随原消息保存。
- **提取随日志，不再单独上报**：原 `capture` 路径（会话结束后重推对话）已移除，
  抽取完全由 `skip_extract` 行标记驱动；工具调用与结果通过带标记的提取文本段
  进入记忆，非文本内容不进入提取副本。
- **平台身份贯穿两层**：Session 创建与每条消息行都带 `actor_id` / `assistant_id`，
  与原生 toolkit 的归属模型一致。static 模式从顶层 `actorId` / `assistantId` 配置
  解析（env 优先）；provider 模式由 `memoryIdentity` 服务按 DSH 会话 id 解析，每个
  writer 固定身份、恢复前校验存储归属、无法确认即拒绝（见「平台身份」一节）。
- **`huawei_memory_save` 是 no-op 占位**：记忆写入不再走会话消息流（add_messages），
  将基于专门的记忆写入接口（如 `createMemory`，带 `extraction_meta`）重新实现。
- **一条传输贯穿两层**：会话持久化与记忆功能共用同一个数据面客户端
  （`src/shared/agentarts-memory-client.ts`，包装 AgentArts SDK：IAM 签名、重试、
  幂等对账）。记忆特性直接调它：请求/响应形状是纯函数
  （`src/memory/search-shape.ts`），显式检索失败统一分类为 `MemoryError`
  （`src/memory/failure.ts`），召回短超时与检索超时由各自调用点显式持有。
- **线上格式是转写而非导入**：请求形状复制自 SDK 源码；后端变化时改一个文件。
